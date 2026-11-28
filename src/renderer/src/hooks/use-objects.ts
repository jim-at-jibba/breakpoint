import { useCallback, useRef, useState } from 'react'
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
 * one keeps its answer, so the reader's place is not lost while the next answer arrives.
 */
export function useObjects(): { objects: ObjectTree; toggle: (node: ObjectNode) => void } {
  const [objects, setObjects] = useState<ObjectTree>(NO_OBJECTS)
  /** What is open as of the last change, read when a toggle decides which way it goes. */
  const latest = useRef(objects)
  const update = useCallback((next: (current: ObjectTree) => ObjectTree): void => {
    latest.current = next(latest.current)
    setObjects(latest.current)
  }, [])

  const toggle = useCallback(
    (node: ObjectNode): void => {
      const key = objectKey(node)
      const opening = !latest.current.open.has(key)
      update((current) => {
        const open = new Set(current.open)
        const states = new Map(current.states)
        if (opening) {
          open.add(key)
          states.set(key, { status: 'loading' })
        } else {
          open.delete(key)
        }
        return { open, states }
      })
      if (!opening) return

      const answered = (state: ObjectState): void =>
        update((current) => {
          // Closed again before it answered: nothing is waiting for it.
          if (!current.open.has(key)) return current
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

  return { objects, toggle }
}
