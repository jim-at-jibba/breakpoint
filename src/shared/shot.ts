import { isAbsolute, join, relative, sep } from 'node:path'

/**
 * `shot`: a screenshot of one pane, or the **Composite** of every pane ([CONTEXT.md]),
 * one image px per CSS px ([ADR-0031]) before any downscale, written to a PNG whose path
 * is the answer (#110 decisions 2–4, 6).
 *
 * Without a path of its own it goes to `$TMPDIR/breakpoint/<project>/<timestamp>-<pane|all>.png`,
 * never the repo: a screenshot is not a change to the project, and an agent's `git status`
 * should not grow one every time it looks.
 */

/** The smallest and largest `max` a shot takes, in image px on the long side. */
export const SHOT_MAX_RANGE = { min: 320, max: 16384 } as const

/** What to capture, and where to put it. Every field optional. */
export interface ShotRequest {
  /** One pane, by id. Left out, every pane, as the composite. */
  pane?: string
  /** Where to write the PNG: absolute. Left out, the temp directory. */
  path?: string
  /**
   * The longest side, in image px. The composite defaults to `COMPOSITE_MAX_DEFAULT`; a
   * single pane is left at its CSS size unless this is given.
   */
  max?: number
  /**
   * Also puts the PNG on the clipboard and announces it as the latest **shot notice**: the
   * in-app screenshot (#116). The file is written exactly as it is without it.
   */
  clipboard?: boolean
}

/**
 * The last in-app screenshot, as the toolbar confirms it (#116): "Copied · Reveal", or
 * why it could not be taken. State rather than a reply to the window, because ⌘⇧S is a
 * menu accelerator and fires in the main process, so the window never made the call
 * ([ADR-0016]). `id` counts notices, so a second copy of the same pane is still news.
 */
export type ShotNotice = ShotOutcome & { id: number }

/** How one in-app screenshot went. `target` is `all` or the pane's id, as `shot.take` says. */
export type ShotOutcome =
  | { outcome: 'copied'; path: string; target: string }
  | { outcome: 'failed'; target: string; message: string }

/** What `shot.reveal` answers: whether the file manager was asked to show it, and which. */
export interface ShotRevealed {
  revealed: boolean
  /** The last copied screenshot's path, or null when nothing has been copied this run. */
  path: string | null
}

/** One pane as the image shows it. */
export interface ShotPane {
  pane: string
  name: string
  /** The pane's CSS viewport. */
  width: number
  height: number
  dpr: number
}

export interface ShotResult {
  /** Absolute. Where the PNG was written. */
  path: string
  /** `all` for the composite, otherwise the pane's id. */
  target: string
  /** The image's own size, in px. */
  width: number
  height: number
  /** Image px per CSS px: 1 unless it was scaled down to fit `max`. */
  scale: number
  panes: ShotPane[]
}

export function isShotMax(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= SHOT_MAX_RANGE.min &&
    value <= SHOT_MAX_RANGE.max
  )
}

/** Safe as one path segment on every platform, and never empty. */
export function pathSegment(text: string, fallback: string): string {
  const safe = text
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(0, 64)
  return safe === '' ? fallback : safe
}

/** `2026-12-04T10-15-30-123Z`: sortable, and with nothing a file system refuses. */
export function shotTimestamp(at: Date): string {
  return at.toISOString().replace(/[:.]/g, '-')
}

/** `$TMPDIR/breakpoint/<project>/<timestamp>-<pane|all>.png`. */
export function defaultShotPath(tmpdir: string, project: string, target: string, at: Date): string {
  return join(
    tmpdir,
    'breakpoint',
    pathSegment(project, 'project'),
    `${shotTimestamp(at)}-${pathSegment(target, 'pane')}.png`
  )
}

/** Whether `path` is `directory` or anywhere beneath it. */
export function isInside(directory: string, path: string): boolean {
  const between = relative(directory, path)
  return between !== '..' && !between.startsWith(`..${sep}`) && !isAbsolute(between)
}
