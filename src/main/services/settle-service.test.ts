import { describe, expect, it } from 'vitest'
import { DEFAULT_CONSOLE_DISPLAY } from '../../shared/console-floor'
import { EventLog } from '../../shared/event-log'
import { DEFAULT_PANEL } from '../../shared/panel'
import { initialPaneStatus, type PaneStatus } from '../../shared/panes'
import { createProject, type Project } from '../../shared/project'
import { SETTLE_QUIET_MS } from '../../shared/settle'
import type { StateSnapshot } from '../../shared/state'
import type { PageRequests } from '../request-tracker'
import { RouteError } from '../route-error'
import { SettleService } from './settle-service'

const READY: PaneStatus = { ...initialPaneStatus(), load: 'loaded', geometry: 'ok' }

const shop = createProject('/repos/shop')
const [mobile, tablet, desktop] = shop.panes

function snapshotOf(project: Project | null, panes: Record<string, PaneStatus>): StateSnapshot {
  return {
    revision: 0,
    cursor: 0,
    project,
    panes,
    certificates: { trusted: [], waiting: [] },
    theme: { preference: 'system', system: 'dark', active: 'dark' },
    switcher: { open: false },
    panel: DEFAULT_PANEL,
    console: DEFAULT_CONSOLE_DISPLAY,
    scrollSync: { enabled: true },
    shot: null
  }
}

const allReady = (): Record<string, PaneStatus> =>
  Object.fromEntries(shop.panes.map((pane) => [pane.id, READY]))

/**
 * A settle service on a clock the test moves. `sleep` moves the clock and runs whatever
 * the test scheduled for that moment, so a run is the same every time.
 */
interface Harness {
  clock: { now: number }
  log: EventLog
  service: SettleService
  slept: number[]
  requests: Map<string, PageRequests>
  setStatuses(next: Record<string, PaneStatus>): void
  at(at: number, run: () => void): void
}

function harness(options: { project?: Project | null } = {}): Harness {
  const clock = { now: 10_000 }
  const log = new EventLog({ now: () => 1_800_000_000_000 + clock.now })
  let statuses = allReady()
  const requests = new Map<string, PageRequests>()
  const scheduled: { at: number; run: () => void }[] = []
  const slept: number[] = []
  const project = options.project === undefined ? shop : options.project

  const service = new SettleService({
    snapshot: () => snapshotOf(project, statuses),
    requestsOf: (pane) => requests.get(pane),
    log,
    now: () => clock.now,
    sleep: async (ms) => {
      slept.push(ms)
      const until = clock.now + ms
      for (;;) {
        const next = scheduled
          .filter((job) => job.at <= until)
          .sort((left, right) => left.at - right.at)[0]
        if (!next) break
        scheduled.splice(scheduled.indexOf(next), 1)
        clock.now = next.at
        next.run()
      }
      clock.now = until
    }
  })

  return {
    clock,
    log,
    service,
    slept,
    requests,
    setStatuses: (next) => {
      statuses = next
    },
    at: (at, run) => {
      scheduled.push({ at, run })
    }
  }
}

async function timeoutOf(promise: Promise<unknown>): Promise<RouteError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown
  )
  expect(error).toBeInstanceOf(RouteError)
  return error as RouteError
}

describe('settling', () => {
  it('answers at once, with the snapshot, when every pane is already settled', async () => {
    const { service, slept } = harness()
    const snapshot = await service.settle()
    expect(snapshot.project).toEqual(shop)
    expect(slept).toEqual([])
  })

  it('waits out the quiet window after a pane last logged', async () => {
    const { service, log, clock } = harness()
    log.append(mobile.id, { type: 'pane.attached', attempt: 1 })
    await service.settle()
    expect(clock.now).toBe(10_000 + SETTLE_QUIET_MS)
  })

  it('is never disturbed by the app’s own entries', async () => {
    const { service, log, slept } = harness()
    log.append(null, { type: 'project.navigated', url: 'http://localhost:3000/' })
    await service.settle()
    expect(slept).toEqual([])
  })

  it('waits for requests in flight, then for the quiet after the last one finishes', async () => {
    const { service, requests, at, clock } = harness()
    requests.set(tablet.id, { inFlight: 1, lastActivity: clock.now })
    at(10_700, () => requests.set(tablet.id, { inFlight: 0, lastActivity: 10_700 }))
    await service.settle()
    expect(clock.now).toBe(10_700 + SETTLE_QUIET_MS)
  })

  it('starts the quiet window again when a pane logs inside it', async () => {
    const { service, log, at, clock } = harness()
    log.append(mobile.id, { type: 'pane.attached', attempt: 1 })
    at(10_300, () => log.append(desktop.id, { type: 'pane.attached', attempt: 1 }))
    await service.settle()
    expect(clock.now).toBe(10_300 + SETTLE_QUIET_MS)
  })

  it('waits for a pane to be ready', async () => {
    const { service, setStatuses, at, clock } = harness()
    setStatuses({ ...allReady(), [mobile.id]: initialPaneStatus() })
    at(11_000, () => setStatuses(allReady()))
    await service.settle()
    expect(clock.now).toBeGreaterThanOrEqual(11_000)
    expect(clock.now).toBeLessThan(11_100)
  })
})

describe('timing out', () => {
  it('fails with TIMEOUT naming each unsettled pane and why', async () => {
    const { service, setStatuses, requests, log, at, clock } = harness()
    setStatuses({ ...allReady(), [mobile.id]: initialPaneStatus() })
    requests.set(tablet.id, { inFlight: 2, lastActivity: clock.now })
    // Desktop never goes quiet: it logs every 100ms.
    for (let time = 10_000; time <= 13_000; time += 100) {
      at(time, () => log.append(desktop.id, { type: 'pane.attached', attempt: 1 }))
    }

    const error = await timeoutOf(service.settle(2_000))

    expect(clock.now).toBe(12_000)
    expect(error.code).toBe('TIMEOUT')
    expect(error.message).toBe(
      'the panes did not settle within 2s: Mobile is not ready: it is still loading; ' +
        'Tablet has 2 requests in flight; Desktop was active within 500ms'
    )
    expect(error.details).toEqual({
      panes: [
        { pane: mobile.id, name: 'Mobile', reason: { kind: 'notReady', why: 'is still loading' } },
        { pane: tablet.id, name: 'Tablet', reason: { kind: 'inFlight', requests: 2 } },
        { pane: desktop.id, name: 'Desktop', reason: { kind: 'active', quietFor: 0 } }
      ]
    })
  })

  it('looks one last time at the deadline rather than giving up just before it settles', async () => {
    const { service, log, clock } = harness()
    log.append(mobile.id, { type: 'pane.attached', attempt: 1 })
    await service.settle(SETTLE_QUIET_MS)
    expect(clock.now).toBe(10_000 + SETTLE_QUIET_MS)
  })

  it('refuses at once with nothing open', async () => {
    const { service, slept } = harness({ project: null })
    const error = await timeoutOf(service.settle())
    expect(error.code).toBe('PROJECT_NOT_OPEN')
    expect(slept).toEqual([])
  })
})
