/**
 * The route table's names and their shapes.
 *
 * Every surface — the UI over typed IPC, the CLI over the local socket, MCP later —
 * reaches a main-process service through one of these names ([ADR-0005]). If a surface
 * can cause a service call, that call is a route; there is no UI-only route.
 *
 * Both TypeScript projects include this file, so a name added here is a name the
 * renderer, the main process and the CLI all see at once.
 */

import type { CertificateKey, CertificateState } from './certificates'
import type { AssertCleanResult } from './assert-clean'
import type { Evaluation, Expansion } from './console'
import type { ConsoleDisplay } from './console-floor'
import type { EmulationChanges } from './emulation'
import type { LogRead, ReadParams } from './event-log'
import type { Box, CheckResult } from './layout-check'
import type { PanelSetting, PanelState } from './panel'
import type { ScrollSyncState } from './scroll-sync'
import type { ShotRequest, ShotResult, ShotRevealed } from './shot'
import type { PaneStatus, Size, Step } from './panes'
import type { Preset } from './presets'
import type { Layout, Pane, Zoom } from './project'
import type { ProjectListing } from './project-listing'
import type { StateSnapshot, SwitcherState } from './state'
import type { ThemePreference, ThemeState } from './theme'

/** A route is a dotted `noun.verb`. The noun is the service, the verb is the method. */
export const ROUTE_NAME_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-zA-Z0-9]*$/

export const ROUTE_NAMES = [
  'app.clearConsole',
  'app.focus',
  'app.quit',
  'app.setPanel',
  'app.setPreserveLog',
  'app.setScrollSync',
  'app.setSwitcher',
  'app.setTheme',
  'certificates.decide',
  'certificates.forget',
  'certificates.list',
  'layout.check',
  'layout.locate',
  'log.read',
  'panes.add',
  'panes.evaluate',
  'panes.expand',
  'panes.list',
  'panes.openDevTools',
  'panes.remove',
  'panes.reportGeometry',
  'panes.resize',
  'panes.rotate',
  'panes.setEmulation',
  'presets.list',
  'project.assertClean',
  'project.back',
  'project.forward',
  'project.list',
  'project.navigate',
  'project.open',
  'project.reload',
  'project.setAllowedOrigins',
  'project.setLayout',
  'project.setZoom',
  'project.settle',
  'project.state',
  'shot.reveal',
  'shot.take',
  'sources.open'
] as const

export type RouteName = (typeof ROUTE_NAMES)[number]

/**
 * Which surface a call arrived from ([CONTEXT.md]). Every route is reachable from every
 * one of them; the only thing this decides is whether a call is the developer acting or
 * automation acting on their behalf, which is what the origin allow-list binds
 * ([ADR-0013]).
 */
export type Surface = 'window' | 'cli'

/**
 * Params and payload per route. Both must be JSON-serialisable: no Electron object
 * crosses this boundary, because the socket could not carry one.
 */
export interface RouteSignatures {
  /**
   * Clears the window's Console by setting its display floor to the log's last position
   * ([ADR-0022]): the window shows nothing at or below it. The log is untouched, so
   * `breakpoint logs --since 0` returns exactly what it did before, no pane's error count
   * moves, and an agent part-way through reading the log is never disturbed. No read
   * consults the floor; the CLI's equivalent is the `--since` it passes.
   *
   * Held for the life of the app and carried in the snapshot, so a reloaded window
   * restores it, as `app.setSwitcher` is. The payload is the floor as it now stands.
   */
  'app.clearConsole': { params: undefined; payload: ConsoleDisplay }
  /**
   * Brings the app's window forward and gives it focus. What `breakpoint .` does after
   * handing a repo to a running app, and what `--background` is the way to skip. Creates
   * a window first when the app is alive without one on macOS.
   */
  'app.focus': { params: undefined; payload: { focused: true } }
  'app.quit': { params: undefined; payload: { quitting: true } }
  /**
   * Arranges the panel: docks it below or beside the canvas, sizes it on the side it is
   * docked to, shows or hides it — any of them, at least one. An app setting rather than
   * a project's, kept on this machine, so it survives a restart and does not move when a
   * different project is opened. The payload is the arrangement as it now stands.
   */
  'app.setPanel': { params: PanelSetting; payload: PanelState }
  /**
   * Whether the Console keeps its entries when the project navigates. On, the default,
   * keeps them, which costs nothing because keeping is what the log does. Off moves the
   * display floor to each navigation and changes nothing else ([ADR-0022]). An app
   * setting, kept on this machine like the theme.
   */
  'app.setPreserveLog': { params: { preserveLog: boolean }; payload: ConsoleDisplay }
  /**
   * Turns scroll sync on or off ([#96]). On, the default, scrolling one pane scrolls every
   * other to the same share of its scrollable height; off, the others stay put. An app
   * setting, kept on this machine like the theme, and never a project's.
   */
  'app.setScrollSync': { params: ScrollSyncState; payload: ScrollSyncState }
  /**
   * Shows or hides the project switcher. A route rather than a message to the window,
   * because the menu accelerator, the toolbar button and Escape all cause it, and the
   * accelerator fires in the main process where no `useState` can hear it ([ADR-0016]).
   *
   * Opening a switcher that is already open changes nothing: the list was read when it
   * opened, and re-reading it under whatever the developer has typed is not what asking
   * for the switcher again means.
   */
  'app.setSwitcher': { params: SwitcherState; payload: SwitcherState }
  /**
   * Sets the app theme: `system` follows the OS, `light` and `dark` override it. An
   * app-level setting rather than a project's, kept on this machine, so it survives a
   * restart and does not change when a different project is opened.
   *
   * Never touches a pane's colour scheme, which is emulation applied to a page we do not
   * own ([CONTEXT.md]). The payload is the preference and what it resolves to now.
   */
  'app.setTheme': { params: { preference: ThemePreference }; payload: ThemeState }
  /**
   * Answers one certificate that is waiting on the developer, naming it by the host and
   * fingerprint it is keyed on ([ADR-0012]). Trusting it releases every pane held by it
   * and keeps the decision; refusing it releases them with the load failed and keeps
   * nothing, so the next attempt asks again. Either way the request is gone, and a host
   * and fingerprint nothing is waiting on is `CERTIFICATE_NOT_FOUND`.
   */
  'certificates.decide': { params: CertificateDecision; payload: CertificateState }
  /**
   * Drops a stored decision, so that certificate on that host prompts the next time it
   * is served. A host and fingerprint nothing is stored for is `CERTIFICATE_NOT_FOUND`.
   */
  'certificates.forget': { params: CertificateKey; payload: CertificateState }
  /**
   * Every certificate decision stored on this machine, and every certificate waiting on
   * the developer right now. Global rather than a project's: a certificate belongs to a
   * host, and two projects on one staging server are one decision.
   */
  'certificates.list': { params: undefined; payload: CertificateState }
  /**
   * Runs the layout checks in every pane of the open project, or in the one `pane` names,
   * and answers with what they found (#111): the page scrolling sideways, and an element
   * overflowing its clipping container or the viewport. It does not settle first — the
   * agent loop runs `project.settle` before it — and checks what the panes show now.
   *
   * A pane still loading, whose page failed or crashed, or that could not be asked is
   * `skipped` with a reason, and is never a finding. A pane whose detector reached its limit
   * is `incomplete` with how far it got, its findings from that part still reported; that
   * is not a finding either. Each run writes `layout.found` and
   * `layout.resolved` entries for what changed since the pane's previous run. Groups are
   * capped at `FINDINGS_CAP` with the rest counted in `truncated`, unless `all` is true.
   *
   * Nothing open is `PROJECT_NOT_OPEN`, a pane it does not have is `PANE_NOT_FOUND`, and a
   * `.breakpoint.json` this build will not use is `CONFIG_UNREADABLE`.
   */
  'layout.check': { params: CheckRequest; payload: CheckResult }
  /**
   * Where the one element `locator` names is now in one pane's page, in CSS pixels in its
   * viewport's coordinates: what the Layout tab draws the transient inspect highlight at
   * when a finding is clicked (#114). Asked in an isolated world, as the checks are, and
   * adds nothing to the page.
   *
   * `box` is null when the locator names nothing, more than one element, or one with no
   * size, and when the pane could not be asked — still loading, failed or crashed, or no
   * answer in time. None of those fails the call. Nothing open is `PROJECT_NOT_OPEN`, and a
   * pane the project does not have is `PANE_NOT_FOUND`. Nothing is written to the log.
   */
  'layout.locate': { params: LocateRequest; payload: { box: Box | null } }
  /**
   * Everything the event log holds after a cursor position. Omitting `since` reads from
   * the beginning, which is everything the ring buffers still hold rather than
   * everything that ever happened.
   *
   * A window of time, one pane, a level and errors-only narrow it, and are params rather
   * than any surface's filtering because they must apply before the read's limits: a
   * surface filtering a capped read would miss every error past the cap.
   */
  'log.read': { params: ReadParams; payload: LogRead }
  /**
   * Adds a pane to the open project, from a preset or at a size the caller gives, and
   * appends it to the set. A preset is resolved once into the pane's own values here and
   * never consulted again ([ADR-0011]), so editing it afterwards leaves this pane alone.
   */
  'panes.add': { params: PaneCreation; payload: { pane: PaneListing; index: number } }
  /**
   * Evaluates an expression in one pane's page, or in every pane's, which is what the
   * Console's REPL sends. Top-level `await` resolves. Every pane asked answers, in the
   * project's order, so widths can be compared side by side: a value, what the expression
   * threw, or why it could not be asked — none of them fails the call. Naming a pane the
   * project does not have is `PANE_NOT_FOUND`.
   *
   * Nothing is written to the log: what the page logs while it runs is heard like
   * anything else it logs. No command reaches it in this phase; `breakpoint eval` waits for
   * the Evaluate tier that governs it ([ADR-0025]).
   */
  'panes.evaluate': { params: EvaluationRequest; payload: { results: Evaluation[] } }
  /**
   * The properties of an object a pane's page logged, named by the cursor of the entry
   * that logged it and which of its arguments it was. The entry keeps only a preview,
   * which is as true after the page has gone as before; the object behind it lives only
   * as long as the page does, so asking after that answers `live: false` rather than
   * failing ([ADR-0021]). No command reaches it in this phase: the console is the
   * surface that draws it ([ADR-0025]).
   */
  'panes.expand': { params: ExpansionRequest; payload: Expansion }
  /** The open project's panes, each with what is observed of it. Empty with nothing open. */
  'panes.list': { params: undefined; payload: { panes: PaneListing[] } }
  /**
   * Opens real Chromium DevTools on one pane's page, in a window of its own, for
   * everything Breakpoint does not reimplement. It sits beside our attachment rather than
   * replacing it: CDP multiplexes per client, so the pane's console still reaches the log
   * and its error count still moves, and closing it changes nothing ([ADR-0003]).
   * `opened` is false when the pane has no page to open it on yet. Naming a pane the
   * project does not have is `PANE_NOT_FOUND`.
   */
  'panes.openDevTools': { params: { pane: string }; payload: { opened: boolean } }
  /** Takes a pane out of the open project, leaving every other pane as it was. */
  'panes.remove': { params: { pane: string }; payload: { pane: Pane } }
  /**
   * The host-side geometry check's measurement of one pane ([ADR-0004]), in screen
   * pixels: its declared size times the canvas zoom, and the rendered box of the frame its
   * guest is drawn into. The window is the surface that can measure, but the route is
   * anyone's. A mismatch degrades the pane and writes an entry; nothing resizes the pane
   * to match.
   */
  'panes.reportGeometry': { params: GeometryReport; payload: { status: PaneStatus } }
  /**
   * Declares a pane's exact size in CSS pixels, one dimension or both. Resizing is a
   * change to the canvas as well as to emulation, which is why it is here and not in
   * `panes.setEmulation`. One dimension at a time because that is how a developer types
   * it: a width committed on its own must not carry a height the pane no longer has.
   */
  'panes.resize': { params: PaneResize; payload: { pane: PaneListing } }
  /** Swaps a pane's width and height, so landscape needs no arithmetic. */
  'panes.rotate': { params: { pane: string }; payload: { pane: PaneListing } }
  /**
   * Changes what one pane emulates — DPR, the mobile flag, colour scheme — and keeps it
   * with the project. The payload is the pane as now declared; whether each override took
   * is its status, which follows once the pane's guest has been told.
   */
  'panes.setEmulation': { params: EmulationSetting; payload: { pane: PaneListing } }
  /**
   * Every preset, as the global file declares them. Read from disk per call, so a file
   * the developer edited in another window is the one the next pane is created from.
   */
  'presets.list': { params: undefined; payload: { presets: Preset[] } }
  /**
   * The agent's single "done?" gate (#112). Runs a fresh `layout.check` in every pane, then
   * reads the log after `since` — or within `within` ms of now — for errors and failed
   * requests, and answers `clean: true` only when there is none of the three. "Since"
   * narrows the log alone: a finding is what the panes show now, so one older than the
   * cursor still fails, and an error older than it does not (#110, decision 17).
   *
   * Errors and failed requests are grouped by what was said, capped at `LOG_GROUPS_CAP`
   * groups each with the rest counted in `truncated`, unless `all` is true, which lifts the
   * check's cap too. Writes what the check writes. Nothing open is `PROJECT_NOT_OPEN`, and a
   * `.breakpoint.json` this build will not use is `CONFIG_UNREADABLE`.
   */
  'project.assertClean': { params: AssertCleanRequest; payload: AssertCleanResult }
  /**
   * Steps every pane of the open project back one entry through its own history. There
   * is no project history: each pane takes its own step, and a pane with nothing behind
   * it stays where it is while the others move. Nothing open is `PROJECT_NOT_OPEN`.
   *
   * Held to the allowed origins as navigation is: from the CLI, a step that would take
   * any pane outside them is refused with `ORIGIN_NOT_ALLOWED` and no pane moves; from
   * the window it never is ([ADR-0013]).
   */
  'project.back': { params: undefined; payload: Stepped }
  /** The same as `project.back`, one entry the other way. */
  'project.forward': { params: undefined; payload: Stepped }
  /**
   * Every project Breakpoint has stored, which is what the switcher lists. Derived from
   * the project directory per call rather than from an index, so it cannot fall out of
   * step with what is on disk, and a project whose file refuses to load is listed as
   * unopenable with the reason rather than dropped from the list.
   */
  'project.list': { params: undefined; payload: { projects: ProjectListing[] } }
  /**
   * Points every pane of the open project at one URL. `url` is what was typed: a bare
   * port expands to this machine's dev server, so `3000` is a navigation. Navigating to
   * the URL the project already holds still moves the panes, because a pane may have
   * been clicked somewhere else since.
   *
   * Refused with `ORIGIN_NOT_ALLOWED` when it arrives from the CLI for an origin the
   * project does not allow, and from nowhere else ([ADR-0013]).
   */
  'project.navigate': { params: { url: string }; payload: Navigation }
  /**
   * Opens the project for a repo, creating it the first time. `path` is absolute: the
   * caller resolves it against its own working directory, which the app cannot know.
   */
  'project.open': { params: { path: string }; payload: StateSnapshot }
  /**
   * Reloads every pane of the open project where it is now, which is not necessarily
   * where the project points: a pane that followed a link reloads that page. `hard`
   * bypasses the cache. Held to the allowed origins as `project.back` is.
   */
  'project.reload': { params: { hard?: boolean } | undefined; payload: Stepped }
  /**
   * Replaces the origins automation may navigate the project to. Each is stored as its
   * origin, so a value with a path on it is kept as the origin it names. Kept with the
   * project, so an edit survives a restart.
   */
  'project.setAllowedOrigins': {
    params: { origins: string[] }
    payload: { origins: string[] }
  }
  /**
   * Arranges the open project's panes, and names the pane Focus draws at 100%. Naming a
   * pane without changing the layout is how the focused pane is changed. Kept with the
   * project.
   */
  'project.setLayout': { params: LayoutSetting; payload: LayoutState }
  /**
   * Sets the open project's zoom, which may be `Fit` — a value of the control, not a
   * layout ([ADR-0009]). What Fit currently computes to is the renderer's, because only
   * the renderer knows how much room it has; the main process keeps the value only.
   */
  'project.setZoom': { params: { zoom: Zoom }; payload: { zoom: Zoom } }
  /**
   * Blocks until the open project is settled ([CONTEXT.md], [ADR-0030]) and answers with
   * the snapshot that was true when it became so: every pane ready, nothing in flight,
   * and `SETTLE_QUIET_MS` with no entry from it and no request of its starting or
   * finishing, all at the same moment. The app's own entries never disturb it, and an
   * upgraded websocket is not in flight.
   *
   * `timeout` is in milliseconds, `SETTLE_TIMEOUT_MS` when omitted. Giving up is
   * `TIMEOUT`, its details naming each unsettled pane and why; nothing open is
   * `PROJECT_NOT_OPEN` at once.
   */
  'project.settle': { params: SettleRequest; payload: StateSnapshot }
  /** The snapshot every surface renders from. `project` is null until one is opened. */
  'project.state': { params: undefined; payload: StateSnapshot }
  /**
   * Captures one pane, or every pane as the composite, one image px per CSS px whatever
   * the pane's DPR ([ADR-0031]), and writes a PNG. The composite is scaled down to `max`
   * on its long side, 1,280 px when it is left out; a single pane only when `max` is
   * given. Without `path` the file goes to the temp directory, never the repo. The payload
   * says where it went and what it shows.
   *
   * A pane not drawn whole in the window, or with no page, is `SHOT_FAILED` and is never
   * stretched or left out. Nothing is written to the log: a screenshot is not a change.
   *
   * `clipboard` is the in-app screenshot (#116): the same file, then the PNG on the
   * clipboard and the outcome, copied or failed, as the snapshot's `shot` notice.
   */
  'shot.take': { params: ShotRequest; payload: ShotResult }
  /**
   * Shows the last copied screenshot in the OS file manager: the toolbar's Reveal (#116).
   * Takes no path, so it can only show a file the app itself just wrote. `revealed` is
   * false when nothing has been copied this run, the last in-app screenshot failed, or
   * the file is gone.
   */
  'shot.reveal': { params: undefined; payload: ShotRevealed }
  /**
   * Opens the file a console entry's location names, at its line, in the developer's
   * editor or else with the system's default handler ([ADR-0027]). Named by the entry's
   * cursor, so it opens only what the log says happened, in the open project's repo.
   * `opened` is false when there is nothing to open: the entry is gone or has no resolved
   * location, the project has no repo, or the file is no longer there.
   */
  'sources.open': { params: { cursor: number }; payload: SourceOpened }
}

export type PaneListing = Pane & { status: PaneStatus }

/** Answering one waiting certificate: which, and whether it is trusted. */
export type CertificateDecision = CertificateKey & { trusted: boolean }

/** Where the project now points, and the panes that were sent there. */
export interface Navigation {
  /** The URL as expanded, which is what the panes were given and what is stored. */
  url: string
  /** The ids of the panes pointed at it, in the order the project holds them. */
  panes: string[]
}

/** Which panes took a step through their own history, and which had nowhere to go. */
export interface Stepped {
  step: Step
  /** The ids of the panes that took it, in the order the project holds them. */
  panes: string[]
  /** The ids of the panes with no entry to step to, left where they were. */
  stayed: string[]
}

export interface LayoutSetting {
  layout: Layout
  /** Omitted leaves the focused pane as it was. */
  focusedPane?: string
}

/** How the panes are arranged now. `focusedPane` is null for whichever pane is first. */
export interface LayoutState {
  layout: Layout
  focusedPane: string | null
}

export interface GeometryReport {
  pane: string
  expected: Size
  measured: Size
}

export type EmulationSetting = EmulationChanges & { pane: string }

/** An expression, and the pane to evaluate it in; every pane when none is named. */
export interface EvaluationRequest {
  expression: string
  pane?: string
}

/** Which pane to check, every pane when none is named; and whether to lift the cap. */
export interface CheckRequest {
  pane?: string
  all?: boolean
}

/** An element to find in one pane's page, by a locator a finding named. */
export interface LocateRequest {
  pane: string
  locator: string
}

/**
 * Where the log is read from, as `log.read` takes it; the whole log when neither is given.
 * And whether to lift the caps on findings, errors and failed requests.
 */
export interface AssertCleanRequest {
  since?: number
  within?: number
  all?: boolean
}

/** How long `project.settle` may wait, in milliseconds. */
export interface SettleRequest {
  timeout?: number
}

/** Whether a location reached its file, and which file it named, repo-relative. */
export interface SourceOpened {
  opened: boolean
  path: string | null
}

/**
 * An entry by its cursor, and one of its arguments: the first, unless another is named.
 * `path` names properties from that argument down, so an expansion nests: `["user",
 * "address"]` reads the properties of the argument's `user.address`. Empty, or left out,
 * reads the argument itself.
 */
export interface ExpansionRequest {
  cursor: number
  arg?: number
  path?: string[]
}

/** A pane from a preset, or one at a size the developer typed. Never both. */
export type PaneCreation =
  | { preset: string; width?: never; height?: never }
  | { preset?: never; width: number; height: number }

/** At least one dimension is required; each may be committed independently. */
export type PaneResize = { pane: string } & (
  { width: number; height?: number } | { width?: number; height: number }
)

export type RouteParams<N extends RouteName> = RouteSignatures[N]['params']
export type RoutePayload<N extends RouteName> = RouteSignatures[N]['payload']

const ROUTE_NAME_SET: ReadonlySet<string> = new Set(ROUTE_NAMES)

export function isRouteName(value: unknown): value is RouteName {
  return typeof value === 'string' && ROUTE_NAME_SET.has(value)
}
