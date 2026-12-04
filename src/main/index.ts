import { app, clipboard, ClipboardItem, nativeImage, shell, BrowserWindow } from 'electron'
import { access } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import {
  APP_NAME,
  currentPathEnvironment,
  resolveSocketPath,
  resolveUserDataDir
} from '../shared/paths'
import { installAppMenu } from './app-menu'
import { registerIpcAdapter } from './adapters/ipc'
import { createConsoleAdapter, type ConsoleAdapter } from './adapters/console'
import { createPatchAdapter, type PatchAdapter } from './adapters/patches'
import { startSocketAdapter, type SocketAdapter } from './adapters/socket'
import { EventLog } from '../shared/event-log'
import { backgroundFromArguments, repoPathFromArguments } from './launch-arguments'
import { HOST_WINDOW_PREFERENCES, PaneHost } from './pane-host'
import { createDispatch, createRouteTable, type Dispatch } from './routes'
import { AppService } from './services/app-service'
import { CertificateService } from './services/certificate-service'
import { CertificateStore } from './services/certificate-store'
import { CertificateHost } from './certificate-host'
import { PaneService } from './services/pane-service'
import { SettleService } from './services/settle-service'
import { ShotService } from './services/shot-service'
import { CANVAS_FACTS_SCRIPT } from './capture'
import { writeShot } from './shot-file'
import { AssertCleanService } from './services/assert-clean-service'
import { CheckService, loadRepoConfig } from './services/check-service'
import { RequestTracker } from './request-tracker'
import { PresetService } from './services/preset-service'
import { PresetStore } from './services/preset-store'
import { ProjectService } from './services/project-service'
import { ProjectStore } from './services/project-store'
import { SettingsStore } from './services/settings-store'
import { SourceService } from './services/source-service'
import { openInEditor } from './adapters/editor'
import { StateFeed } from './state-feed'
import { NativeThemeHost } from './theme-host'
import { APP_THEME_BACKGROUND } from '../shared/theme'

// Named before anything reads a path, so `userData` is the same directory in dev as in a
// packaged build and the CLI — which computes the path without asking us — agrees.
app.setName(APP_NAME)
const pathEnvironment = currentPathEnvironment(homedir())
const userDataDir = resolveUserDataDir(pathEnvironment)
app.setPath('userData', userDataDir)

/**
 * A second executable hands its argv over and exits. Native macOS opens arrive through
 * `open-file` instead. The CLI talks to the socket and only spawns the app if needed.
 */
const hasSingleInstanceLock = app.requestSingleInstanceLock()

let socketAdapter: SocketAdapter | undefined
let patchAdapter: PatchAdapter | undefined
let consoleAdapter: ConsoleAdapter | undefined
let dispatch: Dispatch | undefined
let paneHost: PaneHost | undefined
let launchReady = false
const pendingRepoPaths: string[] = []
/**
 * One counter across every service, so the window has a single sequence to check for
 * gaps. Up here because the app service is, and that one publishes theme changes.
 */
const feed = new StateFeed()
/**
 * Constructed before readiness because the hand-off listeners registered below reach it.
 * Its window callback and its theme are only used after readiness, which is where
 * `load` reads the stored preference and hands it to the platform.
 */
const appService = new AppService(
  createWindow,
  new SettingsStore(join(userDataDir, 'settings.json')),
  feed,
  new NativeThemeHost()
)

function launchMode(): { packaged: boolean; defaultApp: boolean } {
  return { packaged: app.isPackaged, defaultApp: process.defaultApp === true }
}

/**
 * Whether the window this launch is about to open should be drawn without taking focus,
 * which only the CLI's `--background` asks for. Spent on the first window: a window
 * opened later — from the Dock, or by a hand-off that found none — is a person asking
 * for Breakpoint, and a switch the terminal threw once is not an answer to that.
 */
let backgroundLaunchPending = backgroundFromArguments(process.argv, launchMode())

function openFromArguments(argv: readonly string[], workingDirectory: string): void {
  const path = repoPathFromArguments(argv, launchMode(), workingDirectory)
  if (path) openProject(path)
}

function openProject(path: string): void {
  if (!launchReady || !dispatch) {
    pendingRepoPaths.push(path)
    return
  }
  // A launch is the command line, whichever way the argv reached us.
  void dispatch({ id: 'launch', route: 'project.open', params: { path } }, { surface: 'cli' })
    .then(({ response }) => {
      if (!response.ok) {
        console.error(`[breakpoint] could not open ${path}: ${response.error.message}`)
      }
    })
    .catch((error: unknown) => console.error(`[breakpoint] could not open ${path}:`, error))
}

/**
 * What the menu's ⌘P causes. The same route the toolbar button causes, over the same
 * table: the accelerator is a surface acting, not a message to the window ([ADR-0005],
 * [ADR-0016]).
 *
 * `window` and not `cli`, because a menu is the developer's hand on the app itself.
 */
function showSwitcher(): void {
  if (!dispatch) return
  const request = { id: 'menu', route: 'app.setSwitcher', params: { open: true } } as const
  void dispatch(request, { surface: 'window' }).catch((error: unknown) =>
    console.error('[breakpoint] could not show the switcher:', error)
  )
}

/**
 * What the menu's ⌘⇧S causes: the composite to the clipboard, over the same `shot.take`
 * route `breakpoint shot` reaches (#116, [ADR-0016]). Its outcome reaches the toolbar as
 * the snapshot's shot notice, which the service announces whether it copied or failed.
 */
function screenshotAll(): void {
  if (!dispatch) return
  const request = { id: 'menu', route: 'shot.take', params: { clipboard: true } } as const
  void dispatch(request, { surface: 'window' }).catch((error: unknown) =>
    console.error('[breakpoint] could not take the screenshot:', error)
  )
}

function createWindow(): void {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    // The active theme's --bp-chrome, so the window is the right colour from the moment
    // it exists rather than flashing white before the renderer paints. A window opened
    // later takes the theme as it is then, and every open window is repainted when it
    // changes.
    backgroundColor: APP_THEME_BACKGROUND[appService.theme().active],
    // PRD 8.2: no title bar of our own. The toolbar is the drag region and the
    // traffic lights sit inside it, centred in its 44px (--bp-toolbar-h).
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 16 } }
      : {}),
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      ...HOST_WINDOW_PREFERENCES
    }
  })
  paneHost?.adopt(mainWindow.webContents)

  mainWindow.on('ready-to-show', () => {
    // Best effort on macOS in this phase: the window is drawn without being made key, so
    // an agent starting the app does not take the developer's typing. Hardening is Phase 6.
    if (backgroundLaunchPending) {
      backgroundLaunchPending = false
      mainWindow.showInactive()
    } else {
      mainWindow.show()
    }
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function focusExistingWindow(): void {
  appService.focus()
}

if (!hasSingleInstanceLock) {
  // A second copy of the app. Its argv has already been sent to the instance holding the
  // lock, so there is nothing left to do but get out of the way.
  app.quit()
} else {
  app.on('open-file', (event, path) => {
    event.preventDefault()
    openProject(path)
    if (launchReady) focusExistingWindow()
  })

  app.on('second-instance', (_event, argv, workingDirectory) => {
    // Announced so the hand-off is observable from outside the process.
    console.log(`[breakpoint] second-instance ${JSON.stringify({ argv, workingDirectory })}`)
    openFromArguments(argv, workingDirectory)
    if (launchReady) focusExistingWindow()
  })

  openFromArguments(process.argv, process.cwd())

  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.
  async function startUp(): Promise<void> {
    // Set app user model id for windows
    electronApp.setAppUserModelId('com.breakpoint.app')

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // Before the first window: it decides that window's background colour, and the
    // renderer's own prefers-color-scheme, so neither has a wrong first frame.
    await appService.load()

    const log = new EventLog()
    const projectStore = new ProjectStore(join(userDataDir, 'projects'))
    // Global, and beside the projects directory rather than inside it: one developer's
    // idea of "Mobile" does not change per repo.
    const presets = new PresetService(new PresetStore(join(userDataDir, 'presets.json')))
    // Global for the same reason presets are: a certificate belongs to a host and this
    // machine, so two projects on one staging server are one decision ([ADR-0012]).
    const certificateHost = new CertificateHost()
    const certificates = new CertificateService(
      new CertificateStore(join(userDataDir, 'certificates.json')),
      feed,
      log,
      (key) => certificateHost.revokeConnections(key)
    )
    await certificates.load()
    // The two services reach each other: opening a project resets its panes, and changing
    // a pane changes the project. Neither calls the other while being constructed.
    const panes = new PaneService(feed, log, {
      updatePane: (pane, changes) => projects.updatePane(pane, changes),
      addPane: (creation) => projects.addPane(creation),
      removePane: (pane) => projects.removePane(pane),
      rotatePane: (pane) => projects.rotatePane(pane)
    })
    const projects = new ProjectService(
      projectStore,
      feed,
      log,
      panes,
      presets,
      certificates,
      appService
    )
    // The one owner of every pane session's request events ([ADR-0030]).
    const requests = new RequestTracker()
    const host = new PaneHost(panes, feed, requests, () => appService.scrollSync(), {
      led: (lead) => projects.lead(lead),
      isHeld: (guest) => certificateHost.isHolding(guest)
    })
    paneHost = host
    host.install(app)
    const settle = new SettleService({
      snapshot: () => projects.snapshot(),
      requestsOf: (pane) => host.requestsOf(pane),
      log
    })
    const shot = new ShotService({
      project: () => projects.snapshot().project,
      guestOf: (pane) => {
        const guest = host.webContentsFor(pane)
        const window = guest?.hostWebContents
        if (!guest || guest.isDestroyed() || !window || window.isDestroyed()) return undefined
        return {
          capturePage: () => guest.capturePage(),
          // The host renderer's, because that is the scale the guest is rastered at
          // whatever it emulates ([ADR-0031]). Asked per shot: a window can change displays.
          displayScale: async () => Number(await window.executeJavaScript('devicePixelRatio')),
          // The page's own word on its canvas, so a capture is flattened onto it (#130).
          canvasFacts: async () => {
            const probe = await host.probe(pane, CANVAS_FACTS_SCRIPT)
            if (!probe.ok) throw new Error(probe.reason)
            const facts = probe.value
            if (
              !facts ||
              typeof facts !== 'object' ||
              !('declared' in facts) ||
              typeof facts.declared !== 'string' ||
              !('meta' in facts) ||
              typeof facts.meta !== 'string' ||
              !('prefersDark' in facts) ||
              typeof facts.prefersDark !== 'boolean'
            )
              throw new Error('Invalid canvas facts')
            return { declared: facts.declared, meta: facts.meta, prefersDark: facts.prefersDark }
          }
        }
      },
      theme: () => appService.theme().active,
      tmpdir,
      now: () => new Date(),
      encode: (raster) =>
        nativeImage
          .createFromBitmap(
            Buffer.from(raster.data.buffer, raster.data.byteOffset, raster.data.byteLength),
            {
              width: raster.width,
              height: raster.height
            }
          )
          .toPNG(),
      write: writeShot,
      copy: (png) =>
        clipboard.write([
          new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })
        ]),
      announce: (outcome) => appService.announceShot(outcome),
      notice: () => appService.shotNotice(),
      reveal: async (path) => {
        // Asked first: the file manager given a path that is gone opens somewhere else.
        try {
          await access(path)
        } catch (error) {
          if (
            error instanceof Error &&
            'code' in error &&
            (error.code === 'ENOENT' || error.code === 'ENOTDIR')
          ) {
            return false
          }
          throw error
        }
        shell.showItemInFolder(path)
        return true
      }
    })
    const check = new CheckService({
      snapshot: () => projects.snapshot(),
      probe: (pane, expression) => host.probe(pane, expression),
      config: () => loadRepoConfig(projects.repoPath()),
      log
    })
    dispatch = createDispatch(
      createRouteTable({
        app: appService,
        assertClean: new AssertCleanService({
          check: (request) => check.check(request),
          log
        }),
        certificates,
        check,
        log,
        panes,
        presets,
        project: projects,
        settle,
        shot,
        sources: new SourceService(log, () => projects.repoPath(), openInEditor)
      })
    )

    certificateHost.install(app, certificates)
    // The menu is an adapter like the others: it holds no behaviour, it causes a route.
    // Bound here rather than in the renderer because a pane's `webContents` swallows every
    // key it has focus for, which is nearly all of them (#38, [ADR-0016]).
    installAppMenu({ showSwitcher: () => showSwitcher(), screenshotAll: () => screenshotAll() })
    registerIpcAdapter(dispatch)
    patchAdapter = createPatchAdapter(feed)
    consoleAdapter = createConsoleAdapter(log)

    const socketPath = resolveSocketPath(pathEnvironment)
    try {
      socketAdapter = await startSocketAdapter(socketPath, dispatch)
      console.log(`[breakpoint] listening on ${socketPath}`)
    } catch (error) {
      // The window is still worth having without a CLI, so this degrades rather than
      // stopping the launch.
      console.error(`[breakpoint] could not listen on ${socketPath}:`, error)
    }

    createWindow()
    launchReady = true
    for (const path of pendingRepoPaths.splice(0)) openProject(path)

    app.on('activate', function () {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  }

  // A rejection here would otherwise leave a running process with no window and no
  // explanation, which is the hardest kind of failure to report from a terminal.
  app
    .whenReady()
    .then(startUp)
    .catch((error: unknown) => {
      console.error('[breakpoint] startup failed:', error)
      try {
        socketAdapter?.close()
      } catch (cleanupError) {
        console.error('[breakpoint] socket cleanup failed:', cleanupError)
      }
      socketAdapter = undefined
      app.exit(1)
    })
}

app.on('will-quit', () => {
  socketAdapter?.close()
  socketAdapter = undefined
  patchAdapter?.close()
  patchAdapter = undefined
  consoleAdapter?.close()
  consoleAdapter = undefined
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
