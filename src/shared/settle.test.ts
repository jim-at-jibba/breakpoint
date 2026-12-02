import { describe, expect, it } from 'vitest'
import { initialPaneStatus, type PaneStatus } from './panes'
import { createProject } from './project'
import {
  describeUnsettled,
  paneUnsettledReason,
  projectSettlement,
  quietSince,
  SETTLE_QUIET_MS,
  type PaneActivity
} from './settle'

const READY: PaneStatus = { ...initialPaneStatus(), load: 'loaded', geometry: 'ok' }
const LOADING: PaneStatus = initialPaneStatus()

const shop = createProject('/repos/shop')
const [mobile, tablet, desktop] = shop.panes

function activity(changes: Partial<PaneActivity> = {}): PaneActivity {
  return { status: READY, inFlight: 0, lastActivity: null, ...changes }
}

describe('the quiet window', () => {
  it('counts a pane that has done nothing as quiet for ever', () => {
    expect(quietSince(null, 1_000)).toBe(Infinity)
  })

  it('measures quiet from the last activity', () => {
    expect(quietSince(1_000, 1_200)).toBe(200)
  })

  it('reads activity stamped after now as activity now, not a negative quiet', () => {
    expect(quietSince(1_010, 1_000)).toBe(0)
  })

  it('is not quiet one millisecond short of the window, and is quiet on its edge', () => {
    const last = 10_000
    expect(
      paneUnsettledReason(activity({ lastActivity: last }), last + SETTLE_QUIET_MS - 1)
    ).toEqual({ kind: 'active', quietFor: SETTLE_QUIET_MS - 1 })
    expect(paneUnsettledReason(activity({ lastActivity: last }), last + SETTLE_QUIET_MS)).toBeNull()
  })
})

describe('one pane', () => {
  it('is settled when ready, with nothing in flight, and quiet', () => {
    expect(paneUnsettledReason(activity(), 0)).toBeNull()
  })

  it('is not ready before anything else, with the reason ready gives', () => {
    const reason = paneUnsettledReason(activity({ status: LOADING, inFlight: 3 }), 0)
    expect(reason).toEqual({ kind: 'notReady', why: 'is still loading' })
  })

  it('is not ready when the snapshot has no status for it', () => {
    expect(paneUnsettledReason(activity({ status: undefined }), 0)).toEqual({
      kind: 'notReady',
      why: 'has not reported yet'
    })
  })

  it('counts its requests in flight before its quiet', () => {
    expect(paneUnsettledReason(activity({ inFlight: 2, lastActivity: 0 }), 10)).toEqual({
      kind: 'inFlight',
      requests: 2
    })
  })

  it('is unsettled by a request in flight however long ago it started', () => {
    expect(paneUnsettledReason(activity({ inFlight: 1, lastActivity: 0 }), 60_000)).toEqual({
      kind: 'inFlight',
      requests: 1
    })
  })
})

describe('the project', () => {
  it('is settled when every pane is', () => {
    expect(projectSettlement(shop, () => activity({ lastActivity: 0 }), 1_000)).toEqual({
      settled: true
    })
  })

  it('names every unsettled pane in the project order, and only those', () => {
    const now = 5_000
    const byPane: Record<string, PaneActivity> = {
      [mobile.id]: activity({ inFlight: 1 }),
      [tablet.id]: activity({ lastActivity: 0 }),
      [desktop.id]: activity({ lastActivity: now - 100 })
    }
    expect(projectSettlement(shop, (pane) => byPane[pane], now)).toEqual({
      settled: false,
      panes: [
        { pane: mobile.id, name: mobile.name, reason: { kind: 'inFlight', requests: 1 } },
        { pane: desktop.id, name: desktop.name, reason: { kind: 'active', quietFor: 100 } }
      ],
      quietAt: null
    })
  })

  it('would be settled when the last pane to be active goes quiet, if nothing else happens', () => {
    const now = 5_000
    const byPane: Record<string, PaneActivity> = {
      [mobile.id]: activity({ lastActivity: now - 400 }),
      [tablet.id]: activity({ lastActivity: now - 50 }),
      [desktop.id]: activity()
    }
    const settlement = projectSettlement(shop, (pane) => byPane[pane], now)
    expect(settlement).toMatchObject({ settled: false, quietAt: now - 50 + SETTLE_QUIET_MS })
  })

  it('is settled only when every pane is quiet at the same moment', () => {
    // Mobile went quiet at 1,500 and then started again; tablet goes quiet at 2,100.
    // Each was quiet at some point, but never both at once until 2,300.
    const lastActivity: Record<string, number> = {
      [mobile.id]: 1_800,
      [tablet.id]: 1_600,
      [desktop.id]: 0
    }
    const at = (now: number): boolean =>
      projectSettlement(shop, (pane) => activity({ lastActivity: lastActivity[pane] }), now).settled
    expect(at(2_100)).toBe(false)
    expect(at(2_299)).toBe(false)
    expect(at(2_300)).toBe(true)
  })
})

describe('the reason a timeout gives', () => {
  it('names each pane and why it is not settled', () => {
    expect(
      describeUnsettled([
        { pane: 'a', name: 'Mobile', reason: { kind: 'notReady', why: 'is still loading' } },
        { pane: 'b', name: 'Tablet', reason: { kind: 'inFlight', requests: 1 } },
        { pane: 'c', name: 'Desktop', reason: { kind: 'inFlight', requests: 3 } },
        { pane: 'd', name: 'Wide', reason: { kind: 'active', quietFor: 120 } }
      ])
    ).toBe(
      'Mobile is not ready: it is still loading; Tablet has 1 request in flight; ' +
        'Desktop has 3 requests in flight; Wide was active within 500ms'
    )
  })
})
