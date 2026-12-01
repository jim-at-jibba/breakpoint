import type { Session } from 'electron'

/**
 * Counts the requests each page has in flight, for `settle` ([ADR-0030]). The one owner
 * of `session.webRequest` in the main process: Electron allows one listener per event per
 * session, and a second owner registering would silently replace this one, so nothing
 * else may touch it. `request-tracker.test.ts` holds the rest of `src/main` to that.
 *
 * Keyed by `webContentsId`, because a session is shared by every pane and the app
 * window, and only the id says whose request it was. A request without one — the
 * browser's own, or one no page can be found for — is no pane's and is not counted.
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
  resourceType: string
}

export interface PageRequests {
  /** Requests started and not yet finished. */
  inFlight: number
  /** When a request last started or finished, or null if none has. */
  lastActivity: number | null
}

export class RequestTracker {
  private readonly sessions = new WeakSet<RequestSource>()
  private readonly inFlight = new Map<number, { ids: Set<number>; owners: Map<number, number> }>()
  private readonly lastActivity = new Map<number, number>()

  constructor(private readonly now: () => number = () => Math.floor(performance.now())) {}

  /** Starts counting a session's requests. Watching one twice changes nothing. */
  watch(session: RequestSource): void {
    if (this.sessions.has(session)) return
    this.sessions.add(session)
    const source = session.webRequest
    const owners = new Map<number, number>()
    // Answered at once and unchanged: this listener only counts, and a request it held
    // up would be a page this made slower.
    source.onBeforeRequest((details, callback) => {
      this.started(details, owners)
      callback({})
    })
    source.onCompleted((details) => this.finished(details, owners))
    source.onErrorOccurred((details) => this.finished(details, owners))
  }

  /** What one page has in flight now, and when it last started or finished a request. */
  requestsOf(webContentsId: number): PageRequests {
    return {
      inFlight: this.inFlight.get(webContentsId)?.ids.size ?? 0,
      lastActivity: this.lastActivity.get(webContentsId) ?? null
    }
  }

  /**
   * Drops what is known of a page that has gone. A request its page took with it may
   * never report finishing, and must not be counted against an id Chromium later reuses.
   */
  forget(webContentsId: number): void {
    const page = this.inFlight.get(webContentsId)
    if (page) for (const id of page.ids) page.owners.delete(id)
    this.inFlight.delete(webContentsId)
    this.lastActivity.delete(webContentsId)
  }

  /**
   * A redirect starts the same request again under the same id, so it is activity and
   * still one request.
   */
  private started(
    { id, webContentsId, resourceType }: RequestDetails,
    owners: Map<number, number>
  ): void {
    if (webContentsId === undefined) return
    this.lastActivity.set(webContentsId, this.now())
    if (resourceType === 'webSocket') return
    let requests = this.inFlight.get(webContentsId)
    if (!requests) {
      requests = { ids: new Set(), owners }
      this.inFlight.set(webContentsId, requests)
    }
    requests.ids.add(id)
    owners.set(id, webContentsId)
  }

  private finished({ id, webContentsId }: RequestDetails, owners: Map<number, number>): void {
    const pane = owners.get(id) ?? webContentsId
    if (pane === undefined || !this.lastActivity.has(pane)) return
    this.lastActivity.set(pane, this.now())
    owners.delete(id)
    const requests = this.inFlight.get(pane)
    if (!requests) return
    requests.ids.delete(id)
    if (requests.ids.size === 0) this.inFlight.delete(pane)
  }
}
