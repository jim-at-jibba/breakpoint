import { describe, expect, it, vi } from 'vitest'
import {
  applyExpression,
  type ScrollMessage,
  clampRatio,
  ratioFor,
  readScrollMessage,
  SCROLL_APPLY,
  SCROLL_BINDING,
  SCROLL_SCRIPT,
  SCROLL_THROTTLE_MS,
  ScrollLeads,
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
    expect(applyExpression(Number.NaN, 3)).toBe(`globalThis["${SCROLL_APPLY}"](0, 3)`)
  })
})

describe('reading what the script says', () => {
  it('reads the install report and a scroll', () => {
    expect(readScrollMessage('{"type":"installed"}')).toEqual({ type: 'installed' })
    expect(
      readScrollMessage('{"type":"scroll","top":120,"max":900,"seen":4,"synced":true}')
    ).toEqual({ type: 'scroll', top: 120, max: 900, seen: 4, synced: true })
  })

  it('refuses anything else rather than trusting it', () => {
    expect(readScrollMessage('not json')).toBeNull()
    expect(readScrollMessage(42)).toBeNull()
    expect(readScrollMessage('null')).toBeNull()
    const scroll = { type: 'scroll', top: 1, max: 900, seen: 0, synced: false }
    expect(readScrollMessage(JSON.stringify(scroll))).not.toBeNull()
    expect(readScrollMessage(JSON.stringify({ ...scroll, top: '1' }))).toBeNull()
    expect(readScrollMessage(JSON.stringify({ ...scroll, top: -1 }))).toBeNull()
    expect(readScrollMessage(JSON.stringify({ ...scroll, seen: 1.5 }))).toBeNull()
    expect(readScrollMessage(JSON.stringify({ ...scroll, synced: 'yes' }))).toBeNull()
    expect(readScrollMessage('{"type":"scroll","top":1,"max":900}')).toBeNull()
    expect(readScrollMessage('{"type":"navigate"}')).toBeNull()
  })
})

describe('leading and following', () => {
  const panes = ['mobile', 'tablet', 'desktop']
  const at = (
    top: number,
    max: number,
    seen = 0,
    synced = false
  ): { top: number; max: number; seen: number; synced: boolean } => ({ top, max, seen, synced })

  it('moves every other pane to the leader’s share, and never the leader', () => {
    const leads = new ScrollLeads()

    expect(leads.report('mobile', at(900, 1800), panes)).toEqual([
      { pane: 'tablet', ratio: 0.5, move: 1 },
      { pane: 'desktop', ratio: 0.5, move: 1 }
    ])
  })

  it('does not take a report the script marked as sync’s for a lead', () => {
    const leads = new ScrollLeads()
    leads.report('mobile', at(1800, 1800), panes)

    expect(leads.report('tablet', at(1200, 1200, 1, true), panes)).toEqual([])
    expect(leads.report('desktop', at(700, 700, 1, true), panes)).toEqual([])
  })

  it('drops a report written before a move it had not yet been handed', () => {
    const leads = new ScrollLeads()
    // The tablet and mobile are scrolled at once; mobile's report arrives first.
    leads.report('mobile', at(200, 1000), panes)

    // The tablet's own report was written before mobile's lead reached it, and that lead
    // has since moved it: it is not where it says, so it leads nothing.
    expect(leads.report('tablet', at(700, 1000, 0), panes)).toEqual([])
    // Once the move has been handed over, the tablet's scrolls lead again.
    expect(leads.report('tablet', at(700, 1000, 1), panes)).toHaveLength(2)
  })

  it('lets a pane moved by sync lead the moment it is scrolled, with no window', () => {
    const leads = new ScrollLeads()
    leads.report('mobile', at(500, 1000), panes)

    expect(leads.report('tablet', at(400, 500, 1), panes)).toEqual([
      { pane: 'mobile', ratio: 0.8, move: 2 },
      { pane: 'desktop', ratio: 0.8, move: 2 }
    ])
  })

  it('forgets what was sent to a pane that went, so its next page can lead', () => {
    const leads = new ScrollLeads()
    leads.report('mobile', at(500, 1000), panes)
    leads.forget('tablet')

    expect(leads.report('tablet', at(100, 1000, 0), panes)).toHaveLength(2)
  })
})

/** Panes running the real script against stand-in pages, joined by `ScrollLeads`. */
function syncedPages(
  names: string[],
  heights: number[]
): { pages: Map<string, Page>; deliver(): void; ratios(): number[] } {
  const leads = new ScrollLeads()
  const pages = new Map(names.map((name, index) => [name, runScript({ height: heights[index] })]))
  /** Delivers everything every page has said, as the host would, until nobody says more. */
  const deliver = (): void => {
    for (let quiet = false; !quiet;) {
      quiet = true
      for (const [name, page] of pages) {
        for (const message of page.take()) {
          if (message.type !== 'scroll') continue
          quiet = false
          for (const move of leads.report(name, message, names)) {
            pages.get(move.pane)!.apply(move.ratio, move.move)
          }
        }
      }
    }
  }
  const ratios = (): number[] =>
    names.map((name) => {
      const { root } = pages.get(name)!
      return ratioFor(root.scrollTop, root.scrollHeight - root.clientHeight)
    })
  return { pages, deliver, ratios }
}

describe('scroll sync end to end, against the script', () => {
  const names = ['mobile', 'tablet', 'desktop']
  const heights = [6000, 4000, 2000]

  it('lets a follower scrolled by the user right after a sync move lead, taking every pane with it', async () => {
    vi.useFakeTimers()
    try {
      const { pages, deliver, ratios } = syncedPages(names, heights)
      const mobile = pages.get('mobile')!
      const tablet = pages.get('tablet')!

      mobile.scrollBy(2500)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)
      deliver()
      expect(ratios()).toEqual([0.5, 0.5, 0.5])

      // The user scrolls the tablet before the scroll sync made there has been reported:
      // well inside the old 400 ms window.
      tablet.scrollBy(-1200)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)
      deliver()
      // Every page's echo, including the old leader's, is reported and leads nothing.
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)
      deliver()

      expect(ratios()).toEqual([0.1, 0.1, 0.1])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not oscillate: a lead and its echoes settle, and each later lead is heard once', async () => {
    vi.useFakeTimers()
    try {
      const { pages, deliver, ratios } = syncedPages(names, heights)
      const mobile = pages.get('mobile')!
      const scrolled: number[] = []
      for (const top of [1000, 2000, 3000]) {
        mobile.scrollTo(top)
        for (let round = 0; round < 4; round += 1) {
          await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)
          deliver()
        }
        scrolled.push(pages.get('desktop')!.scrolledTo.length)
      }

      expect(ratios()).toEqual([0.6, 0.6, 0.6])
      // One move per lead, and nothing moved the leader back.
      expect(scrolled).toEqual([1, 2, 3])
      expect(mobile.scrolledTo).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends two panes scrolled at once in one place, not crossed over', async () => {
    vi.useFakeTimers()
    try {
      const { pages, deliver, ratios } = syncedPages(names, heights)
      pages.get('mobile')!.scrollTo(1000)
      pages.get('tablet')!.scrollTo(2700)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)
      deliver()
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)
      deliver()

      const [first, ...rest] = ratios()
      expect(rest).toEqual(rest.map(() => first))
    } finally {
      vi.useRealTimers()
    }
  })
})

interface Page {
  sent: unknown[]
  root: { scrollTop: number; scrollHeight: number; clientHeight: number }
  /** The user scrolls the page, and it fires its scroll event. */
  scrollTo(top: number): void
  scrollBy(delta: number): void
  /** What the page has said since this was last asked, as the host reads it. */
  take(): ScrollMessage[]
  apply(ratio: number, move?: number): unknown
  world: Record<string, unknown>
  scrolledTo: Array<{ top: number }>
}

/**
 * The script run against a stand-in page, as the isolated world would run it. A scroll the
 * script makes fires its event later, as a page's does; one the user makes fires at once.
 */
function runScript({ inFrame = false, height = 3000 } = {}): Page {
  const sent: unknown[] = []
  let taken = 0
  const root = { scrollTop: 0, scrollHeight: height, clientHeight: 1000 }
  const listeners: Array<() => void> = []
  const fire = (): void => listeners.forEach((listener) => listener())
  const scrolledTo: Array<{ top: number }> = []
  const world: Record<string, unknown> = {
    [SCROLL_BINDING]: (payload: string) => sent.push(JSON.parse(payload))
  }
  const fakeWindow = {
    scrollTo: (options: { top: number }) => {
      scrolledTo.push(options)
      root.scrollTop = options.top
      setTimeout(fire, 0)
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
  const scrollTo = (top: number): void => {
    root.scrollTop = Math.min(root.scrollHeight - root.clientHeight, Math.max(0, top))
    fire()
  }
  return {
    sent,
    root,
    world,
    scrolledTo,
    scrollTo,
    scrollBy: (delta) => scrollTo(root.scrollTop + delta),
    take: () => {
      const pending = sent.slice(taken)
      taken = sent.length
      return pending.map((message) => readScrollMessage(JSON.stringify(message))!)
    },
    apply: (ratio, move = 1) =>
      (world[SCROLL_APPLY] as (ratio: number, move: number) => unknown)(ratio, move)
  }
}

describe('the scroll script', () => {
  it('reports installing, then the position it scrolled to', async () => {
    vi.useFakeTimers()
    try {
      const page = runScript()
      expect(page.sent).toEqual([{ type: 'installed' }])

      page.scrollTo(500)
      page.scrollTo(900)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)

      // Throttled, and the last position is the one sent.
      expect(page.sent).toEqual([
        { type: 'installed' },
        { type: 'scroll', top: 900, max: 2000, seen: 0, synced: false }
      ])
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

  it('marks the report of a scroll it made for sync, and says which move it had seen', async () => {
    vi.useFakeTimers()
    try {
      const page = runScript()
      page.take()

      page.apply(0.5, 3)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)

      expect(page.take()).toEqual([{ type: 'scroll', top: 1000, max: 2000, seen: 3, synced: true }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a user scroll that overtook a sync move unmarked, then marks nothing it did not make', async () => {
    vi.useFakeTimers()
    try {
      const page = runScript()
      page.take()

      // The move, then the user, before either scroll event has been reported.
      page.apply(0.5, 1)
      page.scrollTo(1001)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS * 2)
      // The user scrolls back to exactly where sync had put the page: theirs, not sync's.
      page.scrollTo(1000)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)

      expect(page.take()).toEqual([
        { type: 'scroll', top: 1001, max: 2000, seen: 1, synced: false },
        { type: 'scroll', top: 1000, max: 2000, seen: 1, synced: false }
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a return to the last reported position after an intervening sync move', async () => {
    vi.useFakeTimers()
    try {
      const page = runScript()
      page.scrollTo(200)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)
      page.take()

      page.apply(0.5, 1)
      page.scrollTo(200)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS)

      expect(page.take()).toEqual([{ type: 'scroll', top: 200, max: 2000, seen: 1, synced: false }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the mark for a move’s scroll event that arrives after its report', async () => {
    vi.useFakeTimers()
    try {
      const page = runScript()
      page.take()

      // The user was scrolling, and the throttled report goes after the move but before
      // the move's own scroll event.
      page.scrollTo(200)
      page.apply(0.5, 1)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(SCROLL_THROTTLE_MS * 2)

      expect(page.take()).toEqual([{ type: 'scroll', top: 1000, max: 2000, seen: 1, synced: true }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays out of frames inside the page', () => {
    const page = runScript({ inFrame: true })

    expect(page.sent).toEqual([])
    expect(page.world[SCROLL_APPLY]).toBeUndefined()
  })
})
