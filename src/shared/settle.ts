import { whyPaneIsNotReady, type PaneStatus } from './panes'
import type { Project } from './project'

/**
 * Whether the project has stopped changing, which is stronger than ready ([CONTEXT.md]
 * **Settled**, [ADR-0030]). A pane is settled when it is ready, has no request in
 * flight, and `SETTLE_QUIET_MS` have passed with no entry from it and no request of its
 * starting or finishing. The project is settled when every pane is, at the same moment.
 *
 * Pure arithmetic over what the main process observes, so the one rule is the one the
 * route waits on and the one its timeout explains: a reason given here is the condition
 * that was not met, and cannot drift from it.
 */

/** How long a pane must go without activity before it counts as quiet. */
export const SETTLE_QUIET_MS = 500

/** How long `settle` waits when no timeout is given. */
export const SETTLE_TIMEOUT_MS = 10_000

/**
 * The longest a caller may ask `settle` to wait. Finite, because a route call held open
 * without end is a connection the app can never let go of.
 */
export const MAX_SETTLE_TIMEOUT_MS = 600_000

/** What the main process knows about one pane at one moment. */
export interface PaneActivity {
  /** What is observed of the pane; undefined when the snapshot has no status for it. */
  status: PaneStatus | undefined
  /** Requests its page has started and not yet finished. An upgraded websocket is not one. */
  inFlight: number
  /**
   * When the pane last did anything that counts: an entry tagged with it, or a request of
   * its starting or finishing. Null when it has done nothing yet. The app's own entries
   * are untagged and never land here.
   */
  lastActivity: number | null
}

/** Why one pane is not settled. Load and geometry first, then the network, then quiet. */
export type UnsettledReason =
  | { kind: 'notReady'; why: string }
  | { kind: 'inFlight'; requests: number }
  /** `quietFor` is how long the pane has been quiet, always under `SETTLE_QUIET_MS`. */
  | { kind: 'active'; quietFor: number }

export interface UnsettledPane {
  pane: string
  name: string
  reason: UnsettledReason
}

export type Settlement =
  | { settled: true }
  | {
      settled: false
      /** Every unsettled pane, in the project's order. */
      panes: UnsettledPane[]
      /**
       * When the project would be settled if nothing else happened, or null when some
       * pane is waiting on something other than time — a load, a request.
       */
      quietAt: number | null
    }

/** Why a pane is not settled at `now`, or null if it is. */
export function paneUnsettledReason(activity: PaneActivity, now: number): UnsettledReason | null {
  if (!activity.status) return { kind: 'notReady', why: 'has not reported yet' }
  const why = whyPaneIsNotReady(activity.status)
  if (why !== null) return { kind: 'notReady', why }
  if (activity.inFlight > 0) return { kind: 'inFlight', requests: activity.inFlight }
  const quietFor = quietSince(activity.lastActivity, now)
  if (quietFor < SETTLE_QUIET_MS) return { kind: 'active', quietFor }
  return null
}

/**
 * How long a pane has gone without activity at `now`. A pane that has done nothing has
 * been quiet forever. A last activity stamped after `now` — a clock read a moment later
 * by whoever stamped it — is activity now, never a negative quiet.
 */
export function quietSince(lastActivity: number | null, now: number): number {
  if (lastActivity === null) return Infinity
  return Math.max(0, now - lastActivity)
}

/**
 * Every pane of the project, judged at the one moment `now`. Settled only when every
 * pane is: a pane that went quiet and then started again is not settled because it was
 * quiet earlier.
 */
export function projectSettlement(
  project: Project,
  activityOf: (pane: string) => PaneActivity,
  now: number
): Settlement {
  const panes: UnsettledPane[] = []
  let quietAt: number | null = now
  for (const pane of project.panes) {
    const activity = activityOf(pane.id)
    const reason = paneUnsettledReason(activity, now)
    if (reason === null) continue
    panes.push({ pane: pane.id, name: pane.name, reason })
    if (reason.kind !== 'active' || quietAt === null) {
      quietAt = null
      continue
    }
    quietAt = Math.max(quietAt, now - reason.quietFor + SETTLE_QUIET_MS)
  }
  if (panes.length === 0) return { settled: true }
  return { settled: false, panes, quietAt }
}

/** One pane's reason, with its name on the front, as a terminal reads it. */
export function describeUnsettledPane({ name, reason }: UnsettledPane): string {
  switch (reason.kind) {
    case 'notReady':
      return `${name} is not ready: it ${reason.why}`
    case 'inFlight':
      return `${name} has ${reason.requests} ${reason.requests === 1 ? 'request' : 'requests'} in flight`
    case 'active':
      return `${name} was active within ${SETTLE_QUIET_MS}ms`
  }
}

/** Every unsettled pane's reason, as one message. */
export function describeUnsettled(panes: readonly UnsettledPane[]): string {
  return panes.map(describeUnsettledPane).join('; ')
}
