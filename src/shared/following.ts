import type { LoadState } from './panes'

/**
 * Following ([CONTEXT.md], [ADR-0029]): a pane that takes itself somewhere — a link, a
 * redirect, a script setting `location` — leads, and every other pane follows by loading
 * the URL it landed on. Moves the app makes itself (navigation, reload, back, forward)
 * are not leads, and a follow is never one either, which is what keeps following from
 * looping.
 *
 * A follow carries the cause of the move it copies. In Phase 3 nothing an agent does makes
 * a pane lead, so a lead is always the developer's or the page's own, and its followers
 * are never held to the allowed origins ([ADR-0013]).
 *
 * A lead is a full load — a link, a redirect, a script setting `location`, a new window opened
 * in place — or an in-page route change: `pushState`, `replaceState`, a hash change. Either
 * way the followers load the leader's URL, never replay the route change in place, which the
 * Next.js App Router ignores (#93). When the page steps through its own history instead,
 * each follower takes the same step where it lands on the leader's URL, and loads the URL
 * where it does not, so the panes' forward histories stay alike.
 *
 * Pure, so the decision of who follows is tested apart from Electron.
 */

/**
 * Why a pane did not follow a lead. `held`: its load is waiting on a certificate decision,
 * which loading anything else would cancel. `failed`: its page did not load, and it stays
 * on what it failed at rather than breaking sync for the rest.
 */
export const FOLLOW_REFUSALS = ['held', 'failed'] as const

export type FollowRefusal = (typeof FOLLOW_REFUSALS)[number]

/** One pane other than the leader, as it is when the lead lands. */
export interface FollowCandidate {
  pane: string
  /** The URL its page is on now, or null with no page. */
  url: string | null
  /** A follow already sent to it and not yet arrived, or null. */
  heading: string | null
  load: LoadState
  held: boolean
  /**
   * Where the leader's history step would take this pane through its own history, or null
   * when it has no entry there, or the lead was not a step.
   */
  landing?: string | null
}

/** A pane that stayed where it was, and why. */
export interface StayedPane {
  pane: string
  reason: FollowRefusal
}

/**
 * Who loads the leader's URL, who takes the leader's history step because it lands there,
 * and who stays. A pane already there is in none of them.
 */
export interface FollowPlan {
  follow: string[]
  step: string[]
  stayed: StayedPane[]
}

/** How the leader moved: the history offset it stepped by, if it stepped, and in-page or not. */
export interface LeadMove {
  /** The page changed its URL without loading a document: `pushState`, a hash change. */
  inPage: boolean
  /** The page stepped through its own history by this many entries, or null. */
  offset: number | null
}

/** A lead as the log records it: the pane that moved itself, where, how, and who stayed. */
export interface Lead extends LeadMove {
  leader: string
  url: string
  stayed: StayedPane[]
}

/** Where a pane's history stands: the active entry and how many there are. */
export interface HistoryPosition {
  index: number
  length: number
  forwardUrl: string | null
}

/**
 * The offset a move stepped through history by, from where history stood when it started to
 * where it stands once it committed, or null when it added or replaced an entry instead.
 * A step moves the active entry and leaves the number of entries alone. A new entry from
 * the middle of history drops what was ahead, so it changes the length — except when exactly
 * one entry was ahead. In that case only a commit to that entry's URL can be a step.
 */
export function historyStep(
  before: HistoryPosition,
  after: HistoryPosition,
  url: string
): number | null {
  if (after.length !== before.length || after.index === before.index) return null
  if (
    after.index === before.index + 1 &&
    after.index === after.length - 1 &&
    before.forwardUrl !== url
  ) {
    return null
  }
  return after.index - before.index
}

/**
 * Who follows `leader` to `url`. A pane already at the URL, or already on its way there,
 * does not follow: that is what stops a dev server's full reload — every pane reloading
 * itself over its own socket — from reloading each pane once per pane.
 */
export function planFollow(
  leader: string,
  url: string,
  candidates: readonly FollowCandidate[]
): FollowPlan {
  const follow: string[] = []
  const step: string[] = []
  const stayed: StayedPane[] = []
  for (const candidate of candidates) {
    if (candidate.pane === leader) continue
    if (candidate.held) stayed.push({ pane: candidate.pane, reason: 'held' })
    else if (candidate.load === 'failed') stayed.push({ pane: candidate.pane, reason: 'failed' })
    else if ((candidate.heading ?? candidate.url) === url) continue
    else if (candidate.landing === url) step.push(candidate.pane)
    else follow.push(candidate.pane)
  }
  return { follow, step, stayed }
}

/**
 * What becomes of a follow decided earlier, asked again when it is about to be carried out
 * or when the pane moves by itself while its load is still on its way (#105).
 * `load`: send it now. `keep`: it is already on its way and the pane is still elsewhere.
 * `drop`: the pane got there by itself before it was sent, so it is never sent. `cancel`: the
 * pane got there by itself while it was on its way, so the load is stopped before it commits.
 */
export type FollowFate = 'load' | 'keep' | 'drop' | 'cancel'

/**
 * A follow is decided by where a pane is heading when the lead lands, but carried out
 * against where it is now. A client-side redirect leads twice in quick succession — the full
 * load, then the router's `replaceState` — and a pane still on its way to the first lands on
 * the second by itself, running the same router. Loading it again would throw that away.
 * `at` is the URL the pane's page is on now, or null with no page; `sent` says whether the
 * follow's load has been started.
 */
export function followFate(url: string, at: string | null, sent: boolean): FollowFate {
  if (at === url) return sent ? 'cancel' : 'drop'
  return sent ? 'keep' : 'load'
}

/**
 * Why a page's request for a new window opened nothing. `gesture`: it came without a user
 * gesture (N6). `scheme`: it was for something other than an http: or https: page.
 * `unattached`: the pane has no attachment to say whether there was a gesture.
 */
export const WINDOW_REFUSALS = ['gesture', 'scheme', 'unattached'] as const

export type WindowRefusal = (typeof WINDOW_REFUSALS)[number]

/**
 * What becomes of a page asking for a new window, `target=_blank` or `window.open`. None is
 * ever created (N6): with a user gesture the URL opens in the same pane, which leads, and
 * without one it is refused.
 */
export function openInPlace(
  url: string,
  userGesture: boolean,
  isWeb: (url: string) => boolean
): { open: true } | { open: false; reason: WindowRefusal } {
  if (!userGesture) return { open: false, reason: 'gesture' }
  if (!isWeb(url)) return { open: false, reason: 'scheme' }
  return { open: true }
}
