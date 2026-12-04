import { useSyncExternalStore } from 'react'
import type { Highlight } from '../../../shared/layout-tab'

/**
 * The transient inspect highlight (#114): what the Layout tab asked to be drawn over which
 * pane, held for `--bp-dur-highlight` and then gone on its own. A store of the window's
 * rather than state of either component, because the tab that asks and the panes that draw
 * sit in different branches of the tree.
 *
 * Only ever one highlight at a time: asking again replaces the last one and restarts the
 * clock, so two clicks never leave two sets of boxes.
 */

export interface Highlights {
  /** Changes with every request, so a pane redraws, and restarts its fade, on a new one. */
  token: number
  panes: ReadonlyMap<string, readonly Highlight[]>
}

const NONE: Highlights = { token: 0, panes: new Map() }

let current: Highlights = NONE
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function publish(next: Highlights): void {
  current = next
  for (const listener of listeners) listener()
}

/** Draws `panes`' highlights, replacing any shown, and takes them away after `duration` ms. */
export function showHighlights(
  panes: ReadonlyMap<string, readonly Highlight[]>,
  duration: number
): void {
  clearTimeout(timer)
  publish({ token: current.token + 1, panes })
  timer = setTimeout(() => publish({ token: current.token + 1, panes: NONE.panes }), duration)
}

/**
 * A CSS `<time>` in milliseconds, or 0 if it is not one. Both units count: the build's CSS
 * minifier rewrites `1600ms` as `1.6s`, so a bare `parseFloat` would read seconds as ms.
 */
export function parseCssTime(value: string): number {
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(ms|s)\s*$/i.exec(value)
  if (!match) return 0
  const amount = Number(match[1]) * (match[2].toLowerCase() === 's' ? 1000 : 1)
  return Number.isFinite(amount) && amount > 0 ? amount : 0
}

/** How long a highlight stays, read off `--bp-dur-highlight` rather than written down here. */
export function readHighlightDuration(element: Element): number {
  return parseCssTime(getComputedStyle(element).getPropertyValue('--bp-dur-highlight'))
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The highlights to draw over one pane now, and the token of the request they came from. */
export function usePaneHighlights(pane: string): {
  token: number
  boxes: readonly Highlight[] | undefined
} {
  const highlights = useSyncExternalStore(subscribe, () => current)
  return { token: highlights.token, boxes: highlights.panes.get(pane) }
}
