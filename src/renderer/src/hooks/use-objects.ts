import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConsoleEntry } from '../../../shared/console-feed'
import {
  NO_OBJECTS,
  objectKey,
  type ObjectNode,
  type ObjectState,
  type ObjectTree
} from '../../../shared/console-rows'

/**
 * The logged objects the reader has opened in this window, and what each answered.
 *
 * Opening one asks `panes.expand` every time rather than once: an object is read as it is
 * now, and a page that has gone since it was last opened says so ([ADR-0021]). Closing
 * one discards the subtree, whose values may change before the next read.
 */
export function useObjects(entries: readonly ConsoleEntry[]): {
  objects: ObjectTree
  toggle: (node: ObjectNode) => void
  closeEntries: (entries: readonly ConsoleEntry[]) => void
} {
  const [objects, setObjects] = useState<ObjectTree>(NO_OBJECTS)
  const owners = useRef(new Map<string, number>())
  /** What is open as of the last change, read when a toggle decides which way it goes. */
  const latest = useRef(objects)
  const update = useCallback((next: (current: ObjectTree) => ObjectTree): void => {
    const result = next(latest.current)
    if (result !== latest.current) {
      latest.current = result
      setObjects(result)
    }
  }, [])

  const forget = useCallback(
    (matches: (cursor: number) => boolean): void => {
      update((current) => {
        const keys = [...owners.current].filter(([, cursor]) => matches(cursor))
        if (keys.length === 0) return current
        const open = new Set(current.open)
        const states = new Map(current.states)
        for (const [key] of keys) {
          owners.current.delete(key)
          open.delete(key)
          states.delete(key)
        }
        return { open, states }
      })
    },
    [update]
  )

  useEffect(() => {
    if (!owners.current.size) return
    const retained = new Set(entries.map((entry) => entry.cursor))
    forget((cursor) => !retained.has(cursor))
  }, [entries, forget])

  const closeEntries = (closed: readonly ConsoleEntry[]): void => {
    const cursors = new Set(closed.map((entry) => entry.cursor))
    forget((cursor) => cursors.has(cursor))
  }

  const toggle = useCallback(
    (node: ObjectNode): void => {
      const key = objectKey(node)
      const opening = !latest.current.open.has(key)
      const pending: ObjectState = { status: 'loading' }
      update((current) => {
        const open = new Set(current.open)
        const states = new Map(current.states)
        if (opening) {
          owners.current.set(key, node.entry)
          open.add(key)
          states.set(key, pending)
        } else {
          const descendantPrefix = `${key.slice(0, -1)},`
          for (const candidate of open) {
            if (candidate === key || candidate.startsWith(descendantPrefix)) {
              owners.current.delete(candidate)
              open.delete(candidate)
              states.delete(candidate)
            }
          }
        }
        return { open, states }
      })
      if (!opening) return

      const answered = (state: ObjectState): void =>
        update((current) => {
          if (current.states.get(key) !== pending) return current
          const states = new Map(current.states)
          states.set(key, state)
          return { open: current.open, states }
        })
      window.breakpoint
        .invoke('panes.expand', { cursor: node.entry, arg: node.arg, path: [...node.path] })
        .then((response) => {
          if (!response.ok) answered({ status: 'failed', message: response.error.message })
          else if (!response.data.live) answered({ status: 'gone' })
          else answered({ status: 'live', ...response.data })
        })
        .catch((error: unknown) =>
          answered({
            status: 'failed',
            message: error instanceof Error ? error.message : String(error)
          })
        )
    },
    [update]
  )

  return { objects, toggle, closeEntries }
}
