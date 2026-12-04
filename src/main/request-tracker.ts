import type { Session } from 'electron'
import { SETTLE_QUIET_MS } from '../shared/settle'

/**
 * Counts the requests each page has in flight, for `settle` ([ADR-0030]). The one owner
 * of `session.webRequest` in the main process: Electron allows one listener per event per
 * session, and a second owner registering would silently replace this one, so nothing
 * else may touch it. `request-tracker.test.ts` holds the rest of `src/main` to that.
 *
 * Keyed by `webContentsId`, because a session is shared by every pane and the app
 * window, and only the id says whose request it was. A service worker's requests carry
 * no id: they are counted by the origin that started them instead, and against every
 * page on that origin, because a worker only ever controls pages of its own origin. A
 * request with neither — the browser's own — is no pane's and is not counted.
 *
 * CDP `Network` stays off ([ADR-0019]): this hears every request without enabling a
 * domain on the attachment.
 *
 * An upgraded websocket is not in flight. Its handshake is counted as activity, never as
 * a request waiting to finish, so a dev server's HMR socket held open for the life of the
 * page never stops it settling.
 */

/** Just the part of a session this needs, so the bookkeeping is testable without Electron. */
export interface RequestSource {
  webRequest: Pick<Session['webRequest'], 'onBeforeRequest' | 'onCompleted' | 'onErrorOccurred'>
}

interface RequestDetails {
  id: number
  webContentsId?: number
  initiatorOrigin?: string
  resourceType: string
}

/** Who a request is counted against: one page by its id, or every page on an origin. */
type Owner = number | string

/** An origin a page's requests can share with a worker, or nothing for an opaque one. */
function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const origin = new URL(url).origin
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
}

export interface PageRequests {
  /** Requests started and not yet finished. */
  inFlight: number
  /** When a request last started or finished, or null if none has. */
  lastActivity: number | null
}

export class RequestTracker {
  private readonly sessions = new WeakMap<RequestSource, SessionRequests>()

  constructor(private readonly now: () => number = () => Math.floor(performance.now())) {}

  /** Starts counting a session's requests. Watching one twice changes nothing. */
  watch(session: RequestSource): SessionRequests {
    const existing = this.sessions.get(session)
    if (existing) return existing
    const requests = new SessionRequests(session, this.now)
    this.sessions.set(session, requests)
    return requests
  }
}

class SessionRequests {
  private readonly inFlight = new Map<Owner, Set<number>>()
  private readonly lastActivity = new Map<Owner, number>()
  private readonly owners = new Map<number, Owner>()

  constructor(
    session: RequestSource,
    private readonly now: () => number
  ) {
    const source = session.webRequest
    // Answered at once and unchanged: this listener only counts, and a request it held
    // up would be a page this made slower.
    source.onBeforeRequest((details, callback) => {
      this.started(details)
      callback({})
    })
    source.onCompleted((details) => this.finished(details))
    source.onErrorOccurred((details) => this.finished(details))
  }

  /**
   * What one page has in flight now, and when it last started or finished a request.
   * Given the page's URL, that includes what a service worker on its origin is fetching.
   */
  requestsOf(webContentsId: number, url?: string): PageRequests {
    const owners: Owner[] = [webContentsId]
    const origin = originOf(url)
    if (origin !== undefined) owners.push(origin)
    let inFlight = 0
    let lastActivity: number | null = null
    for (const owner of owners) {
      inFlight += this.inFlight.get(owner)?.size ?? 0
      const last = this.lastActivity.get(owner)
      if (last !== undefined && (lastActivity === null || last > lastActivity)) lastActivity = last
    }
    return { inFlight, lastActivity }
  }

  /**
   * Drops what is known of a page that has gone. A request its page took with it may
   * never report finishing, and must not be counted against an id Chromium later reuses.
   */
  forget(webContentsId: number): void {
    const page = this.inFlight.get(webContentsId)
    if (page) for (const id of page) this.owners.delete(id)
    this.inFlight.delete(webContentsId)
    this.lastActivity.delete(webContentsId)
  }

  /**
   * A redirect starts the same request again under the same id, so it is activity and
   * still one request. A request without a page is a service worker's, and is its
   * origin's; one with neither is the browser's own and is not counted.
   */
  private started({ id, webContentsId, initiatorOrigin, resourceType }: RequestDetails): void {
    this.expireQuietOrigins()
    const owner = this.owners.get(id) ?? webContentsId ?? originOf(initiatorOrigin)
    if (owner === undefined) return
    this.lastActivity.set(owner, this.now())
    if (resourceType === 'webSocket') return
    let requests = this.inFlight.get(owner)
    if (!requests) {
      requests = new Set()
      this.inFlight.set(owner, requests)
    }
    requests.add(id)
    this.owners.set(id, owner)
  }

  /**
   * Drops an origin once it has nothing in flight and has been quiet for the whole settle
   * window. Pages are dropped by `forget`, but an origin has no such end, and a session
   * that touches many would otherwise keep one entry per origin for its life. Nothing is
   * lost: a page past the quiet window reads as quiet with or without the old timestamp,
   * and `settle` asks nothing older (ADR-0030).
   */
  private expireQuietOrigins(): void {
    const cutoff = this.now() - SETTLE_QUIET_MS
    for (const [owner, last] of this.lastActivity) {
      if (typeof owner === 'string' && last <= cutoff && !this.inFlight.has(owner)) {
        this.lastActivity.delete(owner)
      }
    }
  }

  private finished({ id, webContentsId, initiatorOrigin }: RequestDetails): void {
    const owner = this.owners.get(id) ?? webContentsId ?? originOf(initiatorOrigin)
    if (owner === undefined || !this.lastActivity.has(owner)) return
    this.lastActivity.set(owner, this.now())
    this.owners.delete(id)
    const requests = this.inFlight.get(owner)
    if (!requests) return
    requests.delete(id)
    if (requests.size === 0) this.inFlight.delete(owner)
  }
}
