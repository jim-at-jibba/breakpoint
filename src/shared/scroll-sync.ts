/**
 * Scroll sync (#96): scrolling one pane scrolls the others to the same share of their
 * scrollable height. Proportional, because the panes are one page at different widths and
 * share nothing else that could be lined up without the locator work of Phase 6.
 *
 * The pane that scrolled leads. A pane scrolled by sync does not re-emit (N5): its script
 * knows which scrolls it made on sync's behalf and marks the report of one, so the host
 * never takes it for a lead and panes cannot fight or bounce. A scroll the script did not
 * make leads at once, however soon after a move it comes (#101).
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
 * How far a page may sit from where sync last put it and still be there, in CSS pixels. A
 * move lands on a whole pixel, and the page reads back a sub-pixel one at a fractional zoom.
 */
export const SCROLL_SYNCED_TOLERANCE_PX = 1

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
  /**
   * The page scrolled to `top` of the `max` pixels it can, in CSS pixels. `synced` when it
   * stands where the last sync move put it, so the scroll was sync's and leads nothing.
   * `seen` is the last move the script was handed, so the host can tell a report written
   * before a move overwrote it.
   */
  | { type: 'scroll'; top: number; max: number; seen: number; synced: boolean }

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
  const { type, top, max, seen, synced } = raw as Record<string, unknown>
  if (type === 'installed') return { type }
  if (
    type === 'scroll' &&
    isPixels(top) &&
    isPixels(max) &&
    Number.isSafeInteger(seen) &&
    (seen as number) >= 0 &&
    typeof synced === 'boolean'
  ) {
    return { type, top, max, seen: seen as number, synced }
  }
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
 * position always sent and a position it has just sent not sent again. It defines `SCROLL_APPLY` in its own world, which takes a ratio and
 * the move's sequence number and answers whether the page moved.
 *
 * Where a move put the page is remembered, and a report from there is marked `synced`: the
 * scroll events a move causes arrive after it, in their own time, and may be coalesced with
 * a throttled report or follow one. The mark holds until the page reports standing anywhere
 * else, which only a scroll the script did not make can do, and that report leads.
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
  let seen = 0;
  let placed = null;
  let timer = 0;
  let last = 0;
  let said = null;
  const flush = () => {
    timer = 0;
    last = Date.now();
    const { top, max } = measure();
    if (said && said.top === top && said.max === max) return;
    said = { top, max };
    const synced = placed !== null && Math.abs(top - placed) <= ${SCROLL_SYNCED_TOLERANCE_PX};
    if (!synced) placed = null;
    send({ type: 'scroll', top, max, seen, synced });
  };
  addEventListener('scroll', () => {
    if (timer) return;
    timer = setTimeout(flush, Math.max(0, ${SCROLL_THROTTLE_MS} - (Date.now() - last)));
  }, { passive: true });
  globalThis[${JSON.stringify(SCROLL_APPLY)}] = (ratio, move) => {
    if (Number.isSafeInteger(move) && move > seen) seen = move;
    const { top, max } = measure();
    const share = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
    const target = max > 0 ? Math.round(share * max) : 0;
    if (Math.abs(target - top) < 1) return false;
    placed = target;
    window.scrollTo({ top: target, behavior: 'instant' });
    return true;
  };
  send({ type: 'installed' });
})();`

/** The expression that moves a page as sync's `move`, evaluated in the script's own world. */
export function applyExpression(ratio: number, move: number): string {
  return `globalThis[${JSON.stringify(SCROLL_APPLY)}](${clampRatio(ratio)}, ${move})`
}

// ---------------------------------------------------------------------------------------
// Leading and following
// ---------------------------------------------------------------------------------------

/** One pane to move, the share of its scrollable height to move it to, and the move's number. */
export interface ScrollMove {
  pane: string
  ratio: number
  move: number
}

/**
 * Who leads (N5). A pane's report leads — every other pane is moved to its ratio — unless
 * it is not news:
 *
 * - its script marked it `synced`: the page stands where sync put it, so the scroll was
 *   sync's own;
 * - it was written before the script was handed the last move sent to it, and that move
 *   has since put the page somewhere else. Two panes scrolled at once each lead the other;
 *   the later lead wins everywhere rather than the two crossing over.
 *
 * Nothing here is timed: a scroll the script did not make leads the moment it is reported.
 * The pane that leads is never moved by its own lead, so the leader is never told to go
 * where it already is.
 *
 * "Last interacted" is not used to pick the leader: telling the developer's scroll from
 * the page's own needs Phase 6's input tracking. A page scrolling itself leads too.
 */
export class ScrollLeads {
  private moves = 0
  private readonly sent = new Map<string, number>()

  /**
   * `pane` reported scrolling. The moves that follow, one per pane in `targets` other than
   * it, or none when the report is not a lead.
   */
  report(
    pane: string,
    message: { top: number; max: number; seen: number; synced: boolean },
    targets: readonly string[]
  ): ScrollMove[] {
    if (message.synced || message.seen < (this.sent.get(pane) ?? 0)) return []
    const ratio = ratioFor(message.top, message.max)
    const move = ++this.moves
    const moves: ScrollMove[] = []
    for (const target of targets) {
      if (target === pane) continue
      this.sent.set(target, move)
      moves.push({ pane: target, ratio, move })
    }
    return moves
  }

  /**
   * The pane's page, guest or move went: its next script starts having seen no move, and a
   * move that never arrived must not hold its reports back.
   */
  forget(pane: string): void {
    this.sent.delete(pane)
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
