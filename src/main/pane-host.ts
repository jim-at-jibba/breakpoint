import type { App, LoadURLOptions, Session, WebContents, WebPreferences } from 'electron'
import {
  CONSOLE_ENABLE_COMMANDS,
  ConsoleCapture,
  CONTEXT_DESTROYED,
  EXCEPTION_REVOKED,
  exceptionIdIn,
  EVALUATE_COMMAND,
  EVALUATION_GROUP,
  evaluateParams,
  EXPAND_COMMAND,
  expandParams,
  handlesIn,
  PAGE_REPLACED,
  RELEASE_GROUP_COMMAND
} from '../shared/console'
import { applyEmulation, currentHostIdentity, emulationFor } from '../shared/emulation'
import {
  followFate,
  historyStep,
  openInPlace,
  planFollow,
  type FollowCandidate,
  type HistoryPosition,
  type Lead,
  type LeadMove
} from '../shared/following'
import { LAYOUT_WORLD } from '../shared/layout-detector'
import { PANE_PREFERENCE, paneIdFromPreferences, type Step } from '../shared/panes'
import {
  applyExpression,
  readScrollMessage,
  SCROLL_BINDING,
  SCROLL_INSTALL_DEADLINE_MS,
  SCROLL_SCRIPT,
  SCROLL_WORLD,
  ScrollLeads,
  type ScrollSyncState
} from '../shared/scroll-sync'
import { isWebUrl } from '../shared/urls'
import type { PageRequests, RequestTracker } from './request-tracker'
import type { ProbeResult } from './services/check-service'
import {
  fetchTextWith,
  type LiveHandles,
  type PaneService,
  type Stepper
} from './services/pane-service'
import type { StateFeed } from './state-feed'

/**
 * `PaneHost` owns a pane's Electron side: letting its `<webview>` attach, forcing the
 * guest's security, binding the guest to its pane, making the attachment, and handing
 * back the `webContents`. It is a seam, not an interface ([ADR-0007]) — there is one
 * host, and the other one Electron offers would yield an ordinary `webContents` too.
 *
 * Pane content has no IPC channel: everything the app learns about a page arrives over
 * the attachment, which the page cannot see or spoof. What the host observes it reports
 * to the pane service by pane id.
 *
 * Console capture is the attachment's other job: `Runtime` and `Log` are enabled on it, and
 * every message it hears goes to the pane service. `Page` is enabled too, for scroll sync
 * alone ([ADR-0019], amended): without it the new-document script silently never runs.
 *
 * Scroll sync (#96) installs a script in an isolated world on every new document. It
 * reports the page's scroll position through a binding only that world can see, and the
 * pane that scrolled leads: every other pane is moved to the same share of its scrollable
 * height, and the report of a scroll the script made for sync leads nothing ([ScrollLeads]).
 * The install report is awaited, not assumed from the commands succeeding: a page that
 * never reports degrades its pane.
 *
 * Following ([ADR-0029]): a pane whose page takes itself somewhere — a link, a redirect, a
 * script setting `location` — leads when it commits, and every other pane loads the URL it
 * landed on. A move is the page's own when a frame started it: the app's own moves —
 * navigation, a step, a follow — are started by no frame, so none of them leads and
 * following cannot loop.
 *
 * An in-page route change — `pushState`, `replaceState`, a hash change — is started by no
 * frame, so it is told apart the other way round: a same-document commit is the page's own
 * unless the app sent the pane there, as a follow or a step. The followers load the URL, and
 * the floor does not move (#93). When the page steps through its own history, each follower
 * takes the same step where it lands on the leader's URL, and loads it where it does not.
 *
 * No page ever gets a new window (N6). One asked for with a user gesture — CDP's
 * `Page.windowOpen` says whether there was one, and Electron's handler does not — opens in
 * the same pane instead, and leads. One asked for without is refused, with an entry.
 *
 * Emulation travels over the attachment too, and is applied on attach, on every
 * main-frame navigation, and when a pane's declared values change — never on a renderer
 * process swap, which overrides were measured surviving untouched ([ADR-0002]). Reapplying
 * on navigation is insurance, not a fix for an observed failure, and it is invisible: no
 * reload, no entry unless something it applies stops or starts working.
 */

/** The app window's preferences for hosting panes. The tag is enabled here and nowhere else. */
export const HOST_WINDOW_PREFERENCES = { webviewTag: true } as const satisfies WebPreferences

/** The protocol version `webContents.debugger` speaks. */
const CDP_VERSION = '1.3'

/** What CDP calls a page calling a binding added with `Runtime.addBinding`. */
const BINDING_CALLED = 'Runtime.bindingCalled'

/** Chromium's code for a load that was superseded rather than failed. */
const ERR_ABORTED = -3

/** What CDP calls a page asking for a new window, with whether a user gesture asked. */
const WINDOW_OPEN = 'Page.windowOpen'

/**
 * A navigation the host sent a pane on and that has not yet committed. `started` once its
 * load has set off, and `chain` the URLs it went through — where it started, then each
 * redirect — so its commit is told from that of an earlier load that got there first.
 */
interface Heading {
  url: string
  cause?: 'window'
  started: boolean
  chain: string[]
}

/** The same URL, however either is spelled. */
function sameUrl(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return false
  }
}

/** A pane's own history, for following a leader that stepped through its history. */
interface HistoryFollower {
  /** The URL `offset` entries from the pane's active one, or null with no entry there. */
  landing(offset: number): string | null
  /** Steps `offset` entries to `url`, as the app's own move, so it leads nothing. */
  step(offset: number, url: string): void
}

/**
 * What following needs from outside the host: where a lead is recorded, and whether a
 * guest's load is waiting on a certificate decision, which a follow would cancel.
 */
export interface Following {
  led(lead: Lead): void
  isHeld(guest: WebContents): boolean
}

interface PendingGuest {
  pane: string
  src: string
}

interface GuestBinding extends PendingGuest {
  guest: WebContents
}

interface GuestAttachment {
  pane: string
  guest: WebContents
  attempt: 1 | 2
}

interface WebviewAttachment {
  event: Electron.Event
  preferences: WebPreferences
  params: Record<string, string>
}

export class PaneHost {
  private readonly hosts = new WeakSet<WebContents>()
  private readonly sessions = new WeakSet<Session>()
  private readonly guests = new Map<string, WebContents>()
  /**
   * Guests whose attachment is ours. `isAttached` cannot say: it is true of a guest some
   * other client attached to, and that attachment is not ours to emulate over.
   */
  private readonly attachments = new WeakSet<WebContents>()
  /** Guests whose Runtime domain reports document replacement over the attachment. */
  private readonly runtimeAttachments = new WeakSet<WebContents>()
  /** The latest emulation pass per guest, so a slow answer cannot report over a newer one. */
  private readonly passes = new WeakMap<WebContents, number>()
  private readonly allowLoads = new WeakMap<WebContents, () => void>()
  /** The latest navigation missed by each pane because it had no live guest at the time. */
  private readonly pendingNavigations = new Map<string, string>()
  private pending: PendingGuest | null = null
  /** Per pane, the host-issued navigation that has not yet committed. */
  private readonly heading = new Map<string, Heading>()
  /**
   * Per pane, a follow decided while a load of ours was still on its way there, waiting for
   * that load to finish so it can be checked against where the pane got to by itself (#105).
   */
  private readonly queued = new Map<string, string>()
  /** Per pane, its current guest's history, for following a leader's history step. */
  private readonly histories = new Map<string, HistoryFollower>()
  /** Guests whose `Page` domain is enabled over our attachment, so `Page.windowOpen` arrives. */
  private readonly pageEnabled = new WeakSet<WebContents>()
  /** Who leads a scroll, and which reports are sync's own or overtaken by a move. */
  private readonly leads = new ScrollLeads()
  /** Guests whose scroll script was installed over our attachment without a refusal. */
  private readonly scrollArmed = new WeakSet<WebContents>()
  /**
   * The isolated world the scroll script reported from, per guest, for the document it is
   * on now. Absent until its install report arrives, and cleared when a new one starts.
   */
  private readonly scrollContexts = new WeakMap<WebContents, number>()
  /** The deadline for each guest's install report, once its page has loaded. */
  private readonly scrollDeadlines = new WeakMap<WebContents, ReturnType<typeof setTimeout>>()
  private scrollSync: ScrollSyncState

  /**
   * `requests` counts what each pane's page has in flight, for `settle` ([ADR-0030]).
   * Every pane session is handed to it as it is secured, and it is the only thing that
   * listens to that session's request events.
   */
  constructor(
    private readonly panes: PaneService,
    feed: StateFeed,
    private readonly requests?: RequestTracker,
    scrollSync: () => ScrollSyncState = () => ({ enabled: true }),
    private readonly following?: Following
  ) {
    this.scrollSync = scrollSync()
    feed.subscribe(({ patch }) => {
      if (patch.type === 'app.scrollSync') {
        this.scrollSync = patch.scrollSync
        return
      }
      if (patch.type === 'project.opened') {
        this.pendingNavigations.clear()
        this.heading.clear()
        this.queued.clear()
        return
      }
      if (patch.type === 'pane.removed') {
        this.pendingNavigations.delete(patch.pane)
        this.heading.delete(patch.pane)
        this.queued.delete(patch.pane)
        return
      }
      if (patch.type === 'pane.changed') {
        const guest = this.guests.get(patch.pane.id)
        if (guest) void this.emulate(patch.pane.id, guest)
        return
      }
      if (patch.type === 'project.url') {
        this.navigate(patch.url)
      }
    })
  }

  /**
   * Installs the guards every web contents gets, whether or not it hosts panes. Call once,
   * before any window exists.
   */
  install(app: App): void {
    app.on('web-contents-created', (_event, contents) => {
      if (contents.getType() === 'webview') {
        const initialized = new Promise<void>((resolve) => this.allowLoads.set(contents, resolve))
        contents.once('destroyed', () => this.allowLoads.get(contents)?.())
        // Before anything else can run in it: `window.open` and `target=_blank` never
        // spawn a window, whatever the page or the element asked for. What happens instead
        // is decided on `Page.windowOpen`, which knows whether a user gesture asked.
        contents.setWindowOpenHandler(({ url }) => {
          this.windowRequested(contents, url)
          return { action: 'deny' }
        })
        this.secureSession(contents.session)
        contents.on('will-navigate', (event) => {
          if (!isWebUrl(event.url)) event.preventDefault()
        })
        contents.on('will-redirect', (event) => {
          if (event.isMainFrame && !isWebUrl(event.url)) event.preventDefault()
        })
        // Electron dispatches webview.src/loadURL through this method, bypassing
        // will-navigate. Reject before navigation starts: stop() inside
        // did-start-navigation crashes Electron 44; deferring it risks a commit.
        const loadURL = contents.loadURL.bind(contents)
        let bootstrap: Promise<void> | undefined
        contents.loadURL = (url: string, options?: LoadURLOptions): Promise<void> => {
          if (!isWebUrl(url)) {
            return Promise.reject(new Error('Pane navigation requires an http: or https: URL'))
          }
          // CDP needs a live renderer to answer. A host-owned blank document starts it
          // before the first target document fixes its touch feature-detection values.
          bootstrap ??= loadURL('about:blank').then(() => {
            contents.once('did-navigate', () => {
              const history = contents.navigationHistory
              if (history.getEntryAtIndex(0)?.url === 'about:blank') history.removeEntryAtIndex(0)
            })
          })
          return bootstrap
            .then(() => initialized)
            .then(() => {
              if (contents.isDestroyed()) throw new Error('Pane was destroyed before navigation')
              return loadURL(url, options)
            })
        }
      }
      contents.on('will-attach-webview', (event, preferences, params) => {
        if (!this.hosts.has(contents)) {
          event.preventDefault()
          return
        }
        this.willAttach({ event, preferences, params })
      })
      contents.on('did-attach-webview', (_attached, guest) => {
        if (this.hosts.has(contents)) this.didAttach(guest)
      })
    })
  }

  private secureSession(session: Session): void {
    if (this.sessions.has(session)) return
    session.setPermissionCheckHandler(() => false)
    session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
    this.requests?.watch(session)
    this.sessions.add(session)
  }

  /** Lets a window's web contents host panes. Only the app window is ever adopted. */
  adopt(host: WebContents): void {
    this.hosts.add(host)
  }

  /** The pane's guest, for whatever needs to act on the page over its attachment. */
  webContentsFor(pane: string): WebContents | undefined {
    return this.guests.get(pane)
  }

  /**
   * What the pane's page has in flight and when it last started or finished a request,
   * or nothing when it has no page. Asked of its current guest only: a guest it has since
   * replaced is a page no longer on screen. Its URL brings in what a service worker on
   * its origin is fetching, which carries no page's id.
   */
  requestsOf(pane: string): PageRequests | undefined {
    const guest = this.guests.get(pane)
    if (!guest || guest.isDestroyed()) return undefined
    return this.requests?.watch(guest.session).requestsOf(guest.id, guest.getURL())
  }

  /**
   * Evaluates `expression` in an isolated world of the pane's current page, over our
   * attachment, and answers with its value. What the layout checks run in (#111): the
   * page cannot see the world, and nothing is added to the page. A pane with no page, a
   * crashed page or no attachment of ours answers why it could not be asked.
   */
  async probe(pane: string, expression: string): Promise<ProbeResult> {
    const guest = this.guests.get(pane)
    if (!guest || guest.isDestroyed()) return { ok: false, reason: 'it has no page' }
    if (guest.isCrashed()) return { ok: false, reason: 'its page crashed' }
    if (!this.attachments.has(guest)) {
      return { ok: false, reason: 'it has no attachment to check over' }
    }
    const tree = (await guest.debugger.sendCommand('Page.getFrameTree')) as {
      frameTree?: { frame?: { id?: unknown } }
    }
    const frameId = tree?.frameTree?.frame?.id
    if (typeof frameId !== 'string') return { ok: false, reason: 'its page has no main frame' }
    const world = (await guest.debugger.sendCommand('Page.createIsolatedWorld', {
      frameId,
      worldName: LAYOUT_WORLD
    })) as { executionContextId?: unknown }
    if (typeof world?.executionContextId !== 'number') {
      return { ok: false, reason: 'no isolated world could be made in its page' }
    }
    const answer = (await guest.debugger.sendCommand(EVALUATE_COMMAND, {
      expression,
      contextId: world.executionContextId,
      returnByValue: true
    })) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    if (answer?.exceptionDetails) {
      const { exception, text } = answer.exceptionDetails
      return {
        ok: false,
        reason: `the check threw: ${exception?.description ?? text ?? 'unknown'}`
      }
    }
    if (!this.isCurrent(pane, guest))
      return { ok: false, reason: 'its page was replaced while it was checked' }
    return { ok: true, value: answer?.result?.value }
  }

  /**
   * Sends every pane of the open project to one URL. Driven from the announcement rather
   * than from the window's `src`, so a pane that has followed a link inside itself comes
   * back: the developer navigating is an act, not a value the window happens to differ on.
   *
   * Emulation is not reapplied here — `did-navigate` does that for every navigation,
   * whatever caused it — and a load that fails is already reported by `did-fail-load`,
   * so the rejection this returns is the same failure told twice.
   */
  private navigate(url: string): void {
    for (const { id: pane } of this.panes.list().panes) {
      const guest = this.guests.get(pane)
      if (!guest || guest.isDestroyed()) {
        this.pendingNavigations.set(pane, url)
        continue
      }
      this.navigateGuest(pane, guest, url)
    }
  }

  private navigateGuest(pane: string, guest: WebContents, url: string, cause?: 'window'): void {
    if (!this.panes.has(pane) || guest.isDestroyed()) return
    this.pendingNavigations.delete(pane)
    // A newer move supersedes a follow still waiting to be sent.
    this.queued.delete(pane)
    const target: Heading = { url, cause, started: false, chain: [] }
    this.heading.set(pane, target)
    void guest.loadURL(url).catch(() => {
      // An aborted load need not commit or report a failure. A newer load owns its own target.
      if (this.heading.get(pane) !== target) return
      this.heading.delete(pane)
      // Nothing else is on its way, so no load will finish to send a follow waiting on it.
      if (this.isCurrent(pane, guest)) this.sendQueued(pane, guest)
    })
  }

  /**
   * Carries out the follow waiting on a load of ours, now that it has finished, unless the
   * pane got to the follow's URL by itself meanwhile ([followFate]). Whether it sent one.
   */
  private sendQueued(pane: string, guest: WebContents): boolean {
    const url = this.queued.get(pane)
    if (url === undefined || guest.isDestroyed()) return false
    this.queued.delete(pane)
    if (this.following?.isHeld(guest)) return false
    const at = guest.getURL()
    if (followFate(url, isWebUrl(at) ? at : null, false) !== 'load') return false
    this.panes.loading(pane)
    this.navigateGuest(pane, guest, url)
    return true
  }

  /**
   * `leader` took itself to `url`. Every other pane loads it, unless it is already there or
   * on its way, or is held or failed ([planFollow]), and the lead is recorded. A leader that
   * stepped through its own history is followed by the same step in each pane where that
   * lands on `url`. A follow carries the cause of the move it copies ([ADR-0029]): in Phase
   * 3 that is always the developer's or the page's own, so it is never held to the allowed
   * origins. A pane still loading where an earlier lead sent it is followed once that load
   * has finished, and only if it did not get to `url` by itself meanwhile (#105).
   */
  private lead(leader: string, url: string, move: LeadMove): void {
    if (!this.panes.has(leader)) return
    this.queued.delete(leader)
    const { offset } = move
    const candidates: FollowCandidate[] = this.panes.list().panes.map(({ id, status }) => {
      const guest = this.guests.get(id)
      const live = guest && !guest.isDestroyed() ? guest : undefined
      const at = live?.getURL()
      return {
        pane: id,
        url: at !== undefined && isWebUrl(at) ? at : null,
        heading:
          this.pendingNavigations.get(id) ??
          this.queued.get(id) ??
          this.heading.get(id)?.url ??
          null,
        load: status?.load ?? 'pending',
        held: live !== undefined && (this.following?.isHeld(live) ?? false),
        landing: offset === null ? null : (this.histories.get(id)?.landing(offset) ?? null)
      }
    })
    const { follow, step, stayed } = planFollow(leader, url, candidates)
    this.following?.led({ leader, url, stayed, ...move })
    for (const pane of step) {
      if (offset === null) break
      this.panes.loading(pane)
      this.histories.get(pane)?.step(offset, url)
    }
    for (const pane of follow) {
      const guest = this.guests.get(pane)
      if (!guest || guest.isDestroyed()) {
        this.pendingNavigations.set(pane, url)
        continue
      }
      // Loading from here, before Electron says it set off, as a navigation is.
      this.panes.loading(pane)
      // Still loading where an earlier lead sent it: that load may commit whatever is sent
      // now, and a client-side redirect then takes the pane on to `url` by itself. So the
      // follow waits for it to finish and is decided against where the pane got to (#105).
      if (this.heading.get(pane)?.started === true || this.queued.has(pane)) {
        this.queued.set(pane, url)
        continue
      }
      this.navigateGuest(pane, guest, url)
    }
  }

  /**
   * A page asked for a new window, and Electron's handler has denied it. With our `Page`
   * domain enabled, `Page.windowOpen` says what happens instead ([windowOpened]). Without it
   * nothing can tell whether a gesture asked, so it is refused, and the pane says so.
   */
  private windowRequested(guest: WebContents, url: string): void {
    if (this.attachments.has(guest) && this.pageEnabled.has(guest)) return
    for (const [pane, bound] of this.guests) {
      if (bound === guest) this.panes.windowDenied(pane, url, 'unattached')
    }
  }

  /**
   * `Page.windowOpen`: the page asked for a new window, which the handler has denied. With
   * a user gesture its URL opens in the same pane instead and leads; without one the pane
   * stays where it is, and the entry says why (N6).
   */
  private windowOpened(pane: string, guest: WebContents, params: unknown): void {
    const { url, userGesture } = (params ?? {}) as { url?: unknown; userGesture?: unknown }
    if (typeof url !== 'string') return
    const decision = openInPlace(url, userGesture === true, isWebUrl)
    if (!decision.open) {
      this.panes.windowDenied(pane, url, decision.reason)
      return
    }
    this.panes.loading(pane)
    this.navigateGuest(pane, guest, url, 'window')
  }

  /**
   * Overwritten, never validated: what the renderer asked for is irrelevant, because
   * any answer other than these is wrong. A guest for no pane of the open project is
   * refused outright.
   */
  private willAttach({ event, preferences, params }: WebviewAttachment): void {
    // A guest refused after this point never reaches `did-attach-webview`, so a slot
    // left over from it must not be read as the next guest's pane.
    this.pending = null
    const pane = paneIdFromPreferences(preferences as Record<string, unknown>)
    const writable = preferences as Record<string, unknown>
    delete writable[PANE_PREFERENCE]
    delete preferences.preload
    preferences.sandbox = true
    preferences.contextIsolation = true
    preferences.nodeIntegration = false
    preferences.nodeIntegrationInSubFrames = false
    preferences.nodeIntegrationInWorker = false
    preferences.webviewTag = false
    preferences.webSecurity = true
    preferences.allowRunningInsecureContent = false

    if (pane === null || !this.panes.has(pane) || !isWebUrl(params.src)) {
      event.preventDefault()
      return
    }
    // `did-attach-webview` for this guest fires in this same task, before any other
    // guest's `will-attach-webview` can, so one slot is enough to carry the pane across.
    this.pending = { pane, src: params.src }
  }

  private didAttach(guest: WebContents): void {
    const pending = this.pending
    this.pending = null
    if (!pending) {
      // Cannot happen while the two events stay paired; if they ever stop being, an
      // unbound guest is closed rather than left running outside every rule here.
      guest.close()
      return
    }
    this.bind({ ...pending, guest })
  }

  private bind({ pane, guest, src }: GuestBinding): void {
    this.leads.forget(pane)
    this.heading.delete(pane)
    this.queued.delete(pane)
    this.guests.set(pane, guest)
    const current = (): boolean => this.isCurrent(pane, guest)

    // Listeners before the attachment, so a refused attachment cannot cost the pane
    // its lifecycle (#4).
    // A failed load is followed by `did-finish-load` for Chromium's own error page, which
    // is not the pane's page loading. Each load starts clean.
    let failed = false
    let pendingHistoryIndex: number | null = null
    /** Whether the main-frame load under way was started by a frame: the page's own move. */
    let leading = false
    /** The URL the main frame last committed, so a commit that changed nothing leads nothing. */
    let committed: string | null = null
    const position = (): HistoryPosition | null => {
      if (guest.isDestroyed()) return null
      const history = guest.navigationHistory
      const index = history.getActiveIndex()
      const length = history.length()
      const forwardUrl =
        index + 1 < length ? (history.getEntryAtIndex(index + 1)?.url ?? null) : null
      return { index, length, forwardUrl }
    }
    /**
     * Where history stood after the last commit, to tell a step by the next. Not read when a
     * move starts: a traversal's pending entry is already the active one by then.
     */
    let committedAt: HistoryPosition | null = null
    /** A commit landed: how far it stepped from the last, and where history stands now. */
    const stepped = (url: string): number | null => {
      const now = position()
      const offset = committedAt && now ? historyStep(committedAt, now, url) : null
      committedAt = now
      // Read again once every listener has run: the bootstrap entry is dropped in one.
      queueMicrotask(() => (committedAt = position()))
      return offset
    }
    guest.on(
      'did-start-navigation',
      (event: Electron.WebContentsDidStartNavigationEventParams): void => {
        if (!event.isMainFrame || !current()) return
        // The main document only. `did-start-loading` fires for every frame in the tree,
        // and `did-finish-load` only for the main one, so a frame loading after the page
        // left the pane loading for good (#63). A pane following a link inside itself is
        // loading, though: what it finished before is not what it is on now, and this is
        // what stops `--wait` resolving on a page the pane has already left.
        if (event.isSameDocument) return
        pendingHistoryIndex = null
        failed = false
        // A link, a form, a script setting `location`, the page's own reload or history
        // step, a new window it opened in place. Navigation, a step and a follow are the
        // app's, and no frame starts those.
        const target = this.heading.get(pane)
        leading =
          event.initiator != null || (target?.cause === 'window' && target.url === event.url)
        // Our own load setting off, so its commit can be told from an earlier one's.
        if (
          target &&
          !target.started &&
          event.initiator == null &&
          sameUrl(target.url, event.url)
        ) {
          target.started = true
          target.chain = [event.url]
        }
        this.panes.loading(pane)
      }
    )
    guest.on(
      'did-redirect-navigation',
      (event: Electron.WebContentsDidRedirectNavigationEventParams): void => {
        if (!event.isMainFrame || event.isSameDocument || !current()) return
        // Redirects come before a load can commit, and a load of ours that set off has
        // cancelled any earlier one that had not got that far: so this one is ours.
        const target = this.heading.get(pane)
        if (target?.started) target.chain.push(event.url)
      }
    )
    guest.on('did-finish-load', () => {
      if (!failed && current() && isWebUrl(guest.getURL())) {
        // A follow waiting on this load goes now, unless the page got there by itself. One
        // that goes leaves the pane loading, so this page is not reported as where it is.
        if (!this.heading.get(pane)?.started && this.sendQueued(pane, guest)) return
        this.panes.loaded(pane, guest.getURL())
        this.expectScrollInstall(pane, guest)
      }
    })
    guest.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === ERR_ABORTED || !isWebUrl(url)) return
      failed = true
      leading = false
      if (current()) {
        this.heading.delete(pane)
        // Without Runtime there is no executionContextsCleared event, so the committed
        // error page has to be observed here before its one failure is counted.
        if (!this.runtimeAttachments.has(guest)) this.panes.pageReplaced(pane)
        this.panes.loadFailed({ pane, url, code, message: description })
        this.queued.delete(pane)
      }
    })
    guest.on('did-navigate', (_event: Electron.Event, url: string) => {
      const led = leading
      leading = false
      committed = url
      const offset = stepped(url)
      if (!current()) return
      // A load of ours that set off after this one did is still on its way: an earlier load
      // that had got as far as committing is not cancelled by a newer one.
      const target = this.heading.get(pane)
      if (!target?.started || target.chain.some((hop) => sameUrl(hop, url))) {
        this.heading.delete(pane)
      }
      if (isWebUrl(guest.getURL())) {
        // Runtime is the ordered source while it is available. A committed main-frame
        // navigation is the fallback after Runtime was refused or the attachment ended.
        if (!failed && !this.runtimeAttachments.has(guest)) this.panes.pageReplaced(pane)
        void this.emulate(pane, guest)
      }
      // Where it landed, after any redirect: the others go straight there.
      if (led && !failed && isWebUrl(url)) this.lead(pane, url, { inPage: false, offset })
    })
    // Read now: a destroyed guest's id can no longer be asked for.
    const guestId = guest.id
    const sessionRequests = this.requests?.watch(guest.session)
    // The pane's own history, as back and forward see it. The host's bootstrap
    // `about:blank` is never an entry to step to, whether or not it has been dropped yet.
    const entryUrl = (offset: number): string | null => {
      if (guest.isDestroyed()) return null
      const history = guest.navigationHistory
      const index = history.getActiveIndex() + offset
      if (index < 0 || index >= history.length()) return null
      const url = history.getEntryAtIndex(index)?.url
      return url !== undefined && isWebUrl(url) ? url : null
    }
    const reportHistory = (): void => {
      if (current() && !guest.isDestroyed()) {
        this.panes.history(pane, { back: entryUrl(-1) !== null, forward: entryUrl(1) !== null })
      }
    }
    // A traversal within the document or within a child frame has no main-frame
    // finish-load. Only acknowledge it when the requested history entry is active.
    const finishHistoryStep = (): void => {
      if (pendingHistoryIndex === null || !current() || guest.isDestroyed()) return
      if (guest.navigationHistory.getActiveIndex() !== pendingHistoryIndex) return
      pendingHistoryIndex = null
      const url = guest.getURL()
      if (isWebUrl(url)) this.panes.loaded(pane, url)
    }
    guest.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      reportHistory()
      if (!isMainFrame) {
        committedAt = position()
        finishHistoryStep()
        return
      }
      const from = committed
      committed = url
      const offset = stepped(url)
      if (!current()) return
      // A follow waiting on this document's load, reached by the page's own router first
      // (#105): it is never sent, and the pane arriving is not a lead of its own. Not while
      // a load of ours is still on its way, which would take the pane off again.
      const waiting = this.queued.get(pane)
      if (
        waiting !== undefined &&
        !this.heading.get(pane)?.started &&
        followFate(waiting, url, false) === 'drop'
      ) {
        this.queued.delete(pane)
        return
      }
      const target = this.heading.get(pane)
      if (target?.url === url) {
        this.heading.delete(pane)
        pendingHistoryIndex = null
        const leads = target.cause === 'window' && url !== from
        // A load of ours to this URL is still on its way, and the page got here by itself
        // (#105): stop it before it commits and loads the pane a second time.
        if (target.started) {
          guest.stop()
          if (!leads && this.sendQueued(pane, guest)) return
        }
        this.panes.loaded(pane, url)
        if (leads) {
          this.lead(pane, url, { inPage: true, offset })
        }
        return
      }
      // The app's own step onto an entry of this document.
      if (pendingHistoryIndex !== null && position()?.index === pendingHistoryIndex) {
        finishHistoryStep()
        return
      }
      // The page's own: `pushState`, `replaceState`, a hash change, or a step through its
      // own history. One that left the URL as it was — a router writing its state over the
      // entry it is on, say — took the page nowhere, and leads nowhere.
      if (url !== from && isWebUrl(url)) this.lead(pane, url, { inPage: true, offset })
    })
    guest.on('did-frame-navigate', (_event, _url, _code, _status, isMainFrame) => {
      // A frame's navigation adds to the pane's history without a main-frame commit.
      if (!isMainFrame) committedAt = position()
      reportHistory()
    })
    guest.on('did-frame-finish-load', (_event, isMainFrame) => {
      if (!isMainFrame) finishHistoryStep()
    })
    const stepper: Stepper = {
      target: (step: Step) => {
        if (step === 'back') return entryUrl(-1)
        if (step === 'forward') return entryUrl(1)
        if (guest.isDestroyed()) return null
        const url = guest.getURL()
        return isWebUrl(url) ? url : null
      },
      take: (step: Step) => {
        if (!current() || guest.isDestroyed()) return
        this.heading.delete(pane)
        this.queued.delete(pane)
        // By index rather than `goBack`, which skips entries a page pushed without a
        // user gesture: a step is to the entry either side, the one `target` named.
        if (step === 'back' || step === 'forward') {
          const history = guest.navigationHistory
          pendingHistoryIndex = history.getActiveIndex() + (step === 'back' ? -1 : 1)
          history.goToIndex(pendingHistoryIndex)
        } else {
          pendingHistoryIndex = null
          if (step === 'reload') guest.reload()
          else guest.reloadIgnoringCache()
        }
      }
    }

    this.histories.set(pane, {
      landing: (offset) => entryUrl(offset),
      // A step to the entry `landing` named, taken as the app takes one: by index, and
      // with the pane on its way there, so a lead meanwhile does not send it twice.
      step: (offset, url) => {
        if (!current() || guest.isDestroyed()) return
        this.queued.delete(pane)
        this.heading.set(pane, { url, started: false, chain: [] })
        const history = guest.navigationHistory
        pendingHistoryIndex = history.getActiveIndex() + offset
        history.goToIndex(pendingHistoryIndex)
      }
    })

    guest.once('destroyed', () => {
      this.forgetScroll(pane, guest)
      sessionRequests?.forget(guestId)
      const wasCurrent = current()
      if (wasCurrent) {
        this.guests.delete(pane)
        this.heading.delete(pane)
        this.queued.delete(pane)
        this.histories.delete(pane)
      }
      this.panes.guestDestroyed({ pane, current: wasCurrent })
    })

    // Detached: a guest has no window of its own to dock into. DevTools is a second CDP
    // client beside our attachment, never in place of it ([ADR-0003]).
    this.panes.guestCreated(
      pane,
      src,
      () => {
        if (current() && !guest.isDestroyed()) guest.openDevTools({ mode: 'detach' })
      },
      stepper
    )
    void this.attach({ pane, guest, attempt: 1 }).then(() => {
      this.allowLoads.get(guest)?.()
      const url = this.pendingNavigations.get(pane)
      if (url !== undefined && current() && !guest.isDestroyed()) {
        this.navigateGuest(pane, guest, url)
      }
    })
  }

  /** Whether `guest` is still the pane's, rather than one it has since replaced. */
  private isCurrent(pane: string, guest: WebContents): boolean {
    return this.guests.get(pane) === guest
  }

  /**
   * Attachment failure never fails the pane: it renders, degraded, with the reason
   * recorded. One retry once the page has loaded, then stop — no backoff loop.
   */
  private async attach({ pane, guest, attempt }: GuestAttachment): Promise<void> {
    try {
      guest.debugger.attach(CDP_VERSION)
    } catch (error) {
      this.runtimeAttachments.delete(guest)
      const retrying = attempt === 1
      const message = error instanceof Error ? error.message : String(error)
      this.panes.attachFailed({ pane, attempt, retrying, message })
      if (retrying) {
        const retry = (): void => {
          if (!guest.isDestroyed() && this.isCurrent(pane, guest) && isWebUrl(guest.getURL())) {
            guest.removeListener('did-stop-loading', retry)
            void this.attach({ pane, guest, attempt: 2 })
          }
        }
        guest.on('did-stop-loading', retry)
      }
      return
    }
    this.attachments.add(guest)
    // Listening before any override is sent, so a refused one cannot cost the pane its
    // console (#4, ADR-0019): a degraded pane that renders is visible, and one that
    // silently reports nothing is not.
    const capture = new ConsoleCapture()
    // A bundle and its map are fetched as the pane would fetch them: its cookies, its cache.
    const fetchText = fetchTextWith((url, init) => guest.session.fetch(url, init))
    // An object is asked about over the attachment that heard it, and nowhere else.
    const properties = async (objectId: string): Promise<unknown> =>
      guest.debugger.sendCommand(EXPAND_COMMAND, expandParams(objectId))
    const onMessage = (_event: Electron.Event, method: string, params: unknown): void => {
      // Heard in the same stream as the console, so no error of either page can be
      // counted against the other. Not a browser-side navigation event: those arrive
      // on their own channel, and fire for navigations that never replace the page.
      if (method === PAGE_REPLACED && this.isCurrent(pane, guest)) {
        // A new document needs its own install report, and what sync expected of the old
        // one will not arrive. Heard on the same stream as the report, so never after it.
        this.forgetScroll(pane, guest)
        this.panes.pageReplaced(pane)
      }
      if (method === CONTEXT_DESTROYED && this.isCurrent(pane, guest)) {
        const { executionContextId } = params as { executionContextId?: unknown }
        if (typeof executionContextId === 'number') {
          this.panes.contextDestroyed(pane, executionContextId)
        }
      }
      if (method === EXCEPTION_REVOKED && this.isCurrent(pane, guest)) {
        const exceptionId = exceptionIdIn(method, params)
        if (exceptionId !== null) this.panes.exceptionRevoked(pane, exceptionId)
      }
      if (method === BINDING_CALLED && this.isCurrent(pane, guest)) {
        this.heardScroll(pane, guest, params)
        return
      }
      if (method === WINDOW_OPEN) {
        if (this.isCurrent(pane, guest) && !guest.isDestroyed()) {
          this.windowOpened(pane, guest, params)
        }
        return
      }
      const body = capture.hear(method, params)
      if (body && this.isCurrent(pane, guest)) {
        const heard = handlesIn(method, params)
        const objects: LiveHandles | null = heard && { ...heard, properties }
        const exceptionId = exceptionIdIn(method, params)
        void this.panes.console(pane, body, guest.getURL(), fetchText, objects, exceptionId)
      }
    }
    guest.debugger.on('message', onMessage)
    guest.debugger.once('detach', (_event, reason) => {
      this.attachments.delete(guest)
      this.pageEnabled.delete(guest)
      this.scrollArmed.delete(guest)
      this.forgetScroll(pane, guest)
      this.runtimeAttachments.delete(guest)
      guest.debugger.removeListener('message', onMessage)
      if (this.isCurrent(pane, guest) && !guest.isDestroyed()) {
        this.panes.detached(pane, reason)
      }
    })
    // The REPL evaluates over this attachment too, and only while it stands: once it has
    // ended, the pane service has already let go of this.
    const evaluate = async (expression: string): Promise<unknown> => {
      try {
        return await guest.debugger.sendCommand(EVALUATE_COMMAND, evaluateParams(expression))
      } finally {
        // The answer carries its preview; nothing asks about the object behind it again.
        if (!guest.isDestroyed() && this.attachments.has(guest)) {
          void guest.debugger
            .sendCommand(RELEASE_GROUP_COMMAND, { objectGroup: EVALUATION_GROUP })
            .catch(() => undefined)
        }
      }
    }
    this.panes.attached(pane, attempt, evaluate)
    // On either attempt: `Runtime.enable` replays what the page logged before it, and on
    // the retry that is everything since the page's own scripts started.
    for (const method of CONSOLE_ENABLE_COMMANDS) {
      void guest.debugger.sendCommand(method).then(
        () => {
          if (method === 'Runtime.enable' && this.attachments.has(guest)) {
            this.runtimeAttachments.add(guest)
          }
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          if (this.isCurrent(pane, guest) && this.attachments.has(guest)) {
            this.panes.consoleFailed(pane, `${method}: ${message}`)
          }
        }
      )
    }
    // Awaited before the attachment counts as made, so the pane's first page is loaded with
    // the script already registered.
    await Promise.all([this.installScroll(pane, guest, attempt), this.emulate(pane, guest)])
  }

  /**
   * Enables `Page` and registers the scroll script and its binding, in an isolated world
   * the page cannot see into. Every command succeeding proves nothing — without
   * `Page.enable` they all succeed and the script never runs — so success only arms the
   * deadline for the script's own install report.
   */
  private async installScroll(pane: string, guest: WebContents, attempt: 1 | 2): Promise<void> {
    const commands: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['Page.enable', {}],
      ['Runtime.addBinding', { name: SCROLL_BINDING, executionContextName: SCROLL_WORLD }],
      [
        'Page.addScriptToEvaluateOnNewDocument',
        // `runImmediately` covers the retry, which attaches to a page that already loaded.
        { source: SCROLL_SCRIPT, worldName: SCROLL_WORLD, runImmediately: true }
      ]
    ]
    const results = await Promise.allSettled(
      commands.map(([method, params]) => guest.debugger.sendCommand(method, params))
    )
    if (!this.isCurrent(pane, guest) || !this.attachments.has(guest)) return
    if (results[0].status === 'fulfilled') this.pageEnabled.add(guest)
    const refused = results.findIndex((result) => result.status === 'rejected')
    if (refused >= 0) {
      const { reason } = results[refused] as PromiseRejectedResult
      const message = reason instanceof Error ? reason.message : String(reason)
      this.panes.scrollFailed(pane, `${commands[refused][0]}: ${message}`)
      return
    }
    this.scrollArmed.add(guest)
    // The retry comes after the page loaded, so no load is left to start the deadline.
    if (attempt === 2) this.expectScrollInstall(pane, guest)
  }

  /**
   * The page in `guest` has loaded, so its scroll script has run if it is going to. Its
   * report gets a margin to arrive on its own channel, then the pane is degraded.
   */
  private expectScrollInstall(pane: string, guest: WebContents): void {
    if (!this.scrollArmed.has(guest) || this.scrollContexts.has(guest)) return
    clearTimeout(this.scrollDeadlines.get(guest))
    const deadline = setTimeout(() => {
      this.scrollDeadlines.delete(guest)
      if (
        this.isCurrent(pane, guest) &&
        !guest.isDestroyed() &&
        this.scrollArmed.has(guest) &&
        !this.scrollContexts.has(guest)
      ) {
        this.panes.scrollFailed(pane, 'its scroll script did not report installing on this page')
      }
    }, SCROLL_INSTALL_DEADLINE_MS)
    this.scrollDeadlines.set(guest, deadline)
  }

  private forgetScroll(pane: string, guest: WebContents): void {
    clearTimeout(this.scrollDeadlines.get(guest))
    this.scrollDeadlines.delete(guest)
    this.scrollContexts.delete(guest)
    if (this.isCurrent(pane, guest)) this.leads.forget(pane)
  }

  /** A call of the scroll binding, from the isolated world of the pane's current page. */
  private heardScroll(pane: string, guest: WebContents, params: unknown): void {
    const { name, payload, executionContextId } = (params ?? {}) as Record<string, unknown>
    if (name !== SCROLL_BINDING || typeof executionContextId !== 'number') return
    const message = readScrollMessage(payload)
    if (!message) return
    if (message.type === 'installed') {
      clearTimeout(this.scrollDeadlines.get(guest))
      this.scrollDeadlines.delete(guest)
      this.scrollContexts.set(guest, executionContextId)
      this.panes.scrollInstalled(pane)
      return
    }
    // A report from a document the pane has left is not where the pane is now.
    if (this.scrollContexts.get(guest) !== executionContextId) return
    if (!this.scrollSync.enabled || !this.panes.has(pane)) return
    const targets = this.panes
      .list()
      .panes.map(({ id }) => id)
      .filter((id) => {
        const target = this.guests.get(id)
        return target !== undefined && this.scrollContexts.has(target)
      })
    for (const move of this.leads.report(pane, message, targets)) {
      const target = this.guests.get(move.pane)
      const contextId = target && this.scrollContexts.get(target)
      if (!target || contextId === undefined || target.isDestroyed()) continue
      const failed = (message: string): void => {
        if (!this.isCurrent(move.pane, target) || this.scrollContexts.get(target) !== contextId) {
          return
        }
        this.forgetScroll(move.pane, target)
        this.panes.scrollFailed(move.pane, `Runtime.evaluate: ${message}`)
      }
      void target.debugger
        .sendCommand(EVALUATE_COMMAND, {
          expression: applyExpression(move.ratio, move.move),
          contextId,
          returnByValue: true
        })
        .then(
          (answer: { result?: { value?: unknown }; exceptionDetails?: { text: string } }) => {
            if (typeof answer?.result?.value !== 'boolean') {
              failed(answer?.exceptionDetails?.text ?? 'scroll script did not return a boolean')
            }
          },
          (error: unknown) => failed(error instanceof Error ? error.message : String(error))
        )
    }
  }

  /**
   * Sends every override for what the pane declares now, each on its own, and reports what
   * took. A pane with no attachment is left alone: its status already says why.
   */
  private async emulate(pane: string, guest: WebContents): Promise<void> {
    const declared = this.panes.paneFor(pane)
    if (!declared || guest.isDestroyed() || !this.attachments.has(guest)) return
    const pass = (this.passes.get(guest) ?? 0) + 1
    this.passes.set(guest, pass)

    const results = await applyEmulation(
      emulationFor(declared, process.versions.chrome, currentHostIdentity()),
      ({ method, params }) => guest.debugger.sendCommand(method, params)
    )
    if (
      this.passes.get(guest) === pass &&
      this.isCurrent(pane, guest) &&
      this.attachments.has(guest)
    ) {
      this.panes.emulated(pane, results)
    }
  }
}
