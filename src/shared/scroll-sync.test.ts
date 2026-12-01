import { describe, expect, it, vi } from 'vitest'
import {
  applyExpression,
  clampRatio,
  ratioFor,
  readScrollMessage,
  SCROLL_APPLY,
  SCROLL_BINDING,
  SCROLL_ECHO_WINDOW_MS,
  SCROLL_SCRIPT,
  SCROLL_THROTTLE_MS,
  ScrollEchoes,
  topFor
} from './scroll-sync'

describe('mapping a scroll position to a share of scrollable height', () => {
  it('reads the top as 0, the bottom as 1, and halfway as half', () => {
    expect(ratioFor(0, 2000)).toBe(0)
    expect(ratioFor(2000, 2000)).toBe(1)
    expect(ratioFor(1000, 2000)).toBe(0.5)
  })

  it('reads a page that cannot scroll as at its top', () => {
    expect(ratioFor(0, 0)).toBe(0)
    expect(ratioFor(40, 0)).toBe(0)
  })

  it('clamps an overscroll, such as a rubber-band past either end', () => {
    expect(ratioFor(2100, 2000)).toBe(1)
    expect(ratioFor(-30, 2000)).toBe(0)
  })

  it('puts a page at the same share of its own height, on a whole pixel', () => {
    expect(topFor(0.5, 5000)).toBe(2500)
    expect(topFor(1, 5000)).toBe(5000)
    expect(topFor(1 / 3, 1000)).toBe(333)
    expect(topFor(0.7, 0)).toBe(0)
  })

  it('maps the bottom of a short page to the bottom of a long one', () => {
    expect(topFor(ratioFor(800, 800), 6400)).toBe(6400)
  })

  it('never sends a page outside its range on a ratio it was not given', () => {
    expect(clampRatio(Number.NaN)).toBe(0)
    expect(clampRatio(Number.POSITIVE_INFINITY)).toBe(0)
    expect(clampRatio(2)).toBe(1)
    expect(applyExpression(Number.NaN)).toBe(`globalThis["${SCROLL_APPLY}"](0)`)
  })
})

describe('reading what the script says', () => {
  it('reads the install report and a scroll', () => {
    expect(readScrollMessage('{"type":"installed"}')).toEqual({ type: 'installed' })
    expect(readScrollMessage('{"type":"scroll","top":120,"max":900}')).toEqual({
      type: 'scroll',
      top: 120,
      max: 900
    })
  })

  it('refuses anything else rather than trusting it', () => {
    expect(readScrollMessage('not json')).toBeNull()
    expect(readScrollMessage(42)).toBeNull()
    expect(readScrollMessage('null')).toBeNull()
    expect(readScrollMessage('{"type":"scroll","top":"1","max":900}')).toBeNull()
    expect(readScrollMessage('{"type":"scroll","top":-1,"max":900}')).toBeNull()
    expect(readScrollMessage('{"type":"navigate"}')).toBeNull()
  })
})

describe('leading and swallowing the echo', () => {
  const panes = ['mobile', 'tablet', 'desktop']

  it('moves every other pane to the leader’s share, and never the leader', () => {
    const echoes = new ScrollEchoes()

    expect(echoes.report('mobile', { top: 900, max: 1800 }, panes, 0)).toEqual([
      { pane: 'tablet', ratio: 0.5 },
      { pane: 'desktop', ratio: 0.5 }
    ])
  })

  it('swallows a synced pane’s echo, so it does not re-emit', () => {
    const echoes = new ScrollEchoes()
    echoes.report('mobile', { top: 1800, max: 1800 }, panes, 0)

    expect(echoes.report('tablet', { top: 1200, max: 1200 }, panes, 60)).toEqual([])
    expect(echoes.report('desktop', { top: 700, max: 700 }, panes, 70)).toEqual([])
  })

  it('does not oscillate: a lead, its echoes, and the next lead are each heard once', () => {
    const echoes = new ScrollEchoes()
    const moved: string[] = []
    let now = 0
    // The leader scrolls; every follower lands where it was sent and reports it.
    const step = (leader: string, ratio: number): void => {
      const moves = echoes.report(leader, { top: ratio * 1000, max: 1000 }, panes, now)
      moved.push(...moves.map((move) => `${leader}→${move.pane}`))
      for (const move of moves) {
        now += 5
        // Each echo is swallowed: had it led, the leader would be moved back.
        expect(echoes.report(move.pane, { top: move.ratio * 1000, max: 1000 }, panes, now)).toEqual(
          []
        )
      }
      now += SCROLL_THROTTLE_MS
    }

    step('mobile', 0.2)
    step('mobile', 0.4)
    step('mobile', 0.6)

    expect(moved).toEqual([
      'mobile→tablet',
      'mobile→desktop',
      'mobile→tablet',
      'mobile→desktop',
      'mobile→tablet',
      'mobile→desktop'
    ])
  })

  it('swallows an intermediate position overtaken by a later move', () => {
    const echoes = new ScrollEchoes()
    echoes.report('mobile', { top: 100, max: 1000 }, panes, 0)
    echoes.report('mobile', { top: 300, max: 1000 }, panes, 50)

    // The tablet reports where the first move left it, after the second was sent.
    expect(echoes.report('tablet', { top: 100, max: 1000 }, panes, 60)).toEqual([])
    // Then where the second one did, which ends what it expected.
    expect(echoes.report('tablet', { top: 300, max: 1000 }, panes, 110)).toEqual([])
    // So the developer scrolling it next leads.
    expect(echoes.report('tablet', { top: 500, max: 1000 }, panes, 400)).toHaveLength(2)
  })

  it('lets a synced pane lead once its echo has arrived', () => {
    const echoes = new ScrollEchoes()
    echoes.report('mobile', { top: 500, max: 1000 }, panes, 0)
    echoes.report('tablet', { top: 250, max: 500 }, panes, 40)

    expect(echoes.report('tablet', { top: 400, max: 500 }, panes, 200)).toEqual([
      { pane: 'mobile', ratio: 0.8 },
      { pane: 'desktop', ratio: 0.8 }
    ])
  })

  it('lets a pane lead once its echo window has closed, whatever it reported', () => {
    const echoes = new ScrollEchoes()
    echoes.report('mobile', { top: 500, max: 1000 }, panes, 0)

    expect(
      echoes.report('tablet', { top: 10, max: 500 }, panes, SCROLL_ECHO_WINDOW_MS + 1)
    ).toHaveLength(2)
  })

  it('expects no echo from a pane the move left where it was', () => {
    const echoes = new ScrollEchoes()
    const [, toDesktop] = echoes.report('mobile', { top: 0, max: 1000 }, panes, 0)
    echoes.unmoved('desktop', toDesktop.ratio)

    expect(echoes.report('desktop', { top: 600, max: 1000 }, panes, 20)).toHaveLength(2)
  })

  it('keeps expecting a later move when an earlier one is said to have done nothing', () => {
    const echoes = new ScrollEchoes()
    echoes.report('mobile', { top: 0, max: 1000 }, panes, 0)
    echoes.report('mobile', { top: 500, max: 1000 }, panes, 50)
    echoes.unmoved('desktop', 0)

    expect(echoes.report('desktop', { top: 500, max: 1000 }, panes, 60)).toEqual([])
  })

  it('forgets what a pane that went was expected to say', () => {
    const echoes = new ScrollEchoes()
    echoes.report('mobile', { top: 500, max: 1000 }, panes, 0)
    echoes.forget('tablet')

    expect(echoes.report('tablet', { top: 100, max: 1000 }, panes, 10)).toHaveLength(2)
  })
})

/** The script run against a stand-in page, as the isolated world would run it. */
function runScript({ inFrame = false } = {}): {
  sent: unknown[]
  root: { scrollTop: number; scrollHeight: number; clientHeight: number }
  scroll(): void
  apply(ratio: number): unknown
  world: Record<string, unknown>
  scrolledTo: Array<{ top: number }>
} {
  const sent: unknown[] = []
  const root = { scrollTop: 0, scrollHeight: 3000, clientHeight: 1000 }
  const listeners: Array<() => void> = []
  const scrolledTo: Array<{ top: number }> = []
  const world: Record<string, unknown> = {
    [SCROLL_BINDING]: (payload: string) => sent.push(JSON.parse(payload))
  }
  const fakeWindow = {
    scrollTo: (options: { top: number }) => {
      scrolledTo.push(options)
      root.scrollTop = options.top
    }
  } as Record<string, unknown>
  fakeWindow.top = inFrame ? {} : fakeWindow
  const run = new Function(
    'globalThis',
    'window',
    'document',
    'addEventListener',
    'setTimeout',
    'Date',
    SCROLL_SCRIPT
  ) as (...args: unknown[]) => void
  run(
    world,
    fakeWindow,
    { scrollingElement: root },
    (type: string, listener: () => void) => {
      if (type === 'scroll') listeners.push(listener)
    },
    setTimeout,
    Date
  )
  return {
    sent,
    root,
    world,
    scrolledTo,
    scroll: () => listeners.forEach((listener) => listener()),
    apply: (ratio) => (world[SCROLL_APPLY] as (ratio: number) => unknown)(ratio)
  }
}

describe('the scroll script', () => {
  it('reports installing, then the position it scrolled to', async () => {
    vi.useFakeTimers()
    try {
      const page = runScript()
      expect(page.sent).toEqual([{ type: 'installed' }])

      page.root.scrollTop = 500
      page.scroll()
      page.root.scrollTop = 900
      page.scroll()
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)

      // Throttled, and the last position is the one sent.
      expect(page.sent).toEqual([{ type: 'installed' }, { type: 'scroll', top: 900, max: 2000 }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('moves the page the way `topFor` would, and says whether it moved', () => {
    const page = runScript()

    expect(page.apply(0.5)).toBe(true)
    expect(page.root.scrollTop).toBe(topFor(0.5, 2000))
    expect(page.apply(0.5)).toBe(false)
    expect(page.apply(1)).toBe(true)
    expect(page.root.scrollTop).toBe(2000)
    expect(page.scrolledTo).toHaveLength(2)
  })

  it('stays out of frames inside the page', () => {
    const page = runScript({ inFrame: true })

    expect(page.sent).toEqual([])
    expect(page.world[SCROLL_APPLY]).toBeUndefined()
  })
})
