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
}

/** A pane that stayed where it was, and why. */
export interface StayedPane {
  pane: string
  reason: FollowRefusal
}

/** Who loads the leader's URL, and who stays. A pane already there is in neither. */
export interface FollowPlan {
  follow: string[]
  stayed: StayedPane[]
}

/** A lead as the log records it: the pane that moved itself, where, and who stayed. */
export interface Lead {
  leader: string
  url: string
  stayed: StayedPane[]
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
  const stayed: StayedPane[] = []
  for (const candidate of candidates) {
    if (candidate.pane === leader) continue
    if (candidate.url === url || candidate.heading === url) continue
    if (candidate.held) stayed.push({ pane: candidate.pane, reason: 'held' })
    else if (candidate.load === 'failed') stayed.push({ pane: candidate.pane, reason: 'failed' })
    else follow.push(candidate.pane)
  }
  return { follow, stayed }
}
