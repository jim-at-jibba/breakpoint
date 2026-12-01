/**
 * Scroll sync (#96): scrolling one pane scrolls the others to the same share of their
 * scrollable height. Proportional, because the panes are one page at different widths and
 * share nothing else that could be lined up without the locator work of Phase 6.
 *
 * The pane that scrolled leads. A pane scrolled by sync swallows its own echo (N5): the
 * scroll its page reports back is recognised as sync's and never leads, so panes cannot
 * fight or bounce.
 *
 * Each pane reports from a script the attachment installs with
 * `Page.addScriptToEvaluateOnNewDocument` in an isolated world, through a binding added
 * with `Runtime.addBinding` and exposed to that world only. The page cannot see the binding
 * or the script, and the script cannot see the page's globals. The script silently never
 * runs without `Page.enable` ([ADR-0019], amended), so the attachment waits for its
 * install report rather than trusting that its commands succeeded.
 *
 * Pure, so the mapping and the bookkeeping are tested without a page.
 */

/** The isolated world the scroll script runs in, and the context the binding is exposed to. */
export const SCROLL_WORLD = 'breakpoint-scroll'

/** The binding the script reports through. It exists in `SCROLL_WORLD` and nowhere else. */
export const SCROLL_BINDING = '__breakpointScrollReport'

/** What the script defines in its own world for sync to move the page by. */
export const SCROLL_APPLY = '__breakpointScrollTo'

/** At most one report per this many milliseconds while a page scrolls, and always the last. */
export const SCROLL_THROTTLE_MS = 50

/**
 * How long a pane scrolled by sync treats anything its page reports as sync's. Longer than
 * the throttle plus a round trip, so the report of an intermediate position — the page
 * moved to one ratio, reported it, and was moved again before the report arrived — is
 * swallowed rather than taken for a lead.
 */
export const SCROLL_ECHO_WINDOW_MS = 400

/**
 * How far a report may sit from the position sync asked for and still be its echo, in CSS
 * pixels. A ratio lands on a whole pixel, or a sub-pixel one at a fractional zoom.
 */
export const SCROLL_ECHO_TOLERANCE_PX = 2

/**
 * How long after a page has finished loading its install report may still be missing
 * before the pane is degraded. The script runs as the document is created, well before
 * the load finishes, so this is a margin for the two arriving on separate channels.
 */
export const SCROLL_INSTALL_DEADLINE_MS = 2000

/** The commands that install the script, in the order they are sent. */
export const SCROLL_INSTALL_COMMANDS = [
  'Page.enable',
  'Runtime.addBinding',
  'Page.addScriptToEvaluateOnNewDocument'
] as const

// ---------------------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------------------

/** A share of scrollable height, from 0 at the top to 1 at the bottom. */
export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0
  return Math.min(1, Math.max(0, ratio))
}

/**
 * Where a page is, as a share of how far it can scroll. A page that cannot scroll is at
 * its top.
 */
export function ratioFor(top: number, max: number): number {
  if (!(max > 0)) return 0
  return clampRatio(top / max)
}

/** Where a page that can scroll `max` pixels is put to stand at `ratio`. */
export function topFor(ratio: number, max: number): number {
  if (!(max > 0)) return 0
  return Math.round(clampRatio(ratio) * max)
}

// ---------------------------------------------------------------------------------------
// What the script says
// ---------------------------------------------------------------------------------------

export type ScrollMessage =
  /** The script ran in this document: the pane can lead and be led. */
  | { type: 'installed' }
  /** The page scrolled to `top` of the `max` pixels it can, in CSS pixels. */
  | { type: 'scroll'; top: number; max: number }

/**
 * A binding call's payload, or null for anything else. The binding lives in a world the
 * page cannot reach, but a payload is still read rather than trusted.
 */
export function readScrollMessage(payload: unknown): ScrollMessage | null {
  if (typeof payload !== 'string') return null
  let raw: unknown
  try {
    raw = JSON.parse(payload)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const { type, top, max } = raw as Record<string, unknown>
  if (type === 'installed') return { type }
  if (type === 'scroll' && isPixels(top) && isPixels(max)) return { type, top, max }
  return null
}

function isPixels(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * The script, as installed in `SCROLL_WORLD` on every new document. Main frame only: a
 * frame inside the page has a scroll of its own that no other pane has a counterpart of.
 *
 * It reports once on installing, then the page's scroll position, throttled with the last
 * position always sent. It defines `SCROLL_APPLY` in its own world, which answers whether
 * the page moved, so sync can tell a pane that will echo from one that was already there.
 * `topFor` is repeated inside it: the script is text, and a test holds the two together.
 */
export const SCROLL_SCRIPT = `(() => {
  if (window.top !== window) return;
  const report = globalThis[${JSON.stringify(SCROLL_BINDING)}];
  if (typeof report !== 'function') return;
  const send = (message) => report(JSON.stringify(message));
  const measure = () => {
    const root = document.scrollingElement || document.documentElement;
    if (!root) return { top: 0, max: 0 };
    return {
      top: Math.max(0, root.scrollTop),
      max: Math.max(0, root.scrollHeight - root.clientHeight)
    };
  };
  let timer = 0;
  let last = 0;
  const flush = () => {
    timer = 0;
    last = Date.now();
    const { top, max } = measure();
    send({ type: 'scroll', top, max });
  };
  addEventListener('scroll', () => {
    if (timer) return;
    timer = setTimeout(flush, Math.max(0, ${SCROLL_THROTTLE_MS} - (Date.now() - last)));
  }, { passive: true });
  globalThis[${JSON.stringify(SCROLL_APPLY)}] = (ratio) => {
    const { top, max } = measure();
    const share = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
    const target = max > 0 ? Math.round(share * max) : 0;
    if (Math.abs(target - top) < 1) return false;
    window.scrollTo({ top: target, behavior: 'instant' });
    return true;
  };
  send({ type: 'installed' });
})();`

/** The expression that moves a page, evaluated in the script's own world. */
export function applyExpression(ratio: number): string {
  return `globalThis[${JSON.stringify(SCROLL_APPLY)}](${clampRatio(ratio)})`
}

// ---------------------------------------------------------------------------------------
// Leading, following, and swallowing the echo
// ---------------------------------------------------------------------------------------

/** One pane to move, and the share of its scrollable height to move it to. */
export interface ScrollMove {
  pane: string
  ratio: number
}

interface Expectation {
  ratio: number
  until: number
}

/**
 * Who leads and what is an echo (N5). A pane's report either leads — every other pane is
 * moved to its ratio — or is the echo of a move sync made, and is swallowed.
 *
 * A pane moved by sync expects to hear about it. Until its echo window closes, anything it
 * reports is sync's: the report that lands where it was sent ends the expectation, and one
 * that lands elsewhere is an intermediate position overtaken by a later move. The pane
 * that leads is never moved by its own lead, so the leader is never told to go where it
 * already is.
 *
 * "Last interacted" is not used to pick the leader: telling the developer's scroll from
 * the page's own needs Phase 6's input tracking. A page scrolling itself leads too.
 */
export class ScrollEchoes {
  private readonly expected = new Map<string, Expectation>()

  constructor(
    private readonly windowMs = SCROLL_ECHO_WINDOW_MS,
    private readonly tolerancePx = SCROLL_ECHO_TOLERANCE_PX
  ) {}

  /**
   * `pane` reported scrolling to `top` of `max`. The moves that follow, one per pane in
   * `targets` other than it, or none when the report is an echo. Each move is expected
   * back as an echo from the moment it is returned.
   */
  report(
    pane: string,
    { top, max }: { top: number; max: number },
    targets: readonly string[],
    now: number
  ): ScrollMove[] {
    if (this.isEcho(pane, top, max, now)) return []
    const ratio = ratioFor(top, max)
    const moves: ScrollMove[] = []
    for (const target of targets) {
      if (target === pane) continue
      this.expected.set(target, { ratio, until: now + this.windowMs })
      moves.push({ pane: target, ratio })
    }
    return moves
  }

  /** The move to `pane` did not change where its page stands, so no echo is coming. */
  unmoved(pane: string, ratio: number): void {
    if (this.expected.get(pane)?.ratio === ratio) this.expected.delete(pane)
  }

  /** The pane's page or guest went: nothing it was expected to say will arrive. */
  forget(pane: string): void {
    this.expected.delete(pane)
  }

  private isEcho(pane: string, top: number, max: number, now: number): boolean {
    const expected = this.expected.get(pane)
    if (!expected) return false
    if (now > expected.until) {
      this.expected.delete(pane)
      return false
    }
    // Where sync sent it, give or take a pixel's rounding: the echo has arrived.
    if (Math.abs(top - topFor(expected.ratio, max)) <= this.tolerancePx) {
      this.expected.delete(pane)
    }
    return true
  }
}

// ---------------------------------------------------------------------------------------
// The toggle
// ---------------------------------------------------------------------------------------

/**
 * Whether scroll sync is on: what `app.setScrollSync` answers and the snapshot carries. The
 * app's, not a project's, and on unless the developer turned it off. Off leaves every pane
 * where it is when another scrolls; the script still reports, so turning it back on needs
 * no reload.
 */
export interface ScrollSyncState {
  enabled: boolean
}
