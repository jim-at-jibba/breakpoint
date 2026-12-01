import type { EventLog } from '../../shared/event-log'
import {
  describeUnsettled,
  projectSettlement,
  SETTLE_QUIET_MS,
  SETTLE_TIMEOUT_MS,
  type Settlement
} from '../../shared/settle'
import type { StateSnapshot } from '../../shared/state'
import type { PageRequests } from '../request-tracker'
import { RouteError } from '../route-error'

/**
 * `settle`: waits until the project is settled ([CONTEXT.md] **Settled**, [ADR-0030]) and
 * answers with the snapshot that was true when it became so, cursor and all. What settled
 * means is `projectSettlement`'s; this only gathers what it judges and decides when to
 * look again.
 *
 * Activity is an entry tagged with the pane, or a request of its page starting or
 * finishing. The app's own entries are untagged, so a project-level entry never resets
 * anyone's quiet. Every pane is judged at one `now`, so "every pane settled" means at
 * once and not each in turn.
 */

/** How often to look again while some pane is waiting on a load or a request. */
const SETTLE_POLL_MS = 50

export interface SettleDependencies {
  /** The snapshot every surface renders from; what `settle` answers with. */
  snapshot(): StateSnapshot
  /** What the pane's current page has in flight, or nothing if it has no page. */
  requestsOf(pane: string): PageRequests | undefined
  log: Pick<EventLog, 'subscribe'>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export class SettleService {
  /** Recent pane entries, oldest activity first. */
  private readonly lastEntry = new Map<string, number>()
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(private readonly dependencies: SettleDependencies) {
    this.now = dependencies.now ?? (() => Math.floor(performance.now()))
    this.sleep = dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    dependencies.log.subscribe(({ entry }) => {
      if (entry.pane === null) return
      const now = this.now()
      for (const [pane, time] of this.lastEntry) {
        if (now - time < SETTLE_QUIET_MS) break
        this.lastEntry.delete(pane)
      }
      this.lastEntry.delete(entry.pane)
      this.lastEntry.set(entry.pane, now)
    })
  }

  /**
   * Resolves with the snapshot once every pane is settled at once, or fails with
   * `TIMEOUT` after `timeout` ms naming each pane that was not and why. Nothing open is
   * `PROJECT_NOT_OPEN` at once: there is nothing to settle, and waiting would not change it.
   */
  async settle(timeout: number = SETTLE_TIMEOUT_MS): Promise<StateSnapshot> {
    const deadline = this.now() + timeout
    for (;;) {
      const snapshot = this.dependencies.snapshot()
      const now = this.now()
      const settlement = this.judge(snapshot, now)
      if (settlement.settled) return snapshot
      if (now >= deadline) {
        throw new RouteError(
          'TIMEOUT',
          `the panes did not settle within ${formatTimeout(timeout)}: ${describeUnsettled(settlement.panes)}`,
          { panes: settlement.panes }
        )
      }
      // Waiting on time alone, nothing is worth looking at before the quiet window ends;
      // waiting on a load or a request, it could end at any moment.
      const wake = settlement.quietAt === null ? now + SETTLE_POLL_MS : settlement.quietAt
      await this.sleep(Math.max(1, Math.min(wake, deadline) - now))
    }
  }

  private judge(snapshot: StateSnapshot, now: number): Settlement {
    const { project } = snapshot
    if (!project)
      throw new RouteError('PROJECT_NOT_OPEN', 'no project is open, so nothing can settle')
    return projectSettlement(
      project,
      (pane) => {
        const requests = this.dependencies.requestsOf(pane)
        const entry = this.lastEntry.get(pane) ?? null
        const request = requests?.lastActivity ?? null
        return {
          status: snapshot.panes[pane],
          inFlight: requests?.inFlight ?? 0,
          lastActivity:
            entry === null || request === null ? (entry ?? request) : Math.max(entry, request)
        }
      },
      now
    )
  }
}

function formatTimeout(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`
}
