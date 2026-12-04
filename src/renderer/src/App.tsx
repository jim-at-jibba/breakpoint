import { AddPane } from '@renderer/components/add-pane'
import { AddressBar } from '@renderer/components/address-bar'
import { AllowedOrigins } from '@renderer/components/allowed-origins'
import { AppThemeControl } from '@renderer/components/app-theme'
import { Canvas } from '@renderer/components/canvas'
import { CanvasControls } from '@renderer/components/canvas-controls'
import { CertificatePrompt } from '@renderer/components/certificate-prompt'
import { CanvasWithPanel, PanelToggle } from '@renderer/components/canvas-with-panel'
import { HistoryControls } from '@renderer/components/history-controls'
import { ProjectSwitcher } from '@renderer/components/project-switcher'
import { ScrollSyncToggle } from '@renderer/components/scroll-sync-toggle'
import { ShotNoticeView } from '@renderer/components/shot-notice'
import { TrustedCertificates } from '@renderer/components/trusted-certificates'
import { Button } from '@renderer/components/ui/button'
import { useAppTheme } from '@renderer/hooks/use-app-theme'
import { useSnapshot } from '@renderer/hooks/use-snapshot'
import { PacketProject } from '@renderer/lib/packet-project'
import { useState } from 'react'
import { MAX_ZOOM } from '../../shared/canvas'
import { paneColorVar } from '../../shared/pane-palette'
import type { Pane, Project, Zoom } from '../../shared/project'
import type { LayoutSetting, RouteName, RouteParams } from '../../shared/routes'

const NO_PANES: readonly Pane[] = []

interface ZoomPreview {
  project: Project
  zoom: number
}

// The shell, ahead of the real toolbar. The toolbar strip is the window's drag region
// and clears the traffic lights; it names the open project and holds the one address bar
// every pane follows. The body is the canvas once a project is open. With nothing open
// the address bar is still there, because a window opened from the Dock has no repo to
// greet you with — only a URL to ask for ([ADR-0015]).
//
// Quit stays in the toolbar as the renderer's end of the route table: the button causes
// `app.quit` over typed IPC and a terminal causes the same route over the socket — one
// table, no UI-only route (ADR-0005). It goes away with the real toolbar.
export default function App(): React.JSX.Element {
  const state = useSnapshot()
  const snapshot = state.snapshot
  const project = snapshot?.project ?? null
  // The chrome's own appearance, from the same snapshot as everything else. Null until
  // the first one arrives, which is the one moment the app draws nothing at all.
  useAppTheme(snapshot?.theme.active ?? null)
  // What the canvas draws at is the canvas's to settle and the toolbar's to show, so it
  // is held here between them. It is never stored: only the value `Fit` is (ADR-0009).
  const [zoom, setZoom] = useState(MAX_ZOOM)
  const [zoomPreview, setZoomPreview] = useState<ZoomPreview | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const activeZoomPreview = zoomPreview?.project === project ? zoomPreview.zoom : null

  const invokeAction = async <N extends RouteName>(
    route: N,
    params: RouteParams<N>
  ): Promise<boolean> => {
    try {
      const response = await window.breakpoint.invoke(route, params)
      if (!response.ok) {
        setActionError(`${response.error.code}: ${response.error.message}`)
        return false
      }
      setActionError(null)
      return true
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
      return false
    }
  }

  const setLayout = (setting: LayoutSetting): void => {
    setZoomPreview(null)
    void invokeAction('project.setLayout', setting)
  }

  const previewZoom = (value: number): void => {
    if (project) setZoomPreview({ project, zoom: value })
  }

  const commitZoom = (value: Zoom): void => {
    if (value === 'fit') {
      setZoomPreview(null)
    } else if (project) {
      setZoomPreview({ project, zoom: value })
    }
    void invokeAction('project.setZoom', { zoom: value }).then((ok) => {
      if (!ok || project?.zoom === value) setZoomPreview(null)
    })
  }

  // Before the first snapshot the app theme is unknown, and the window's own background
  // colour — set from the stored preference before this window existed — is what is on
  // screen. Drawing chrome over it would mean drawing it in a guessed theme, so nothing
  // is drawn. A failed first fetch keeps that background visible and draws only a
  // difference-blended retry surface over it: legible on either colour without guessing
  // which theme the unavailable snapshot would have named.
  if (!snapshot) {
    if (state.status === 'error') {
      return (
        <main className="grid h-screen place-content-center gap-[var(--bp-space-3)] bg-transparent text-center text-[color:var(--bp-n-100)] mix-blend-difference">
          <p role="alert" className="text-[length:var(--bp-text-sm)]">
            Could not load project: {state.message}
          </p>
          <button
            type="button"
            className="justify-self-center rounded-[var(--bp-radius-sm)] border border-current bg-transparent px-[var(--bp-space-3)] py-[var(--bp-space-2)] text-[length:var(--bp-text-sm)]"
            onClick={state.retry}
          >
            Retry
          </button>
        </main>
      )
    }
    return <div className="h-screen" data-testid="startup-background" />
  }

  return (
    <div className="flex h-screen flex-col">
      <header
        className="bp-drag border-border flex shrink-0 items-center gap-3 border-b"
        style={{ height: 'var(--bp-toolbar-h)', paddingLeft: 88 }}
      >
        {/* The switcher is mounted whether or not a project is open: with nothing open it
            is the way in, and it names the open project when there is one. */}
        <ProjectSwitcher project={project} open={snapshot.switcher.open} />
        <HistoryControls
          project={project}
          panes={snapshot.panes}
          onStep={(step) => {
            if (step === 'back') void invokeAction('project.back', undefined)
            else if (step === 'forward') void invokeAction('project.forward', undefined)
            else void invokeAction('project.reload', { hard: step === 'hardReload' })
          }}
        />
        <AddressBar
          key={draftKey(project)}
          project={project}
          onNavigate={(url) => invokeAction('project.navigate', { url })}
        />
        {state.status === 'error' && (
          <>
            <span
              role="alert"
              className="truncate text-[length:var(--bp-text-sm)] text-[color:var(--bp-error)]"
            >
              Could not {snapshot ? 'refresh' : 'load'} project: {state.message}
            </span>
            <Button size="sm" variant="outline" onClick={state.retry}>
              Retry
            </Button>
          </>
        )}
        {state.status === 'fetching' && (
          <span
            role="status"
            className="text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-faint)]"
          >
            Refreshing project…
          </span>
        )}
        {actionError && (
          <span
            role="alert"
            className="truncate text-[length:var(--bp-text-sm)] text-[color:var(--bp-error)]"
          >
            Could not update canvas: {actionError}
          </span>
        )}
        {/* "Copied · Reveal" after an in-app screenshot (#116), whichever surface took it:
            the pane header's button or ⌘⇧S. The toolbar is ours, so it never covers a page. */}
        <ShotNoticeView notice={snapshot.shot} />
        {snapshot && (
          <div className="ml-auto flex items-center gap-[var(--bp-space-3)]">
            {/* The theme and certificate trust are the app's, not a project's — a
                certificate belongs to a host ([ADR-0012]) and the chrome is ours — so
                both stay reachable with nothing open. Everything beside them is the open
                project's and goes with it. */}
            <PanelToggle
              panel={snapshot.panel}
              onToggle={(visible) => void invokeAction('app.setPanel', { visible })}
            />
            <AppThemeControl theme={snapshot.theme} />
            <TrustedCertificates certificates={snapshot.certificates.trusted} />
            {project && (
              <>
                <AllowedOrigins key={draftKey(project)} project={project} />
                <AddPane />
                <ScrollSyncToggle
                  scrollSync={snapshot.scrollSync}
                  onToggle={(enabled) => void invokeAction('app.setScrollSync', { enabled })}
                />
                <CanvasControls
                  project={project}
                  zoom={activeZoomPreview ?? zoom}
                  previewing={activeZoomPreview !== null}
                  onLayout={setLayout}
                  onZoomPreview={previewZoom}
                  onZoomCommit={commitZoom}
                />
              </>
            )}
          </div>
        )}
        <Button
          size="sm"
          variant="outline"
          className={snapshot ? 'mr-[var(--bp-space-4)]' : 'ml-auto mr-[var(--bp-space-4)]'}
          onClick={() => void window.breakpoint.invoke('app.quit')}
        >
          Quit
        </Button>
      </header>
      {/* The app's own ground, above the canvas: a certificate question is never drawn
          over a pane, because the page in that pane is the thing being asked about. */}
      {snapshot && snapshot.certificates.waiting.length > 0 && (
        <CertificatePrompt waiting={snapshot.certificates.waiting} />
      )}
      {/* The panel is the app's, like the theme: it is docked whether or not anything is
          open, and opening another project never moves it. */}
      {/* Every packet is built against the open project, wherever it is copied from. */}
      <PacketProject value={project}>
        <CanvasWithPanel
          panel={snapshot.panel}
          console={snapshot.console}
          panes={project?.panes ?? NO_PANES}
          project={draftKey(project)}
        >
          {project ? (
            <Canvas
              project={project}
              statuses={snapshot.panes}
              theme={snapshot.theme}
              zoomPreview={activeZoomPreview}
              onZoom={setZoom}
              onFocusPane={(pane) => setLayout({ layout: 'focus', focusedPane: pane })}
            />
          ) : (
            <main className="bg-background text-foreground flex flex-1 flex-col items-center justify-center gap-4">
              <div className="flex items-center gap-2">
                <span
                  className="size-2 rounded-xs"
                  style={{ background: paneColorVar(0) }}
                  aria-hidden
                />
                <span className="font-mono text-[length:var(--bp-text-lg)]">breakpoint</span>
              </div>
              {!project && snapshot && (
                <p className="text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-faint)]">
                  Type a URL above to see it in every pane.
                </p>
              )}
            </main>
          )}
        </CanvasWithPanel>
      </PacketProject>
    </div>
  )
}

/**
 * What a control holding a draft of the open project's settings is keyed on, so a draft
 * never outlives the project it was typed against. A project with no repo path has no
 * identity to key on ([ADR-0015]), and there is only ever one of it: the next is always a
 * repo project, or nothing.
 */
function draftKey(project: Project | null): string {
  if (!project) return 'none'
  return project.repoPath ?? 'ad-hoc'
}
