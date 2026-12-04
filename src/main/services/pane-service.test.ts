import { DEFAULT_PANEL } from '../../shared/panel'
import { DEFAULT_CONSOLE_DISPLAY } from '../../shared/console-floor'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmulationChanges, EmulationResult } from '../../shared/emulation'
import { EventLog, type ConsoleEntryBody } from '../../shared/event-log'
import { initialPaneStatus } from '../../shared/panes'
import { createProject, type Pane, type StoredProject } from '../../shared/project'
import { applyPatch, type RevisionedPatch } from '../../shared/state'
import type { FetchText, IsFile } from '../../shared/resolution'
import type { PaneListing } from '../../shared/routes'
import { StateFeed } from '../state-feed'
import {
  EVALUATION_TIMEOUT_MS,
  fetchTextWith,
  isFileOnDisk,
  MAX_FETCHED_BYTES,
  MAX_HELD_PER_PANE,
  PaneService,
  type Evaluator,
  type LiveHandles
} from './pane-service'
import { PresetService } from './preset-service'
import { PresetStore } from './preset-store'
import { ProjectService } from './project-service'
import { ProjectStore } from './project-store'

let root: string
let shop: string
let store: ProjectStore
let log: EventLog
let patches: RevisionedPatch[]
let panes: PaneService
let projects: ProjectService
let presetStore: PresetStore
let presetService: PresetService
/** What the pane service asks the disk: the real one, unless a test holds it. */
let isFile: IsFile

/** A listing back as the pane it describes, so it can be compared with a stored one. */
function paneOf(listing: PaneListing): Pane {
  const pane: Record<string, unknown> = { ...listing }
  delete pane.status
  return pane as unknown as Pane
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'bp-pane-test-')))
  shop = join(root, 'shop')
  await mkdir(shop)
  store = new ProjectStore(join(root, 'projects'))
  presetStore = new PresetStore(join(root, 'presets.json'))
  presetService = new PresetService(presetStore)
  const feed = new StateFeed()
  patches = []
  feed.subscribe((patch) => {
    patches.push(patch)
  })
  log = new EventLog()
  isFile = isFileOnDisk
  panes = new PaneService(
    feed,
    log,
    {
      updatePane: (pane, changes) => projects.updatePane(pane, changes),
      addPane: (creation) => projects.addPane(creation),
      removePane: (pane) => projects.removePane(pane),
      rotatePane: (pane) => projects.rotatePane(pane)
    },
    (absolute) => isFile(absolute)
  )
  projects = new ProjectService(
    store,
    feed,
    log,
    panes,
    presetService,
    { list: () => ({ trusted: [], waiting: [] }) },
    {
      theme: () => ({ preference: 'system', system: 'dark', active: 'dark' }),
      switcher: () => ({ open: false }),
      panel: () => DEFAULT_PANEL,
      console: () => DEFAULT_CONSOLE_DISPLAY,
      scrollSync: () => ({ enabled: true }),
      shotNotice: () => null,
      navigated: () => {}
    }
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

interface SaveGate {
  started: Promise<void>
  release(): void
}

function holdNextSave(): SaveGate {
  let release: () => void = (): void => {
    throw new Error('save has not been held')
  }
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const save = store.save.bind(store)
  const started = new Promise<void>((resolve) => {
    vi.spyOn(store, 'save').mockImplementationOnce(
      async (project: StoredProject): Promise<void> => {
        resolve()
        await held
        await save(project)
      }
    )
  })
  return { started, release }
}

async function openShop(): Promise<Pane[]> {
  const { project } = await projects.open(shop)
  patches = []
  return project!.panes
}

describe('setting a pane’s emulation', () => {
  it('changes the pane, keeps it across a reopen, and tells the window', async () => {
    const [mobile, tablet] = await openShop()

    const { pane } = await panes.setEmulation({ pane: tablet.id, colorScheme: 'dark' })

    expect(pane).toMatchObject({ id: tablet.id, colorScheme: 'dark', width: tablet.width })
    expect(panes.paneFor(tablet.id)?.colorScheme).toBe('dark')
    expect(projects.snapshot().project?.panes[1].colorScheme).toBe('dark')
    expect(patches.map(({ patch }) => patch)).toEqual([
      { type: 'pane.changed', pane: { ...tablet, colorScheme: 'dark' } }
    ])

    const stored = await store.load(projects.snapshot().project!.repoPath!)
    expect(stored.status === 'loaded' && stored.project.panes.map((p) => p.colorScheme)).toEqual([
      mobile.colorScheme,
      'dark',
      'system'
    ])
  })

  it('records the change against the pane', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    await panes.setEmulation({ pane: mobile.id, dpr: 2, mobile: false })

    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        pane: mobile.id,
        type: 'pane.emulationChanged',
        changes: { dpr: 2, mobile: false }
      })
    ])
  })

  it('does nothing, and says nothing, when the values are the ones the pane already has', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    const { pane } = await panes.setEmulation({ pane: mobile.id, colorScheme: mobile.colorScheme })

    expect(pane).toMatchObject(mobile)
    expect(patches).toEqual([])
    expect(log.read({ since: cursor }).entries).toEqual([])
  })

  it('refuses a pane the open project does not have', async () => {
    await openShop()
    const { cursor } = projects.snapshot()

    await expect(panes.setEmulation({ pane: 'ghost', colorScheme: 'dark' })).rejects.toMatchObject({
      code: 'PANE_NOT_FOUND'
    })
    await expect(
      panes.setEmulation({ pane: 'constructor', colorScheme: 'dark' })
    ).rejects.toMatchObject({ code: 'PANE_NOT_FOUND' })
    expect(patches).toEqual([])
    expect(log.read({ since: cursor }).entries).toEqual([])
  })

  it('leaves disk, state and announcements untouched when saving fails, then accepts another update', async () => {
    const [mobile] = await openShop()
    const before = projects.snapshot()
    const stored = await store.load(shop)
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'))

    await expect(panes.setEmulation({ pane: mobile.id, dpr: 2 })).rejects.toThrow('disk full')

    expect(projects.snapshot()).toEqual(before)
    expect(await store.load(shop)).toEqual(stored)
    expect(patches).toEqual([])
    expect(log.read({ since: before.cursor }).entries).toEqual([])

    await panes.setEmulation({ pane: mobile.id, colorScheme: 'dark' })
    expect(panes.paneFor(mobile.id)).toEqual({ ...mobile, colorScheme: 'dark' })
    const reopened = await projects.open(shop)
    expect(reopened.project?.panes[0]).toEqual({ ...mobile, colorScheme: 'dark' })
  })

  it('keeps the previous snapshot while saving and merges concurrent settings in arrival order', async () => {
    const [mobile] = await openShop()
    const before = projects.snapshot()
    const stored = await store.load(shop)
    const gate = holdNextSave()
    const first = panes.setEmulation({ pane: mobile.id, dpr: 2 })
    const second = panes.setEmulation({ pane: mobile.id, colorScheme: 'dark' })
    await gate.started

    expect(projects.snapshot()).toEqual(before)
    expect(await store.load(shop)).toEqual(stored)
    expect(patches).toEqual([])
    expect(store.save).toHaveBeenCalledTimes(1)

    gate.release()
    const [one, two] = await Promise.all([first, second])
    expect(one.pane).toMatchObject({ dpr: 2, colorScheme: 'system' })
    expect(two.pane).toMatchObject({ dpr: 2, colorScheme: 'dark' })
    expect(patches.map(({ patch }) => patch)).toEqual([
      { type: 'pane.changed', pane: { ...mobile, dpr: 2 } },
      { type: 'pane.changed', pane: { ...mobile, dpr: 2, colorScheme: 'dark' } }
    ])
    expect((await projects.open(shop)).project?.panes[0]).toEqual({
      ...mobile,
      dpr: 2,
      colorScheme: 'dark'
    })
  })

  it('saves an earlier update before switching projects and rejects a later update for the old pane', async () => {
    const [mobile] = await openShop()
    const other = join(root, 'other')
    await mkdir(other)
    const gate = holdNextSave()
    const changed = panes.setEmulation({ pane: mobile.id, dpr: 2 })
    const opened = projects.open(other)
    const obsolete = expect(
      panes.setEmulation({ pane: mobile.id, colorScheme: 'dark' })
    ).rejects.toMatchObject({ code: 'PANE_NOT_FOUND' })
    await gate.started
    expect(projects.snapshot().project?.repoPath).toBe(shop)

    gate.release()
    await changed
    const next = await opened
    await obsolete
    expect(projects.snapshot().project).toEqual(next.project)
    expect(patches.map(({ patch }) => patch.type)).toEqual(['pane.changed', 'project.opened'])
    expect((await projects.open(shop)).project?.panes[0]).toEqual({ ...mobile, dpr: 2 })
  })

  it('applies a setting queued behind an open to the newly opened project', async () => {
    await openShop()
    const stored = await store.load(shop)
    const other = join(root, 'other')
    await mkdir(other)
    const otherProject = createProject(other)
    await store.save(otherProject)
    const opened = projects.open(other)
    const changed = panes.setEmulation({ pane: otherProject.panes[0].id, dpr: 2 })
    await opened
    expect((await changed).pane.dpr).toBe(2)
    expect(await store.load(shop)).toEqual(stored)
    expect((await projects.open(other)).project?.panes[0].dpr).toBe(2)
  })
})

describe('adding a pane', () => {
  it('resolves the preset into the pane’s own values, appends it and keeps it', async () => {
    const before = await openShop()
    const { cursor } = projects.snapshot()

    const { pane, index } = await panes.add({ preset: 'laptop' })

    expect(index).toBe(before.length)
    expect(pane).toMatchObject({
      name: 'Laptop',
      width: 1280,
      height: 800,
      dpr: 2,
      mobile: false,
      touch: false,
      userAgent: null,
      colorScheme: 'system',
      preset: 'laptop',
      session: 'default'
    })
    expect(pane.status).toEqual(initialPaneStatus())
    expect(projects.snapshot().project?.panes.map((candidate) => candidate.id)).toEqual([
      ...before.map((candidate) => candidate.id),
      pane.id
    ])

    const reopened = await projects.open(shop)
    expect(reopened.project?.panes.at(-1)).toEqual(paneOf(pane))
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        pane: pane.id,
        type: 'pane.added',
        width: 1280,
        height: 800,
        preset: 'laptop'
      })
    ])
  })

  it('announces the pane so the renderer projects the same set', async () => {
    const before = projects.snapshot()
    await openShop()
    const opened = projects.snapshot()

    const { pane, index } = await panes.add({ preset: 'mobileS' })

    expect(patches.map(({ patch }) => patch)).toEqual([
      { type: 'pane.added', pane: paneOf(pane), index }
    ])
    const projected = patches.reduce(applyPatch, { ...opened, revision: before.revision })
    expect(projected.project).toEqual(projects.snapshot().project)
    expect(projected.panes).toEqual(projects.snapshot().panes)
  })

  it('adds a pane at a size the developer typed, belonging to no preset', async () => {
    await openShop()

    const { pane } = await panes.add({ width: 1024, height: 768 })

    expect(pane).toMatchObject({
      name: '1024×768',
      width: 1024,
      height: 768,
      dpr: 1,
      mobile: false,
      touch: false,
      preset: null
    })
  })

  /** [ADR-0011]: a preset is consulted at creation time and never again. */
  it('follows a preset edited between two adds, and leaves the pane already saved alone', async () => {
    await openShop()
    const first = await panes.add({ preset: 'laptop' })

    const { presets } = await presetService.list()
    await presetStore.save(
      presets.map((preset) => (preset.id === 'laptop' ? { ...preset, width: 1366 } : preset))
    )
    const second = await panes.add({ preset: 'laptop' })

    expect(second.pane.width).toBe(1366)
    expect(panes.paneFor(first.pane.id)?.width).toBe(1280)
    const reopened = await projects.open(shop)
    expect(reopened.project?.panes.map((pane) => pane.width)).toEqual([390, 820, 1440, 1280, 1366])
  })

  it('refuses a preset that is not in the file, changing nothing', async () => {
    await openShop()
    const before = projects.snapshot()

    await expect(panes.add({ preset: 'watch' })).rejects.toMatchObject({
      code: 'PRESET_NOT_FOUND'
    })
    expect(projects.snapshot()).toEqual(before)
    expect(patches).toEqual([])
  })

  it('refuses to add to nothing when no project is open', async () => {
    await expect(panes.add({ preset: 'laptop' })).rejects.toMatchObject({
      code: 'PANE_NOT_FOUND'
    })
  })

  it('finishes an add before an open requested after it, so the pane stays with its project', async () => {
    await openShop()
    const other = join(root, 'other')
    await mkdir(other)

    const adding = panes.add({ width: 1024, height: 768 })
    const opening = projects.open(other)
    const [{ pane }, opened] = await Promise.all([adding, opening])

    expect(opened.project?.repoPath).toBe(other)
    expect(opened.project?.panes.some((candidate) => candidate.id === pane.id)).toBe(false)
    expect((await projects.open(shop)).project?.panes.at(-1)?.id).toBe(pane.id)
  })
})

describe('removing a pane', () => {
  it('leaves the rest untouched, forgets what was observed of it, and survives a reopen', async () => {
    const [mobile, tablet, desktop] = await openShop()
    panes.emulated(tablet.id, [{ capability: 'viewport', ok: false, message: 'refused' }])
    const { cursor } = projects.snapshot()
    patches = []

    const removed = await panes.remove(mobile.id)

    expect(removed.pane).toEqual(mobile)
    expect(projects.snapshot().project?.panes).toEqual([tablet, desktop])
    expect(Object.keys(projects.snapshot().panes)).toEqual([tablet.id, desktop.id])
    expect(panes.statuses()[tablet.id].degraded).toEqual([
      { cause: 'viewport', message: 'refused' }
    ])
    expect(patches.map(({ patch }) => patch)).toEqual([{ type: 'pane.removed', pane: mobile.id }])
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({ pane: mobile.id, type: 'pane.removed' })
    ])

    const reopened = await projects.open(shop)
    expect(reopened.project?.panes).toEqual([tablet, desktop])
  })

  it('lets the last pane go, which is a project with an empty canvas', async () => {
    const opened = await openShop()
    for (const pane of opened) await panes.remove(pane.id)

    expect(projects.snapshot().project?.panes).toEqual([])
    expect((await projects.open(shop)).project?.panes).toEqual([])
  })

  it('refuses a pane the open project does not have, changing nothing', async () => {
    await openShop()
    const before = projects.snapshot()

    await expect(panes.remove('ghost')).rejects.toMatchObject({ code: 'PANE_NOT_FOUND' })
    expect(projects.snapshot()).toEqual(before)
    expect(patches).toEqual([])
  })
})

describe('resizing and rotating a pane', () => {
  it('takes exact dimensions, keeps them, and marks the viewport override pending', async () => {
    const [mobile] = await openShop()
    panes.emulated(mobile.id, [
      { capability: 'viewport', ok: true },
      { capability: 'colorScheme', ok: true }
    ])
    const { cursor } = projects.snapshot()

    const { pane } = await panes.resize({ pane: mobile.id, width: 412, height: 915 })

    expect(pane).toMatchObject({ width: 412, height: 915, preset: 'mobile' })
    expect(pane.status.emulation).toMatchObject({ viewport: 'pending', colorScheme: 'applied' })
    expect((await projects.open(shop)).project?.panes[0]).toMatchObject({
      width: 412,
      height: 915
    })
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({ pane: mobile.id, type: 'pane.resized', width: 412, height: 915 })
    ])
  })

  it('takes one dimension on its own, leaving the other as it is', async () => {
    const [mobile] = await openShop()

    const { pane } = await panes.resize({ pane: mobile.id, width: 412 })

    expect(pane).toMatchObject({ width: 412, height: mobile.height })
  })

  it('swaps the dimensions when rotated, and twice is where it started', async () => {
    const [mobile] = await openShop()

    const landscape = await panes.rotate(mobile.id)
    expect(landscape.pane).toMatchObject({ width: 844, height: 390 })

    const portrait = await panes.rotate(mobile.id)
    expect(portrait.pane).toMatchObject({ width: mobile.width, height: mobile.height })
  })

  it('rotates the pane as it is when its turn comes, not as it was when asked', async () => {
    const [mobile] = await openShop()

    const [, rotated] = await Promise.all([
      panes.resize({ pane: mobile.id, width: 300, height: 600 }),
      panes.rotate(mobile.id)
    ])

    expect(rotated.pane).toMatchObject({ width: 600, height: 300 })
  })

  it('says and does nothing when the dimensions are the ones the pane already has', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    const { pane } = await panes.resize({
      pane: mobile.id,
      width: mobile.width,
      height: mobile.height
    })

    expect(paneOf(pane)).toEqual(mobile)
    expect(patches).toEqual([])
    expect(log.read({ since: cursor }).entries).toEqual([])
  })

  it('refuses a pane the open project does not have', async () => {
    await openShop()
    await expect(panes.resize({ pane: 'ghost', width: 300, height: 600 })).rejects.toMatchObject({
      code: 'PANE_NOT_FOUND'
    })
    await expect(panes.rotate('ghost')).rejects.toMatchObject({ code: 'PANE_NOT_FOUND' })
    expect(patches).toEqual([])
  })
})

describe('reporting what emulation applied', () => {
  const applied: EmulationResult[] = [
    { capability: 'viewport', ok: true },
    { capability: 'userAgent', ok: true },
    { capability: 'touch', ok: true },
    { capability: 'colorScheme', ok: true }
  ]
  const refused: EmulationResult[] = [
    ...applied.slice(0, 3),
    { capability: 'colorScheme', ok: false, message: 'Invalid feature' }
  ]

  const settings: EmulationChanges[] = [
    { colorScheme: 'dark' },
    { dpr: 2 },
    { mobile: false },
    { touch: false },
    { dpr: 2, mobile: false, touch: false, colorScheme: 'light' }
  ]

  it.each(settings)(
    'invalidates only affected capabilities for %j and keeps the renderer in sync',
    async (changes: EmulationChanges) => {
      const [mobile] = await openShop()
      panes.emulated(mobile.id, applied)
      const before = projects.snapshot()
      patches = []

      const { pane } = await panes.setEmulation({ pane: mobile.id, ...changes })
      const expected = {
        viewport: changes.dpr !== undefined || changes.mobile !== undefined ? 'pending' : 'applied',
        userAgent: changes.mobile !== undefined ? 'pending' : 'applied',
        touch: changes.touch !== undefined ? 'pending' : 'applied',
        colorScheme: changes.colorScheme !== undefined ? 'pending' : 'applied'
      }
      expect(pane.status.emulation).toEqual(expected)
      expect(patches.map(({ patch }) => patch.type)).toEqual(['pane.status', 'pane.changed'])
      const projected = patches.reduce(applyPatch, before)
      expect(projected.panes).toEqual(projects.snapshot().panes)
      expect(projected.project).toEqual(projects.snapshot().project)

      panes.emulated(mobile.id, applied)
      expect(patches.at(-1)?.patch).toMatchObject({
        type: 'pane.status',
        pane: mobile.id,
        status: {
          emulation: {
            viewport: 'applied',
            userAgent: 'applied',
            touch: 'applied',
            colorScheme: 'applied'
          }
        }
      })
    }
  )

  it('keeps a previous failure visible while a changed setting is pending and records recovery', async () => {
    const [mobile] = await openShop()
    panes.emulated(mobile.id, refused)
    const { cursor } = projects.snapshot()

    const { pane } = await panes.setEmulation({ pane: mobile.id, colorScheme: 'light' })
    expect(pane.status.emulation.colorScheme).toBe('pending')
    expect(pane.status.degraded).toEqual([{ cause: 'colorScheme', message: 'Invalid feature' }])

    panes.emulated(mobile.id, applied)
    expect(panes.statuses()[mobile.id].degraded).toEqual([])
    expect(log.read({ since: cursor }).entries.map((entry) => entry.type)).toEqual([
      'pane.emulationChanged',
      'pane.emulationRecovered'
    ])
  })

  it('marks every capability applied without writing an entry', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    panes.emulated(mobile.id, applied)

    expect(panes.statuses()[mobile.id].emulation).toEqual({
      viewport: 'applied',
      userAgent: 'applied',
      touch: 'applied',
      colorScheme: 'applied'
    })
    expect(log.read({ since: cursor }).entries).toEqual([])
  })

  it('degrades the one refused capability, records why once, and records its recovery', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    panes.emulated(mobile.id, refused)
    // Reapplied on navigation and refused again: nothing new to say.
    panes.emulated(mobile.id, refused)

    expect(panes.statuses()[mobile.id].degraded).toEqual([
      { cause: 'colorScheme', message: 'Invalid feature' }
    ])
    expect(panes.statuses()[mobile.id].emulation.viewport).toBe('applied')

    panes.emulated(mobile.id, applied)

    expect(panes.statuses()[mobile.id].degraded).toEqual([])
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        pane: mobile.id,
        type: 'pane.emulationFailed',
        capability: 'colorScheme',
        message: 'Invalid feature'
      }),
      expect.objectContaining({
        pane: mobile.id,
        type: 'pane.emulationRecovered',
        capability: 'colorScheme'
      })
    ])
    expect(patches.map(({ patch }) => patch.type)).toEqual(['pane.status', 'pane.status'])
  })
})

describe('following a pane’s page', () => {
  it('records the load and announces it, so a waiting caller can see the pane arrive', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    panes.loading(mobile.id)
    panes.loaded(mobile.id, 'http://localhost:3000/')

    expect(panes.statuses()[mobile.id].load).toBe('loaded')
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        pane: mobile.id,
        type: 'pane.loaded',
        url: 'http://localhost:3000/'
      })
    ])
    expect(patches.map(({ patch }) => patch.type)).toEqual(['pane.status'])
  })

  it('puts a pane that has been sent somewhere else back to loading', async () => {
    const [mobile] = await openShop()
    panes.loaded(mobile.id, 'http://localhost:3000/')

    panes.loading(mobile.id)

    expect(panes.statuses()[mobile.id].load).toBe('pending')
  })

  it('writes no entry for a load starting: the log says where a pane got to, not that it set off', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    panes.loading(mobile.id)

    expect(log.read({ since: cursor }).entries).toEqual([])
  })

  it('leaves a pane it does not have alone', async () => {
    await openShop()
    const { cursor } = projects.snapshot()

    panes.loading('ghost')

    expect(log.read({ since: cursor }).entries).toEqual([])
    expect(patches).toEqual([])
  })
})

describe('counting a pane’s errors', () => {
  it('counts a load that failed, announces it, and keeps the pane out of degraded', async () => {
    const [mobile] = await openShop()

    panes.loadFailed({
      pane: mobile.id,
      url: 'http://localhost:3000/',
      code: -102,
      message: 'ERR_CONNECTION_REFUSED'
    })

    expect(panes.statuses()[mobile.id].errors).toBe(1)
    // The page never arrived, so the pane is not waiting for it any more either.
    expect(panes.statuses()[mobile.id].load).toBe('failed')
    // A dev server that is down is not an instrument that failed.
    expect(panes.statuses()[mobile.id].degraded).toEqual([])
    expect(patches.map(({ patch }) => patch.type)).toEqual(['pane.status'])
  })

  it('starts the count again for a new guest, because the errors were the old one’s', async () => {
    const [mobile] = await openShop()

    panes.loadFailed({ pane: mobile.id, url: 'http://x/', code: -102, message: 'refused' })
    expect(panes.statuses()[mobile.id].errors).toBe(1)

    panes.guestCreated(mobile.id, 'http://x/')
    expect(panes.statuses()[mobile.id].errors).toBe(0)
  })

  it('starts the count again when its guest goes, since no page is left to count for', async () => {
    const [mobile] = await openShop()

    panes.loadFailed({ pane: mobile.id, url: 'http://x/', code: -102, message: 'refused' })
    panes.guestDestroyed({ pane: mobile.id, current: true })

    expect(panes.statuses()[mobile.id].errors).toBe(0)
  })

  it('keeps the new guest’s count when the guest it replaced goes afterwards', async () => {
    const [mobile] = await openShop()

    panes.guestCreated(mobile.id, 'http://x/')
    panes.loadFailed({ pane: mobile.id, url: 'http://x/', code: -102, message: 'refused' })
    panes.guestDestroyed({ pane: mobile.id, current: false })

    expect(panes.statuses()[mobile.id].errors).toBe(1)
  })
})

describe("hearing a pane's console", () => {
  const ORIGIN = 'http://localhost:5173'
  const PAGE = `${ORIGIN}/checkout`
  /** A network that answers nothing: only the arithmetic can resolve anything. */
  const offline: FetchText = () => Promise.resolve(null)

  function thrownFrom(...urls: string[]): ConsoleEntryBody {
    const stack = urls.map((url) => ({
      function: 'render',
      url,
      line: 4,
      column: 11,
      resolution: 'failed' as const,
      path: null
    }))
    return {
      type: 'console.exception',
      rejection: false,
      text: 'Uncaught TypeError: nope',
      error: 'TypeError: nope',
      objects: [],
      location: { url: urls[0], line: 4, column: 11, resolution: 'failed', path: null },
      stack
    }
  }

  function gate(): { wait: Promise<void>; open(): void } {
    let open = (): void => {}
    const wait = new Promise<void>((resolve) => {
      open = resolve
    })
    return { wait, open }
  }

  const message = {
    type: 'console.message',
    level: 'error',
    source: 'console',
    text: 'boom',
    args: ['boom'],
    objects: [],
    url: null,
    location: null,
    stack: []
  } as const

  it('moves no snapshot revision per entry: entries reach the window on their own channel', async () => {
    const [mobile] = await openShop()
    const { revision } = projects.snapshot()

    for (let n = 0; n < 200; n += 1) {
      await panes.console(
        mobile.id,
        { ...message, level: 'log', text: `entry ${n}` },
        PAGE,
        offline
      )
    }

    expect(patches).toEqual([])
    expect(projects.snapshot().revision).toBe(revision)
  })

  it('records what the page said against the pane', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    await panes.console(mobile.id, message, PAGE, offline)

    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({ ...message, pane: mobile.id })
    ])
  })

  it('resolves a script the dev server served from the repo before it appends', async () => {
    const [mobile] = await openShop()
    await mkdir(join(shop, 'src'))
    await writeFile(join(shop, 'src', 'App.tsx'), 'export {}\n')
    const { cursor } = projects.snapshot()

    await panes.console(
      mobile.id,
      thrownFrom(`${ORIGIN}/src/App.tsx?t=1`, 'http://localhost:1/x.js'),
      PAGE,
      offline
    )

    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        location: expect.objectContaining({ resolution: 'resolved', path: 'src/App.tsx' }),
        stack: [
          expect.objectContaining({ resolution: 'resolved', path: 'src/App.tsx', line: 4 }),
          expect.objectContaining({
            resolution: 'failed',
            path: null,
            url: 'http://localhost:1/x.js'
          })
        ]
      })
    ])
  })

  it('resolves a bundle through its map, fetched the way it was given', async () => {
    const [mobile] = await openShop()
    await mkdir(join(shop, 'src'))
    await writeFile(join(shop, 'src', 'checkout.js'), 'export {}\n')
    const { cursor } = projects.snapshot()
    const bundle = `${ORIGIN}/assets/index-4f2a.js`
    const routes: Record<string, string> = {
      [bundle]: 'x()\n//# sourceMappingURL=index-4f2a.js.map\n',
      // Its one segment says line 1, column 1 of the bundle is line 1, column 1 of the source.
      [`${bundle}.map`]: JSON.stringify({
        version: 3,
        sources: ['../src/checkout.js'],
        names: [],
        mappings: 'AAAA'
      })
    }
    const fetch = vi.fn<FetchText>((url) =>
      Promise.resolve(url in routes ? { text: routes[url], header: () => null } : null)
    )

    await panes.console(
      mobile.id,
      {
        ...thrownFrom(bundle),
        location: null,
        stack: [
          {
            function: 'x',
            url: bundle,
            line: 1,
            column: 1,
            resolution: 'failed',
            path: null
          }
        ]
      },
      PAGE,
      fetch
    )

    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        stack: [
          {
            function: 'x',
            url: bundle,
            line: 1,
            column: 1,
            resolution: 'resolved',
            path: 'src/checkout.js'
          }
        ]
      })
    ])
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([bundle, `${bundle}.map`])
  })

  it('appends as reported, and flagged, where the path names no file in the repo', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()
    const body = thrownFrom(`${ORIGIN}/src/App.tsx`)

    await panes.console(mobile.id, body, PAGE, offline)

    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({ ...body, pane: mobile.id })
    ])
  })

  it('appends in the order it heard, however long each took to resolve', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()
    const slow = gate()
    isFile = (absolute) =>
      absolute.endsWith('slow.ts') ? slow.wait.then(() => true) : Promise.resolve(true)

    const first = panes.console(mobile.id, thrownFrom(`${ORIGIN}/src/slow.ts`), PAGE, offline)
    const second = panes.console(mobile.id, message, PAGE, offline)
    // Well inside the timeout: the second had nothing to resolve, and still waits.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(log.read({ since: cursor }).entries).toEqual([])
    slow.open()
    await Promise.all([first, second])

    expect(log.read({ since: cursor }).entries.map((entry) => entry.type)).toEqual([
      'console.exception',
      'console.message'
    ])
  })

  it('keeps what a pane said just before it went, ahead of its going', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()
    const slow = gate()
    isFile = () => slow.wait.then(() => true)

    const heard = panes.console(mobile.id, thrownFrom(`${ORIGIN}/src/App.tsx`), PAGE, offline)
    await panes.remove(mobile.id)
    slow.open()
    await heard
    await vi.waitFor(() => expect(log.read({ since: cursor }).entries).toHaveLength(2))

    expect(log.read({ since: cursor }).entries.map((entry) => entry.type)).toEqual([
      'console.exception',
      'pane.removed'
    ])
  })

  it('never lets what happened to a pane overtake what its page said first', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()
    const slow = gate()
    isFile = () => slow.wait.then(() => true)

    const heard = panes.console(mobile.id, thrownFrom(`${ORIGIN}/src/App.tsx`), PAGE, offline)
    panes.detached(mobile.id, 'target closed')
    // The pane's status does not wait on the log: only the order entries are written in does.
    expect(panes.statuses()[mobile.id].attachment).toBe('failed')
    expect(log.read({ since: cursor }).entries).toEqual([])
    slow.open()
    await heard
    await vi.waitFor(() => expect(log.read({ since: cursor }).entries).toHaveLength(2))

    expect(log.read({ since: cursor }).entries.map((entry) => entry.type)).toEqual([
      'console.exception',
      'pane.detached'
    ])
    // Once nothing is resolving, the log is written at once again.
    panes.consoleFailed(mobile.id, 'Log.enable: refused')
    expect(log.read({ since: cursor }).entries).toHaveLength(3)
  })

  it('records and degrades a pane whose attachment will not carry its console', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    panes.consoleFailed(mobile.id, 'Log.enable: refused')

    expect(panes.statuses()[mobile.id].degraded).toEqual([
      { cause: 'console', message: 'Log.enable: refused' }
    ])
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        pane: mobile.id,
        type: 'pane.consoleFailed',
        message: 'Log.enable: refused'
      })
    ])
  })

  it('degrades a pane whose scroll script never reported in, once, and recovers it', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    panes.scrollFailed(mobile.id, 'no install report')
    panes.scrollFailed(mobile.id, 'no install report')

    expect(panes.statuses()[mobile.id].degraded).toEqual([
      { cause: 'scroll', message: 'no install report' }
    ])
    panes.scrollInstalled(mobile.id)
    // Installing on a pane that was never degraded says nothing.
    panes.scrollInstalled(mobile.id)

    expect(panes.statuses()[mobile.id].degraded).toEqual([])
    expect(log.read({ since: cursor }).entries.map((entry) => entry.type)).toEqual([
      'pane.scrollFailed',
      'pane.scrollRecovered'
    ])
  })

  it('records and degrades a pane whose live attachment ended', async () => {
    const [mobile] = await openShop()
    const { cursor } = projects.snapshot()

    panes.detached(mobile.id, 'replaced with devtools')

    expect(panes.statuses()[mobile.id]).toMatchObject({
      attachment: 'failed',
      degraded: [{ cause: 'attachment', message: 'debugger detached: replaced with devtools' }]
    })
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({
        pane: mobile.id,
        type: 'pane.detached',
        reason: 'replaced with devtools'
      })
    ])
  })

  it('counts an exception, a rejection and anything said at error level against the pane', async () => {
    const [mobile, tablet] = await openShop()
    const warning = { ...message, level: 'warn' } as const
    const browser = { ...message, source: 'network', url: `${ORIGIN}/data.json` } as const
    const rejected: ConsoleEntryBody = {
      type: 'console.exception',
      rejection: true,
      text: 'Uncaught (in promise) Error: nobody caught this',
      error: 'Error: nobody caught this',
      objects: [],
      location: null,
      stack: []
    }

    await panes.console(mobile.id, thrownFrom(`${ORIGIN}/x.js`), PAGE, offline)
    await panes.console(mobile.id, rejected, PAGE, offline)
    await panes.console(mobile.id, message, PAGE, offline)
    await panes.console(mobile.id, browser, PAGE, offline)
    await panes.console(mobile.id, warning, PAGE, offline)

    expect(panes.statuses()[mobile.id].errors).toBe(4)
    // An error in one pane is that pane's alone.
    expect(panes.statuses()[tablet.id].errors).toBe(0)
    expect(patches.map(({ patch }) => patch)).toEqual(
      [1, 2, 3, 4].map((errors) =>
        expect.objectContaining({
          type: 'pane.status',
          pane: mobile.id,
          status: expect.objectContaining({ errors })
        })
      )
    )
  })

  it('counts an error when it is heard, not when its location has been resolved', async () => {
    const [mobile] = await openShop()
    const slow = gate()
    isFile = () => slow.wait.then(() => true)

    const heard = panes.console(mobile.id, thrownFrom(`${ORIGIN}/src/App.tsx`), PAGE, offline)
    expect(panes.statuses()[mobile.id].errors).toBe(1)
    // The page it was heard on is gone before its entry is written, and so is its error.
    panes.pageReplaced(mobile.id)
    slow.open()
    await heard

    expect(panes.statuses()[mobile.id].errors).toBe(0)
  })

  it('starts one pane’s count again when its page is replaced, and leaves every other pane’s alone', async () => {
    const [mobile, tablet] = await openShop()
    await panes.console(mobile.id, message, PAGE, offline)
    await panes.console(tablet.id, message, PAGE, offline)

    panes.pageReplaced(mobile.id)

    expect(panes.statuses()[mobile.id].errors).toBe(0)
    expect(panes.statuses()[tablet.id].errors).toBe(1)
  })

  it('keeps the count through pane changes and window-only view actions', async () => {
    const [mobile] = await openShop()
    await panes.console(mobile.id, message, PAGE, offline)

    await panes.resize({ pane: mobile.id, width: 400, height: 800 })
    await panes.rotate(mobile.id)
    await panes.setEmulation({ pane: mobile.id, colorScheme: 'dark' })
    panes.reportGeometry({
      pane: mobile.id,
      expected: { width: 800, height: 400 },
      measured: { width: 800, height: 150 }
    })
    // A frame inside the page loading, which is not the pane going anywhere.
    panes.loading(mobile.id)
    panes.loaded(mobile.id, PAGE)
    await projects.setLayout({ layout: 'focus', focusedPane: mobile.id })
    await projects.setZoom(50)

    expect(panes.statuses()[mobile.id].errors).toBe(1)
  })

  const rejected: ConsoleEntryBody = {
    type: 'console.exception',
    rejection: true,
    text: 'Uncaught (in promise) Error: later',
    error: 'Error: later',
    objects: [],
    location: null,
    stack: []
  }

  it('gives an unhandled rejection back when the page handles it, and keeps its entry', async () => {
    const [mobile, tablet] = await openShop()
    const { cursor } = projects.snapshot()
    await panes.console(mobile.id, message, PAGE, offline)
    const mobileEntry = panes.console(mobile.id, rejected, PAGE, offline, null, 1)
    const tabletEntry = panes.console(tablet.id, rejected, PAGE, offline, null, 1)
    expect(panes.statuses()[mobile.id].errors).toBe(2)

    panes.exceptionRevoked(mobile.id, 1)

    expect(panes.statuses()[mobile.id].errors).toBe(1)
    // A revocation is the page's that threw it: an id in another pane is another rejection.
    expect(panes.statuses()[tablet.id].errors).toBe(1)
    await Promise.all([mobileEntry, tabletEntry])
    expect(panes.statuses()[mobile.id].errors).toBe(1)
    expect(log.read({ since: cursor }).entries).toEqual([
      expect.objectContaining({ pane: mobile.id, type: 'console.message' }),
      expect.objectContaining({ pane: mobile.id, ...rejected }),
      expect.objectContaining({ pane: tablet.id, ...rejected })
    ])
  })

  it('gives back only a rejection the count still holds, and only once', async () => {
    const [mobile] = await openShop()
    await panes.console(mobile.id, rejected, PAGE, offline, null, 1)
    // An uncaught exception cannot be handled later, whatever its id.
    await panes.console(mobile.id, thrownFrom(`${ORIGIN}/src/App.tsx`), PAGE, offline, null, 2)

    panes.exceptionRevoked(mobile.id, 1)
    panes.exceptionRevoked(mobile.id, 1)
    panes.exceptionRevoked(mobile.id, 2)
    panes.exceptionRevoked(mobile.id, 3)

    expect(panes.statuses()[mobile.id].errors).toBe(1)
  })

  it('keeps a load failure when a rejection from before the failure is revoked', async () => {
    const [mobile] = await openShop()
    await panes.console(mobile.id, rejected, PAGE, offline, null, 1)
    panes.loadFailed({ pane: mobile.id, url: PAGE, code: -102, message: 'connection refused' })
    panes.exceptionRevoked(mobile.id, 1)
    expect(panes.statuses()[mobile.id].errors).toBe(1)
  })

  it('forgets a rejection without handles when its project closes', async () => {
    const [mobile] = await openShop()
    await panes.console(mobile.id, rejected, PAGE, offline, null, 1)
    const other = join(root, 'other')
    await mkdir(other)
    await projects.open(other)
    await openShop()
    await panes.console(mobile.id, message, PAGE, offline)
    panes.exceptionRevoked(mobile.id, 1)
    expect(panes.statuses()[mobile.id].errors).toBe(1)
  })

  it('gives nothing back for a rejection of a page that has been replaced', async () => {
    const [mobile] = await openShop()
    await panes.console(mobile.id, rejected, PAGE, offline, null, 1)
    panes.pageReplaced(mobile.id)
    // The next page's first rejection can have the same id as the last page's.
    await panes.console(mobile.id, message, PAGE, offline)

    panes.exceptionRevoked(mobile.id, 1)

    expect(panes.statuses()[mobile.id].errors).toBe(1)
  })

  it('says nothing for a pane the open project no longer has', async () => {
    await openShop()
    const { cursor } = projects.snapshot()

    await panes.console('gone', message, PAGE, offline)

    expect(log.read({ since: cursor }).entries).toEqual([])
  })
})

describe('fetchTextWith', () => {
  const signal = new AbortController().signal

  it('answers a successful response with its text and its headers', async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(new Response('x()', { headers: { SourceMap: '/x.map' } }))
    )
    const fetched = await fetchTextWith(fetch)('http://localhost:5173/x.js', signal)
    expect(fetched?.text).toBe('x()')
    expect(fetched?.header('sourcemap')).toBe('/x.map')
    expect(fetched?.header('x-sourcemap')).toBeNull()
    expect(fetch).toHaveBeenCalledWith('http://localhost:5173/x.js', { signal })
  })

  it('answers nothing for a failed response or one too large to wait on', async () => {
    const missing = fetchTextWith(() => Promise.resolve(new Response('gone', { status: 404 })))
    expect(await missing('http://localhost:5173/x.js.map', signal)).toBeNull()
    const huge = fetchTextWith(() =>
      Promise.resolve(
        new Response('{}', { headers: { 'content-length': String(MAX_FETCHED_BYTES + 1) } })
      )
    )
    expect(await huge('http://localhost:5173/x.js.map', signal)).toBeNull()
  })
})

describe('expanding a logged object', () => {
  const PAGE = 'http://localhost:5173/checkout'
  const offline: FetchText = () => Promise.resolve(null)
  const logged = {
    type: 'console.message',
    level: 'log',
    source: 'console',
    text: 'an order {id: 7} 3',
    args: ['an order', '{id: 7}', '3'],
    objects: [1],
    url: null,
    location: null,
    stack: []
  } as const
  const ORDER = '{"injectedScriptId":3,"id":1}'
  const ANSWER = {
    result: [{ name: 'id', value: { type: 'number', value: 7, description: '7' } }]
  }

  /** A page holding one object, as the pane host would reach it over the attachment. */
  function page(context = 3): LiveHandles & { asked: string[] } {
    const asked: string[] = []
    return {
      asked,
      context,
      handles: [null, ORDER, null],
      properties: (objectId) => {
        asked.push(objectId)
        return objectId === ORDER
          ? Promise.resolve(ANSWER)
          : Promise.reject(new Error('Could not find object with given id'))
      }
    }
  }

  async function logObject(pane: string, objects: LiveHandles = page()): Promise<number> {
    const { cursor } = log.read()
    await panes.console(pane, logged, PAGE, offline, objects)
    const [entry] = log.read({ since: cursor }).entries
    return entry.cursor
  }

  it("answers with the object's properties while its page lives", async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id)

    expect(await panes.expand({ cursor, arg: 1 })).toEqual({
      live: true,
      properties: [{ name: 'id', value: '7', expandable: false }],
      truncated: false
    })
  })

  it('nests: a path of property names reads the object at the end of it, asked of the page each step', async () => {
    const [mobile] = await openShop()
    const CUSTOMER = 'customer'
    const ADDRESS = 'address'
    const answers: Record<string, unknown> = {
      [ORDER]: {
        result: [
          { name: 'id', value: { type: 'number', value: 7, description: '7' } },
          { name: 'customer', value: { type: 'object', description: 'Object', objectId: CUSTOMER } }
        ]
      },
      [CUSTOMER]: {
        result: [
          { name: 'address', value: { type: 'object', description: 'Object', objectId: ADDRESS } }
        ]
      },
      [ADDRESS]: { result: [{ name: 'city', value: { type: 'string', value: 'Leeds' } }] }
    }
    const asked: string[] = []
    const cursor = await logObject(mobile.id, {
      context: 3,
      handles: [null, ORDER, null],
      properties: (objectId) => {
        asked.push(objectId)
        return Promise.resolve(answers[objectId])
      }
    })

    expect(await panes.expand({ cursor, arg: 1 })).toMatchObject({
      live: true,
      properties: [
        { name: 'id', value: '7', expandable: false },
        { name: 'customer', value: 'Object', expandable: true }
      ]
    })
    expect(await panes.expand({ cursor, arg: 1, path: ['customer', 'address'] })).toEqual({
      live: true,
      properties: [{ name: 'city', value: "'Leeds'", expandable: false }],
      truncated: false
    })
    expect(asked.slice(-3)).toEqual([ORDER, CUSTOMER, ADDRESS])
    // A name that is not there, or is not an object, has nothing behind it to read.
    expect(await panes.expand({ cursor, arg: 1, path: ['id'] })).toEqual({ live: false })
    expect(await panes.expand({ cursor, arg: 1, path: ['nope'] })).toEqual({ live: false })
  })

  it('answers "no longer live" for a nested path once the page has gone', async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id)
    panes.pageReplaced(mobile.id)

    expect(await panes.expand({ cursor, arg: 1, path: ['customer'] })).toEqual({ live: false })
  })

  it('keeps no handle in the entry, which stays as JSON says it is', async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id)

    const read = log.read({ since: cursor - 1 })
    expect(JSON.stringify(read)).not.toContain('injectedScriptId')
    expect(JSON.parse(JSON.stringify(read.entries[0]))).toEqual(read.entries[0])
  })

  it('answers "no longer live" once the pane’s page has been replaced', async () => {
    const [mobile] = await openShop()
    const objects = page()
    const cursor = await logObject(mobile.id, objects)

    panes.pageReplaced(mobile.id)

    expect(await panes.expand({ cursor, arg: 1 })).toEqual({ live: false })
    expect(objects.asked).toEqual([])
    // The preview is as true as it was.
    expect(log.read({ since: cursor - 1 }).entries[0]).toMatchObject({ args: logged.args })
  })

  it('drops only the replaced pane’s handles', async () => {
    const [mobile, tablet] = await openShop()
    const kept = await logObject(tablet.id)
    await logObject(mobile.id)

    panes.pageReplaced(mobile.id)

    expect(await panes.expand({ cursor: kept, arg: 1 })).toMatchObject({ live: true })
  })

  it('drops the handles of a context that is destroyed, and no others', async () => {
    const [mobile] = await openShop()
    const inFrame = await logObject(mobile.id, page(9))
    const onPage = await logObject(mobile.id, page(3))

    panes.contextDestroyed(mobile.id, 9)

    expect(await panes.expand({ cursor: inFrame, arg: 1 })).toEqual({ live: false })
    expect(await panes.expand({ cursor: onPage, arg: 1 })).toMatchObject({ live: true })
  })

  it('does not answer an expansion that finishes after its context is destroyed', async () => {
    const [mobile] = await openShop()
    let answer: (result: unknown) => void = () => {}
    const properties = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          answer = resolve
        })
    )
    const cursor = await logObject(mobile.id, { ...page(9), properties })

    const expanding = panes.expand({ cursor, arg: 1 })
    expect(properties).toHaveBeenCalledWith(ORDER)
    panes.contextDestroyed(mobile.id, 9)
    answer(ANSWER)

    await expect(expanding).resolves.toEqual({ live: false })
  })

  it.each([
    ['its attachment ends', (pane: string) => panes.detached(pane, 'target closed')],
    ['its guest is replaced', (pane: string) => panes.guestCreated(pane, PAGE)],
    ['its guest goes', (pane: string) => panes.guestDestroyed({ pane, current: true })]
  ])('answers "no longer live" once %s', async (_, end) => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id)

    end(mobile.id)

    expect(await panes.expand({ cursor, arg: 1 })).toEqual({ live: false })
  })

  it('answers "no longer live" once the pane is removed', async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id)

    await panes.remove(mobile.id)

    expect(await panes.expand({ cursor, arg: 1 })).toEqual({ live: false })
  })

  it('answers "no longer live" rather than failing when the page has let go of it', async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id, {
      ...page(),
      properties: () => Promise.reject(new Error('Cannot find context with specified id'))
    })

    expect(await panes.expand({ cursor, arg: 1 })).toEqual({ live: false })
  })

  it('does not disguise an unexpected property-read failure as an expired object', async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id, {
      ...page(),
      properties: () => Promise.reject(new Error('CDP transport failed'))
    })

    await expect(panes.expand({ cursor, arg: 1 })).rejects.toThrow(
      `could not expand argument 1 of entry ${cursor}: CDP transport failed`
    )
  })

  it('answers "no longer live" for an argument that was never an object, or no entry', async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id)

    expect(await panes.expand({ cursor, arg: 0 })).toEqual({ live: false })
    expect(await panes.expand({ cursor, arg: 7 })).toEqual({ live: false })
    expect(await panes.expand({ cursor: cursor + 100, arg: 0 })).toEqual({ live: false })
  })

  it('expands the first argument when none is named', async () => {
    const [mobile] = await openShop()
    const cursor = await logObject(mobile.id, { ...page(), handles: [ORDER] })

    expect(await panes.expand({ cursor })).toMatchObject({ live: true })
  })

  it('holds nothing heard before a page that was replaced while it resolved', async () => {
    const [mobile] = await openShop()
    await mkdir(join(shop, 'src'))
    await writeFile(join(shop, 'src', 'App.tsx'), 'export {}\n')
    let release = (): void => {}
    const held = new Promise<boolean>((resolve) => {
      release = () => resolve(true)
    })
    isFile = () => held
    const { cursor } = log.read()
    const slow = {
      ...logged,
      location: {
        url: 'http://localhost:5173/src/App.tsx',
        line: 1,
        column: 1,
        resolution: 'failed',
        path: null
      }
    } as const

    const heard = panes.console(mobile.id, slow, PAGE, offline, page())
    panes.pageReplaced(mobile.id)
    release()
    await heard

    const [entry] = log.read({ since: cursor }).entries
    expect(await panes.expand({ cursor: entry.cursor, arg: 1 })).toEqual({ live: false })
  })

  it('holds nothing whose context was destroyed while its entry resolved', async () => {
    const [mobile] = await openShop()
    await mkdir(join(shop, 'src'))
    await writeFile(join(shop, 'src', 'App.tsx'), 'export {}\n')
    let release = (): void => {}
    const held = new Promise<boolean>((resolve) => {
      release = () => resolve(true)
    })
    isFile = () => held
    const { cursor } = log.read()
    const slow = {
      ...logged,
      location: {
        url: 'http://localhost:5173/src/App.tsx',
        line: 1,
        column: 1,
        resolution: 'failed',
        path: null
      }
    } as const
    const objects = page(9)

    const heard = panes.console(mobile.id, slow, PAGE, offline, objects)
    panes.contextDestroyed(mobile.id, 9)
    release()
    await heard

    const [entry] = log.read({ since: cursor }).entries
    expect(await panes.expand({ cursor: entry.cursor, arg: 1 })).toEqual({ live: false })
    expect(objects.asked).toEqual([])
  })

  it(`holds at most ${MAX_HELD_PER_PANE} entries’ handles per pane, dropping the oldest`, async () => {
    const [mobile] = await openShop()
    const first = await logObject(mobile.id)
    for (let index = 0; index < MAX_HELD_PER_PANE; index += 1) await logObject(mobile.id)

    expect(await panes.expand({ cursor: first, arg: 1 })).toEqual({ live: false })
    expect(await panes.expand({ cursor: first + 1, arg: 1 })).toMatchObject({ live: true })
  })
})

describe('evaluating in panes', () => {
  /** A page that answers as `Runtime.evaluate` would, recording what it was asked. */
  function evaluator(answer: (expression: string) => Promise<unknown>): Evaluator & {
    asked: string[]
  } {
    const asked: string[] = []
    return Object.assign(
      (expression: string) => {
        asked.push(expression)
        return answer(expression)
      },
      { asked }
    )
  }

  const width = (value: number) => () =>
    Promise.resolve({ result: { type: 'number', value, description: String(value) } })

  it('answers from the one pane named, tagged with it', async () => {
    const [mobile, tablet] = await openShop()
    const inMobile = evaluator(width(390))
    const inTablet = evaluator(width(820))
    panes.attached(mobile.id, 1, inMobile)
    panes.attached(tablet.id, 1, inTablet)

    expect(await panes.evaluate({ expression: 'innerWidth', pane: mobile.id })).toEqual({
      results: [{ pane: mobile.id, outcome: 'value', text: '390' }]
    })
    expect(inTablet.asked).toEqual([])
  })

  it('answers from every pane, one each and in the project’s order, when none is named', async () => {
    const all = await openShop()
    all.forEach((pane, index) => panes.attached(pane.id, 1, evaluator(width(100 * (index + 1)))))

    const { results } = await panes.evaluate({ expression: 'innerWidth' })

    expect(results).toEqual(
      all.map((pane, index) => ({
        pane: pane.id,
        outcome: 'value',
        text: String(100 * (index + 1))
      }))
    )
  })

  it('answers with what was thrown rather than failing, and the other panes still answer', async () => {
    const [mobile, tablet] = await openShop()
    panes.attached(
      mobile.id,
      1,
      evaluator(() =>
        Promise.resolve({
          result: { type: 'object', subtype: 'error' },
          exceptionDetails: {
            text: 'Uncaught',
            exception: {
              type: 'object',
              subtype: 'error',
              description: 'TypeError: nope\n    at <anonymous>:1:7'
            }
          }
        })
      )
    )
    panes.attached(tablet.id, 1, evaluator(width(820)))

    const { results } = await panes.evaluate({ expression: 'nope()' })

    expect(results[0]).toEqual({
      pane: mobile.id,
      outcome: 'thrown',
      text: 'Uncaught TypeError: nope'
    })
    expect(results[1]).toEqual({ pane: tablet.id, outcome: 'value', text: '820' })
  })

  it('says a pane with no attachment cannot be asked, and asks no other page for it', async () => {
    const [mobile] = await openShop()

    const { results } = await panes.evaluate({ expression: '1', pane: mobile.id })

    expect(results).toEqual([
      { pane: mobile.id, outcome: 'failed', text: expect.stringMatching(/not attached/) }
    ])
  })

  it('lets go of a pane’s page once its attachment ends or its guest is replaced', async () => {
    const [mobile, tablet] = await openShop()
    const detached = evaluator(width(1))
    const replaced = evaluator(width(2))
    panes.attached(mobile.id, 1, detached)
    panes.attached(tablet.id, 1, replaced)

    panes.detached(mobile.id, 'target closed')
    panes.guestCreated(tablet.id, 'http://localhost:3000/')
    const { results } = await panes.evaluate({ expression: '1' })

    expect(results.slice(0, 2).map((result) => result.outcome)).toEqual(['failed', 'failed'])
    expect([...detached.asked, ...replaced.asked]).toEqual([])
  })

  it('keeps its page across a page replacement: the attachment is the same one', async () => {
    const [mobile] = await openShop()
    panes.attached(mobile.id, 1, evaluator(width(390)))

    panes.pageReplaced(mobile.id)

    expect((await panes.evaluate({ expression: 'innerWidth', pane: mobile.id })).results).toEqual([
      { pane: mobile.id, outcome: 'value', text: '390' }
    ])
  })

  it('says a pane that never answers did not, rather than holding the call', async () => {
    vi.useFakeTimers()
    try {
      const [mobile] = await openShop()
      panes.attached(
        mobile.id,
        1,
        evaluator(() => new Promise(() => {}))
      )

      const asked = panes.evaluate({ expression: 'await new Promise(() => {})', pane: mobile.id })
      await vi.advanceTimersByTimeAsync(EVALUATION_TIMEOUT_MS)

      expect((await asked).results).toEqual([
        {
          pane: mobile.id,
          outcome: 'failed',
          text: `no answer within ${EVALUATION_TIMEOUT_MS / 1000}s`
        }
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a pane the project does not have', async () => {
    await openShop()

    await expect(panes.evaluate({ expression: '1', pane: 'nope' })).rejects.toMatchObject({
      code: 'PANE_NOT_FOUND'
    })
  })

  it('writes nothing to the log', async () => {
    const [mobile] = await openShop()
    panes.attached(mobile.id, 1, evaluator(width(390)))
    const { cursor } = log.read()

    await panes.evaluate({ expression: 'innerWidth' })

    expect(log.read({ since: cursor }).entries).toEqual([])
  })
})

describe('opening DevTools on a pane', () => {
  it('opens it on the pane named, and on no other', async () => {
    const [mobile, tablet] = await openShop()
    const inMobile = vi.fn()
    const inTablet = vi.fn()
    panes.guestCreated(mobile.id, 'http://localhost:3000/', inMobile)
    panes.guestCreated(tablet.id, 'http://localhost:3000/', inTablet)

    expect(panes.openDevTools(mobile.id)).toEqual({ opened: true })

    expect(inMobile).toHaveBeenCalledTimes(1)
    expect(inTablet).not.toHaveBeenCalled()
  })

  it('needs a page rather than our attachment, so a detached pane still opens', async () => {
    const [mobile] = await openShop()
    const open = vi.fn()
    panes.guestCreated(mobile.id, 'http://localhost:3000/', open)

    panes.detached(mobile.id, 'target closed')

    expect(panes.openDevTools(mobile.id)).toEqual({ opened: true })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('says it did not open while the pane has no page, or once its page has gone', async () => {
    const [mobile, tablet] = await openShop()
    const open = vi.fn()
    panes.guestCreated(tablet.id, 'http://localhost:3000/', open)

    panes.guestDestroyed({ pane: tablet.id, current: true })

    expect(panes.openDevTools(mobile.id)).toEqual({ opened: false })
    expect(panes.openDevTools(tablet.id)).toEqual({ opened: false })
    expect(open).not.toHaveBeenCalled()
  })

  it('opens on the guest that replaced the one before it', async () => {
    const [mobile] = await openShop()
    const before = vi.fn()
    const after = vi.fn()
    panes.guestCreated(mobile.id, 'http://localhost:3000/', before)
    panes.guestCreated(mobile.id, 'http://localhost:3000/', after)

    panes.openDevTools(mobile.id)

    expect(before).not.toHaveBeenCalled()
    expect(after).toHaveBeenCalledTimes(1)
  })

  it('refuses a pane the project does not have', async () => {
    await openShop()

    expect(() => panes.openDevTools('nope')).toThrow(
      expect.objectContaining({ code: 'PANE_NOT_FOUND' })
    )
  })

  it('changes nothing observed: no entry, no status, and the error count still moves', async () => {
    const [mobile] = await openShop()
    panes.guestCreated(mobile.id, 'http://localhost:3000/', vi.fn())
    panes.attached(mobile.id, 1)
    const { cursor } = log.read()
    const status = panes.statuses()[mobile.id]
    patches.length = 0

    panes.openDevTools(mobile.id)

    expect(log.read({ since: cursor }).entries).toEqual([])
    expect(panes.statuses()[mobile.id]).toEqual(status)
    expect(patches).toEqual([])

    panes.loadFailed({ pane: mobile.id, url: 'http://x/', code: -102, message: 'refused' })
    expect(panes.statuses()[mobile.id].errors).toBe(status.errors + 1)
  })
})
