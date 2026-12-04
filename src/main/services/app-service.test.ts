import { DEFAULT_PANEL } from '../../shared/panel'
import { DEFAULT_CONSOLE_SETTINGS } from '../../shared/console-floor'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { StateFeed } from '../state-feed'
import type { ThemeHost } from '../theme-host'
import type { AppSettings } from '../../shared/settings'
import type { RevisionedPatch } from '../../shared/state'
import type { AppTheme } from '../../shared/theme'
import type { LoadSettingsResult, SettingsStore } from './settings-store'

const mocks = vi.hoisted(() => ({
  appFocus: vi.fn(),
  windows: [] as Array<{
    isMinimized: ReturnType<typeof vi.fn<() => boolean>>
    restore: ReturnType<typeof vi.fn>
    show: ReturnType<typeof vi.fn>
    focus: ReturnType<typeof vi.fn>
  }>
}))

vi.mock('electron', () => ({
  app: { focus: mocks.appFocus, quit: vi.fn() },
  BrowserWindow: {
    getAllWindows: (): typeof mocks.windows => mocks.windows
  }
}))

import { AppService } from './app-service'

/**
 * The platform, as the service is allowed to see it: a desktop that can be read and can
 * change, and windows that can be painted. There is deliberately no way to override what
 * the desktop reports, because the real host deliberately has none ([theme-host.ts]).
 */
class FakeThemeHost implements ThemeHost {
  system: AppTheme = 'dark'
  readonly painted: AppTheme[] = []
  private readonly listeners = new Set<() => void>()

  systemTheme(): AppTheme {
    return this.system
  }

  paint(theme: AppTheme): void {
    this.painted.push(theme)
  }

  onChanged(listener: () => void): void {
    this.listeners.add(listener)
  }

  /** The developer changing the desktop's appearance while the app is running. */
  setSystem(theme: AppTheme): void {
    this.system = theme
    for (const listener of this.listeners) listener()
  }
}

class FakeSettingsStore {
  readonly file = '/data/settings.json'
  readonly saved: AppSettings[] = []
  save: (settings: AppSettings) => Promise<void>

  constructor(private readonly result: LoadSettingsResult) {
    this.save = (settings) => {
      this.saved.push(settings)
      return Promise.resolve()
    }
  }

  load(): Promise<LoadSettingsResult> {
    return Promise.resolve(this.result)
  }
}

interface Harness {
  app: AppService
  createWindow: ReturnType<typeof vi.fn>
  host: FakeThemeHost
  store: FakeSettingsStore
  patches: RevisionedPatch[]
}

function harness(stored: LoadSettingsResult = { status: 'missing' }): Harness {
  const createWindow = vi.fn()
  const host = new FakeThemeHost()
  const store = new FakeSettingsStore(stored)
  const feed = new StateFeed()
  const patches: RevisionedPatch[] = []
  feed.subscribe((patch) => patches.push(patch))
  const app = new AppService(createWindow, store as unknown as SettingsStore, feed, host)
  return { app, createWindow, host, store, patches }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.windows.length = 0
})

it('creates a window when the app is alive without one', () => {
  const { app, createWindow } = harness()

  expect(app.focus()).toEqual({ focused: true })

  expect(createWindow).toHaveBeenCalledOnce()
})

it('restores and activates an existing window', () => {
  const window = {
    isMinimized: vi.fn(() => true),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn()
  }
  mocks.windows.push(window)
  const { app, createWindow } = harness()

  expect(app.focus()).toEqual({ focused: true })

  expect(createWindow).not.toHaveBeenCalled()
  expect(window.restore).toHaveBeenCalledOnce()
  expect(window.show).toHaveBeenCalledOnce()
  expect(window.focus).toHaveBeenCalledOnce()
  expect(mocks.appFocus).toHaveBeenCalledWith({ steal: true })
})

describe('the app theme', () => {
  it('follows the OS until the developer says otherwise', async () => {
    const { app, host } = harness()
    host.system = 'light'

    await app.load()

    expect(app.theme()).toEqual({ preference: 'system', system: 'light', active: 'light' })
  })

  it('restores the override from the last run rather than the OS', async () => {
    const { app, host } = harness({
      status: 'loaded',
      settings: {
        theme: 'dark',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: true
      }
    })
    host.system = 'light'

    await app.load()

    expect(app.theme()).toEqual({ preference: 'dark', system: 'light', active: 'dark' })
  })

  it('announces nothing at load: the snapshot every surface fetches already carries it', async () => {
    const { app, patches } = harness({
      status: 'loaded',
      settings: {
        theme: 'light',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: true
      }
    })

    await app.load()

    expect(patches).toEqual([])
  })

  it('keeps an override and announces it once', async () => {
    const { app, store, patches } = harness()
    await app.load()

    await expect(app.setTheme('light')).resolves.toEqual({
      preference: 'light',
      system: 'dark',
      active: 'light'
    })

    expect(store.saved).toEqual([
      { theme: 'light', panel: DEFAULT_PANEL, console: DEFAULT_CONSOLE_SETTINGS, scrollSync: true }
    ])
    expect(patches).toEqual([
      {
        revision: 1,
        patch: {
          type: 'app.theme',
          theme: { preference: 'light', system: 'dark', active: 'light' }
        }
      }
    ])
  })

  it('announces a preference that changes without the chrome changing', async () => {
    const { app, patches, host } = harness()
    host.system = 'dark'
    await app.load()

    // System already resolves to dark; pinning it is still a change the control draws.
    await app.setTheme('dark')

    expect(patches).toEqual([
      {
        revision: 1,
        patch: {
          type: 'app.theme',
          theme: { preference: 'dark', system: 'dark', active: 'dark' }
        }
      }
    ])
  })

  it('paints the open windows, which is what shows before a renderer has', async () => {
    const { app, host } = harness()
    await app.load()

    await app.setTheme('light')

    expect(host.painted).toEqual(['light'])
  })

  it('follows the OS live while the preference is system', async () => {
    const { app, host, patches } = harness()
    await app.load()

    host.setSystem('light')

    expect(app.theme()).toEqual({ preference: 'system', system: 'light', active: 'light' })
    expect(patches).toEqual([
      {
        revision: 1,
        patch: {
          type: 'app.theme',
          theme: { preference: 'system', system: 'light', active: 'light' }
        }
      }
    ])
  })

  it('keeps the override while announcing the OS change for system panes', async () => {
    const { app, host, patches } = harness({
      status: 'loaded',
      settings: {
        theme: 'dark',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: true
      }
    })
    await app.load()

    host.setSystem('light')

    expect(app.theme()).toEqual({ preference: 'dark', system: 'light', active: 'dark' })
    expect(patches).toEqual([
      {
        revision: 1,
        patch: {
          type: 'app.theme',
          theme: { preference: 'dark', system: 'light', active: 'dark' }
        }
      }
    ])
    expect(host.painted).toEqual([])
  })

  it('says nothing when the platform reports an appearance it already has', async () => {
    const { app, host, patches } = harness()
    await app.load()

    host.setSystem('dark')

    expect(patches).toEqual([])
  })

  it('refuses to set a theme over a settings file it could not read', async () => {
    const { app, store, patches } = harness({
      status: 'refused',
      reason: 'corrupt',
      message: 'the file is not JSON'
    })
    await app.load()

    await expect(app.setTheme('light')).rejects.toMatchObject({ code: 'SETTINGS_UNREADABLE' })

    expect(store.saved).toEqual([])
    expect(patches).toEqual([])
    // The chrome is still the desktop's, which needs nothing stored to be true.
    expect(app.theme()).toEqual({ preference: 'system', system: 'dark', active: 'dark' })
  })

  it('refuses the preference it already has just as firmly, so the answer is the file', async () => {
    const { app } = harness({
      status: 'refused',
      reason: 'newer',
      message: 'written by a newer Breakpoint'
    })
    await app.load()

    await expect(app.setTheme('system')).rejects.toMatchObject({ code: 'SETTINGS_UNREADABLE' })
  })

  it('does not announce a theme it could not keep', async () => {
    const { app, store, patches } = harness()
    await app.load()
    store.save = (): Promise<void> => Promise.reject(new Error('disk full'))

    await expect(app.setTheme('light')).rejects.toThrow('disk full')

    expect(patches).toEqual([])
    expect(app.theme()).toEqual({ preference: 'system', system: 'dark', active: 'dark' })
  })
})

/**
 * The panel's arrangement: an app setting beside the theme, so it survives a restart and
 * does not belong to whichever project is open (#73).
 */
describe('the panel', () => {
  it('starts at the default arrangement when nothing is stored', async () => {
    const { app } = harness()
    await app.load()

    expect(app.panel()).toEqual(DEFAULT_PANEL)
  })

  it('restores the arrangement from the last run', async () => {
    const panel = { side: 'right', visible: false, sizes: { bottom: 200, right: 512 } } as const
    const { app } = harness({
      status: 'loaded',
      settings: { theme: 'dark', panel, console: DEFAULT_CONSOLE_SETTINGS, scrollSync: true }
    })

    await app.load()

    expect(app.panel()).toEqual(panel)
  })

  it('keeps a change with the theme, announces it, and answers with what it now is', async () => {
    const { app, store, patches } = harness({
      status: 'loaded',
      settings: {
        theme: 'dark',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: true
      }
    })
    await app.load()

    const answered = await app.setPanel({ side: 'right', size: 500 })

    const expected = { side: 'right', visible: true, sizes: { bottom: 278, right: 500 } }
    expect(answered).toEqual(expected)
    expect(store.saved).toEqual([
      { theme: 'dark', panel: expected, console: DEFAULT_CONSOLE_SETTINGS, scrollSync: true }
    ])
    expect(patches.map(({ patch }) => patch)).toEqual([{ type: 'app.panel', panel: expected }])
  })

  it('keeps the panel when the theme is saved after it', async () => {
    const { app, store } = harness()
    await app.load()

    await app.setPanel({ visible: false })
    await app.setTheme('light')

    expect(store.saved.at(-1)).toEqual({
      theme: 'light',
      panel: { ...DEFAULT_PANEL, visible: false },
      console: DEFAULT_CONSOLE_SETTINGS,
      scrollSync: true
    })
  })

  it('says nothing and saves nothing when nothing moved', async () => {
    const { app, store, patches } = harness()
    await app.load()

    await app.setPanel({ side: 'bottom', size: DEFAULT_PANEL.sizes.bottom })

    expect(store.saved).toEqual([])
    expect(patches).toEqual([])
  })

  it('refuses to arrange the panel over a settings file it could not read', async () => {
    const { app, store, patches } = harness({
      status: 'refused',
      reason: 'corrupt',
      message: 'the file is not JSON'
    })
    await app.load()

    await expect(app.setPanel({ visible: false })).rejects.toMatchObject({
      code: 'SETTINGS_UNREADABLE'
    })
    expect(store.saved).toEqual([])
    expect(patches).toEqual([])
    expect(app.panel()).toEqual(DEFAULT_PANEL)
  })

  it('does not announce an arrangement it could not keep', async () => {
    const { app, store, patches } = harness()
    await app.load()
    store.save = (): Promise<void> => Promise.reject(new Error('disk full'))

    await expect(app.setPanel({ size: 400 })).rejects.toThrow('disk full')

    expect(patches).toEqual([])
    expect(app.panel()).toEqual(DEFAULT_PANEL)
  })
})

/**
 * The project switcher's open state, which lives here rather than in the renderer
 * because the chord that opens it is an application menu accelerator and fires in this
 * process ([ADR-0016], #38).
 */
describe('the project switcher', () => {
  it('starts closed: a window comes up over the canvas, not over a question', () => {
    const { app } = harness()

    expect(app.switcher()).toEqual({ open: false })
  })

  it('announces it opening, and answers with what it now is', () => {
    const { app, patches } = harness()

    expect(app.setSwitcher(true)).toEqual({ open: true })

    expect(app.switcher()).toEqual({ open: true })
    expect(patches).toEqual([
      { revision: 1, patch: { type: 'app.switcher', switcher: { open: true } } }
    ])
  })

  // #116: every in-app screenshot is news, even the same pane twice, so each is a patch
  // with an id of its own.
  it('announces every screenshot notice, numbering each', () => {
    const { app, patches } = harness()
    expect(app.shotNotice()).toBeNull()

    app.announceShot({ outcome: 'copied', path: '/tmp/a.png', target: 'mobile' })
    app.announceShot({ outcome: 'copied', path: '/tmp/a.png', target: 'mobile' })
    app.announceShot({ outcome: 'failed', target: 'all', message: 'no page' })

    expect(app.shotNotice()).toEqual({
      id: 3,
      outcome: 'failed',
      target: 'all',
      message: 'no page'
    })
    expect(patches.map((entry) => entry.patch)).toEqual([
      {
        type: 'app.shot',
        shot: { id: 1, outcome: 'copied', path: '/tmp/a.png', target: 'mobile' }
      },
      {
        type: 'app.shot',
        shot: { id: 2, outcome: 'copied', path: '/tmp/a.png', target: 'mobile' }
      },
      { type: 'app.shot', shot: { id: 3, outcome: 'failed', target: 'all', message: 'no page' } }
    ])
  })

  // Asking for a switcher that is already showing is what a held shortcut is, and it is
  // not a change: the list was read when it opened.
  it('says nothing when it did not move', () => {
    const { app, patches } = harness()
    app.setSwitcher(true)

    expect(app.setSwitcher(true)).toEqual({ open: true })
    expect(app.setSwitcher(false)).toEqual({ open: false })
    expect(app.setSwitcher(false)).toEqual({ open: false })

    expect(patches.map((entry) => entry.patch)).toEqual([
      { type: 'app.switcher', switcher: { open: true } },
      { type: 'app.switcher', switcher: { open: false } }
    ])
  })

  // Nothing about it is written, so an unreadable settings file — which refuses every
  // theme change — must not also cost the developer the way into another project.
  it('is not a stored setting, so settings this build will not read do not refuse it', async () => {
    const { app } = harness({
      status: 'refused',
      reason: 'newer',
      message: 'written by a newer Breakpoint'
    })
    await app.load()

    expect(app.setSwitcher(true)).toEqual({ open: true })
  })

  it('shares its sequence with the theme, so a window has one series to check', async () => {
    const { app, patches } = harness()
    await app.load()

    app.setSwitcher(true)
    await app.setTheme('light')

    expect(patches.map((entry) => ({ revision: entry.revision, type: entry.patch.type }))).toEqual([
      { revision: 1, type: 'app.switcher' },
      { revision: 2, type: 'app.theme' }
    ])
  })
})

/**
 * The Console's display floor and preserve-log ([ADR-0022], #77). The floor is held for the
 * life of the app and never stored; preserve-log is stored with the theme and panel.
 */
describe('the console', () => {
  it('hides nothing and preserves the log until told otherwise', async () => {
    const { app } = harness()
    await app.load()

    expect(app.console()).toEqual({ floor: 0, preserveLog: true })
  })

  it('restores preserve-log from the last run, but never a floor', async () => {
    const { app } = harness({
      status: 'loaded',
      settings: {
        theme: 'dark',
        panel: DEFAULT_PANEL,
        console: { preserveLog: false },
        scrollSync: true
      }
    })
    await app.load()

    expect(app.console()).toEqual({ floor: 0, preserveLog: false })
  })

  it('clears to the position it is given, announces it, and stores nothing', async () => {
    const { app, store, patches } = harness()
    await app.load()

    expect(app.clearConsole(42)).toEqual({ floor: 42, preserveLog: true })

    expect(app.console()).toEqual({ floor: 42, preserveLog: true })
    expect(store.saved).toEqual([])
    expect(patches.map(({ patch }) => patch)).toEqual([
      { type: 'app.console', console: { floor: 42, preserveLog: true } }
    ])
  })

  it('says nothing when a Clear does not move the floor', async () => {
    const { app, patches } = harness()
    await app.load()
    app.clearConsole(42)

    expect(app.clearConsole(42)).toEqual({ floor: 42, preserveLog: true })
    expect(app.clearConsole(10)).toEqual({ floor: 42, preserveLog: true })

    expect(patches).toHaveLength(1)
  })

  // Nothing is written, so an unreadable settings file does not cost the developer Clear.
  it('clears over a settings file this build will not read', async () => {
    const { app } = harness({ status: 'refused', reason: 'corrupt', message: 'not JSON' })
    await app.load()

    expect(app.clearConsole(7)).toEqual({ floor: 7, preserveLog: true })
  })

  it('leaves the floor where it is when the project navigates and the log is preserved', async () => {
    const { app, patches } = harness()
    await app.load()

    app.navigated(30)

    expect(app.console()).toEqual({ floor: 0, preserveLog: true })
    expect(patches).toEqual([])
  })

  it('moves the floor to a navigation when the log is not preserved, and nothing else', async () => {
    const { app, store, patches } = harness()
    await app.load()
    await app.setPreserveLog(false)
    store.saved.length = 0
    patches.length = 0

    app.navigated(30)

    expect(app.console()).toEqual({ floor: 30, preserveLog: false })
    expect(store.saved).toEqual([])
    expect(patches.map(({ patch }) => patch)).toEqual([
      { type: 'app.console', console: { floor: 30, preserveLog: false } }
    ])
  })

  it('keeps preserve-log with the theme and panel, and announces it', async () => {
    const { app, store, patches } = harness({
      status: 'loaded',
      settings: {
        theme: 'light',
        panel: DEFAULT_PANEL,
        console: { preserveLog: true },
        scrollSync: true
      }
    })
    await app.load()
    app.clearConsole(5)
    patches.length = 0

    expect(await app.setPreserveLog(false)).toEqual({ floor: 5, preserveLog: false })

    expect(store.saved).toEqual([
      { theme: 'light', panel: DEFAULT_PANEL, console: { preserveLog: false }, scrollSync: true }
    ])
    expect(patches.map(({ patch }) => patch)).toEqual([
      { type: 'app.console', console: { floor: 5, preserveLog: false } }
    ])
  })

  it('keeps preserve-log when the theme is saved after it', async () => {
    const { app, store } = harness()
    await app.load()
    await app.setPreserveLog(false)

    await app.setTheme('light')

    expect(store.saved.at(-1)).toEqual({
      theme: 'light',
      panel: DEFAULT_PANEL,
      console: { preserveLog: false },
      scrollSync: true
    })
  })

  it('says nothing and saves nothing when preserve-log did not change', async () => {
    const { app, store, patches } = harness()
    await app.load()

    expect(await app.setPreserveLog(true)).toEqual({ floor: 0, preserveLog: true })

    expect(store.saved).toEqual([])
    expect(patches).toEqual([])
  })

  it('refuses preserve-log over a settings file it could not read', async () => {
    const { app, store, patches } = harness({
      status: 'refused',
      reason: 'corrupt',
      message: 'the file is not JSON'
    })
    await app.load()

    await expect(app.setPreserveLog(false)).rejects.toMatchObject({
      code: 'SETTINGS_UNREADABLE'
    })
    expect(store.saved).toEqual([])
    expect(patches).toEqual([])
  })

  it('does not announce a preserve-log it could not keep', async () => {
    const { app, store, patches } = harness()
    await app.load()
    store.save = (): Promise<void> => Promise.reject(new Error('disk full'))

    await expect(app.setPreserveLog(false)).rejects.toThrow('disk full')

    expect(patches).toEqual([])
    expect(app.console()).toEqual({ floor: 0, preserveLog: true })
  })
})

describe('scroll sync', () => {
  it('is on until told otherwise', async () => {
    const { app } = harness()
    await app.load()

    expect(app.scrollSync()).toEqual({ enabled: true })
  })

  it('restores scroll sync from the last run', async () => {
    const { app } = harness({
      status: 'loaded',
      settings: {
        theme: 'dark',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: false
      }
    })
    await app.load()

    expect(app.scrollSync()).toEqual({ enabled: false })
  })

  it('keeps it with the other settings, and announces it', async () => {
    const { app, store, patches } = harness()
    await app.load()

    expect(await app.setScrollSync(false)).toEqual({ enabled: false })

    expect(store.saved).toEqual([
      {
        theme: 'system',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: false
      }
    ])
    expect(patches.map(({ patch }) => patch)).toEqual([
      { type: 'app.scrollSync', scrollSync: { enabled: false } }
    ])
  })

  it('keeps scroll sync off when another setting is saved after it', async () => {
    const { app, store } = harness()
    await app.load()
    await app.setScrollSync(false)

    await app.setPreserveLog(false)

    expect(store.saved.at(-1)).toMatchObject({ scrollSync: false })
  })

  it('says nothing and saves nothing when scroll sync did not change', async () => {
    const { app, store, patches } = harness()
    await app.load()

    expect(await app.setScrollSync(true)).toEqual({ enabled: true })

    expect(store.saved).toEqual([])
    expect(patches).toEqual([])
  })

  it('refuses scroll sync over a settings file it could not read', async () => {
    const { app, store } = harness({ status: 'refused', reason: 'corrupt', message: 'not JSON' })
    await app.load()

    await expect(app.setScrollSync(false)).rejects.toMatchObject({
      code: 'SETTINGS_UNREADABLE'
    })
    expect(store.saved).toEqual([])
  })

  it('does not announce a scroll sync it could not keep', async () => {
    const { app, store, patches } = harness()
    await app.load()
    store.save = (): Promise<void> => Promise.reject(new Error('disk full'))

    await expect(app.setScrollSync(false)).rejects.toThrow('disk full')

    expect(patches).toEqual([])
    expect(app.scrollSync()).toEqual({ enabled: true })
  })
})
