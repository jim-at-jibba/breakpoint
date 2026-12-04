import type { CertificateState } from './certificates'
import type { ConsoleDisplay } from './console-floor'
import type { PanelState } from './panel'
import type { ScrollSyncState } from './scroll-sync'
import type { ShotNotice } from './shot'
import { reconcilePaneStatuses, whyPaneIsNotReady, type PaneStatus } from './panes'
import type { Layout, Pane, Project, Zoom } from './project'
import type { ThemeState } from './theme'

/**
 * What the renderer renders from: a snapshot, kept current by patches.
 *
 * The snapshot is what `project.state` returns to every surface. Patches are the
 * renderer's push channel, a discriminated union of the things that can change rather
 * than JSON Patch paths, each numbered so the renderer can tell when it missed one. The
 * event log is a separate channel and is not this.
 */

/**
 * Whether the project switcher is showing. State rather than a renderer's `useState`
 * because the shortcut that opens it is an application menu accelerator, which fires in
 * the main process: the only way for it to reach the switcher without a UI-only channel
 * is for "the switcher is open" to be something a route sets and a patch announces
 * ([ADR-0016]).
 */
export interface SwitcherState {
  open: boolean
}

export interface StateSnapshot {
  /** The revision of the last patch folded into this snapshot. */
  revision: number
  /**
   * The event log position this snapshot was taken at, for a reader that wants to ask
   * the log what has happened since ([ADR-0006]). Patches never move it: the log is a
   * separate channel, and one patch per appended entry would be a flood. A projection
   * therefore carries the cursor of the snapshot it was fetched with, which is exactly
   * what a caller wanting "everything since I looked" should ask from.
   */
  cursor: number
  project: Project | null
  /**
   * What is observed of each of the open project's panes, keyed by pane id: its
   * attachment, its last geometry check, and why it is degraded if it is. Not stored —
   * a pane's status is true of this run only. Empty when nothing is open.
   */
  panes: Record<string, PaneStatus>
  /**
   * Certificate trust: the decisions stored on this machine, and the certificates
   * waiting on the developer right now. Not a property of the open project — a
   * certificate belongs to a host ([ADR-0012]) — so it is here beside `project` rather
   * than inside it, and it survives a project closing.
   */
  certificates: CertificateState
  /**
   * The app theme: the developer's preference and what it resolves to right now. Here
   * rather than on a separate channel, so the chrome is drawn from the same snapshot as
   * everything else and a window never has two sources to reconcile. Nothing to do with
   * any pane's colour scheme, which is emulation and lives on the pane ([CONTEXT.md]).
   */
  theme: ThemeState
  /**
   * Whether the project switcher is showing. The app's and not a project's, like the
   * theme: the switcher is the way in with nothing open, so it outlives every project.
   */
  switcher: SwitcherState
  /**
   * The panel's arrangement: which side it docks to, its size on each side, and whether
   * it is showing. The app's and not a project's, like the theme, so opening another
   * repo leaves it where it was.
   */
  panel: PanelState
  /**
   * The Console's display floor and whether the log is preserved across navigation
   * ([ADR-0022]). Here so a reloaded window restores what it had cleared; the window's
   * own view, never a filter any read applies, so a script can ignore it.
   */
  console: ConsoleDisplay
  /**
   * Whether scrolling one pane scrolls the others ([#96]). The app's and not a project's,
   * like the panel, so switching repos never turns it on or off.
   */
  scrollSync: ScrollSyncState
  /**
   * The last in-app screenshot and how it went, or null when there has been none this
   * run (#116). The app's and not a project's, and never stored: the toolbar shows it
   * briefly and a script can ignore it.
   */
  shot: ShotNotice | null
}

export type StatePatch =
  | { type: 'project.opened'; project: Project }
  | { type: 'pane.status'; pane: string; status: PaneStatus }
  /** A saved declaration; any affected capabilities were marked pending before this patch. */
  | { type: 'pane.changed'; pane: Pane }
  /** A pane added to the open project, at the position it was added at. */
  | { type: 'pane.added'; pane: Pane; index: number }
  | { type: 'pane.removed'; pane: string }
  /** How the panes are arranged, and which one Focus draws at 100%. */
  | { type: 'project.layout'; layout: Layout; focusedPane: string | null }
  /** The zoom control's value, which may be Fit ([ADR-0009]). */
  | { type: 'project.zoom'; zoom: Zoom }
  /**
   * Where the project's panes are pointed. Published on every navigation, including one
   * to the URL the project already held: it is what tells a pane that wandered off on a
   * link to come back, so it is an announcement of an act and not of a difference.
   */
  | { type: 'project.url'; url: string }
  /** The origins automation may navigate to ([ADR-0013]). */
  | { type: 'project.allowedOrigins'; origins: string[] }
  /**
   * Certificate trust after a change: both lists together, because trusting a waiting
   * certificate moves it from one to the other and two patches would let a surface draw
   * the moment where it was in neither.
   */
  | { type: 'certificates.changed'; certificates: CertificateState }
  /**
   * The app theme after a change, whether the developer chose it or the OS moved under a
   * preference of `system`. Carries the preference too: the control draws "System" and
   * "Dark" differently even on a desktop where they resolve to the same chrome.
   */
  | { type: 'app.theme'; theme: ThemeState }
  /**
   * The project switcher opening or closing, whichever surface asked for it: the menu
   * accelerator, the toolbar button, or Escape. Published only when it moves, so holding
   * the shortcut down is not a patch per repeat.
   */
  | { type: 'app.switcher'; switcher: SwitcherState }
  /** The panel's arrangement after a change, whichever surface made it. */
  | { type: 'app.panel'; panel: PanelState }
  /** The Console's floor or preserve-log after a Clear, a navigation or a change of setting. */
  | { type: 'app.console'; console: ConsoleDisplay }
  /** Scroll sync turned on or off, whichever surface did it. */
  | { type: 'app.scrollSync'; scrollSync: ScrollSyncState }
  /** An in-app screenshot copied to the clipboard, or failed, whichever surface asked. */
  | { type: 'app.shot'; shot: ShotNotice }

export interface RevisionedPatch {
  revision: number
  patch: StatePatch
}

/** Patches are shipped in batches, one per frame, so a burst costs one message. */
export type PatchBatch = RevisionedPatch[]

export function applyPatch(
  before: StateSnapshot,
  { revision, patch }: RevisionedPatch
): StateSnapshot {
  switch (patch.type) {
    case 'project.opened':
      return {
        ...before,
        revision,
        project: patch.project,
        panes: paneStatusesFor(patch.project, before.panes)
      }
    case 'pane.status':
      if (!Object.hasOwn(before.panes, patch.pane)) return { ...before, revision }
      return { ...before, revision, panes: { ...before.panes, [patch.pane]: patch.status } }
    case 'pane.changed': {
      const { project } = before
      const { pane } = patch
      if (!project?.panes.some((candidate) => candidate.id === pane.id)) {
        return { ...before, revision }
      }
      const panes = project.panes.map((candidate) => (candidate.id === pane.id ? pane : candidate))
      return { ...before, revision, project: { ...project, panes } }
    }
    case 'pane.added': {
      const { project } = before
      // A pane the project already has is a patch seen twice, not a second pane.
      if (!project || project.panes.some((candidate) => candidate.id === patch.pane.id)) {
        return { ...before, revision }
      }
      const panes = [...project.panes]
      panes.splice(Math.min(patch.index, panes.length), 0, patch.pane)
      return withPanes(before, revision, { ...project, panes })
    }
    case 'pane.removed': {
      const { project } = before
      if (!project?.panes.some((candidate) => candidate.id === patch.pane)) {
        return { ...before, revision }
      }
      const panes = project.panes.filter((candidate) => candidate.id !== patch.pane)
      return withPanes(before, revision, { ...project, panes })
    }
    case 'project.layout': {
      const { project } = before
      if (!project) return { ...before, revision }
      const { layout, focusedPane } = patch
      return { ...before, revision, project: { ...project, layout, focusedPane } }
    }
    case 'project.zoom': {
      const { project } = before
      if (!project) return { ...before, revision }
      return { ...before, revision, project: { ...project, zoom: patch.zoom } }
    }
    case 'project.url': {
      const { project } = before
      if (!project) return { ...before, revision }
      return { ...before, revision, project: { ...project, startUrl: patch.url } }
    }
    case 'project.allowedOrigins': {
      const { project } = before
      if (!project) return { ...before, revision }
      return { ...before, revision, project: { ...project, allowedOrigins: patch.origins } }
    }
    // Certificate trust is the app's, not a project's, so this one lands whether or not
    // anything is open.
    case 'certificates.changed':
      return { ...before, revision, certificates: patch.certificates }
    // The app's chrome, so this one lands whether or not anything is open, and never
    // touches a pane.
    case 'app.theme':
      return { ...before, revision, theme: patch.theme }
    // The switcher is the app's chrome too, and is how a window with nothing open is
    // given something to open, so this one also lands whatever the project is.
    case 'app.switcher':
      return { ...before, revision, switcher: patch.switcher }
    // How the window is divided is the app's, so this one lands whatever is open too.
    case 'app.panel':
      return { ...before, revision, panel: patch.panel }
    // The floor is the window's, not the project's: it lands whatever is open.
    case 'app.console':
      return { ...before, revision, console: patch.console }
    // Scroll sync is the app's, so this one lands whatever is open too.
    case 'app.scrollSync':
      return { ...before, revision, scrollSync: patch.scrollSync }
    // A screenshot is the app's chrome speaking, so this one lands whatever is open too.
    case 'app.shot':
      return { ...before, revision, shot: patch.shot }
  }
}

/**
 * A new pane set, with the statuses reconciled through the same function the main process
 * uses: surviving panes keep what is known about them, a new pane starts over, and a pane
 * that has gone is forgotten.
 */
function withPanes(before: StateSnapshot, revision: number, project: Project): StateSnapshot {
  return { ...before, revision, project, panes: paneStatusesFor(project, before.panes) }
}

/**
 * The statuses a project's panes have once it is open, given what was known before. The
 * main process and the renderer both call this on every open, so they agree without the
 * reset having to be announced pane by pane.
 */
export function paneStatusesFor(
  project: Project,
  previous: Readonly<Record<string, PaneStatus>>
): Record<string, PaneStatus> {
  return reconcilePaneStatuses(
    previous,
    project.panes.map((pane) => pane.id)
  )
}

/**
 * Whether every pane of the open project is ready — loaded where it was sent and drawn
 * at the size it claims — and what is holding it up if not.
 *
 * This is what `--wait` resolves on ([#16]). The reason is written for the terminal that
 * gave up waiting: an agent told the wait timed out needs to know which pane never
 * arrived, and "the page never loaded" and "the pane is the wrong size" are different
 * bugs to go and look at.
 */
export type Readiness = { ready: true } | { ready: false; reason: string }

export function snapshotReadiness(snapshot: StateSnapshot): Readiness {
  const { project } = snapshot
  // Nothing open is not a quiet success: there are no panes to have loaded, so a caller
  // waiting for them is waiting for something that is not going to happen on its own.
  if (!project) return { ready: false, reason: 'no project is open' }

  const outstanding = project.panes
    .map((pane) => describeOutstanding(pane.name, snapshot.panes[pane.id]))
    .filter((reason): reason is string => reason !== null)

  if (outstanding.length === 0) return { ready: true }
  return { ready: false, reason: outstanding.join('; ') }
}

/** One pane's reason with its name on the front, or null if that pane is ready. */
function describeOutstanding(name: string, status: PaneStatus | undefined): string | null {
  // A pane the snapshot has no status for is a desync, not a pane in some state.
  if (!status) return `${name} has not reported yet`
  const why = whyPaneIsNotReady(status)
  return why === null ? null : `${name} ${why}`
}
