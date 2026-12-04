import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_CONSOLE_DISPLAY } from '../../shared/console-floor'
import { EventLog, type Entry } from '../../shared/event-log'
import { findingId, showLocator, type Measurement } from '../../shared/layout-check'
import { DEFAULT_PANEL } from '../../shared/panel'
import { initialPaneStatus, type PaneStatus } from '../../shared/panes'
import { createProject, type Project } from '../../shared/project'
import { EMPTY_REPO_CONFIG, type RepoConfig } from '../../shared/repo-config'
import type { StateSnapshot } from '../../shared/state'
import { RouteError } from '../route-error'
import { CheckService, loadRepoConfig, type ProbeResult } from './check-service'

const LOADED: PaneStatus = { ...initialPaneStatus(), load: 'loaded', geometry: 'ok' }

const shop = createProject('/repos/shop')
const [mobile, tablet, desktop] = shop.panes

function snapshotOf(project: Project | null, panes: Record<string, PaneStatus>): StateSnapshot {
  return {
    revision: 0,
    cursor: 0,
    project,
    panes,
    certificates: { trusted: [], waiting: [] },
    theme: { preference: 'system', system: 'dark', active: 'dark' },
    switcher: { open: false },
    panel: DEFAULT_PANEL,
    console: DEFAULT_CONSOLE_DISPLAY,
    scrollSync: { enabled: true },
    shot: null
  }
}

/** A page `width` CSS px wide whose `.wide` element is `elementWidth` wide. */
function page(width: number, elementWidth: number): Measurement {
  return {
    viewport: { width, height: 800 },
    scrollWidth: Math.max(width, elementWidth),
    candidates:
      elementWidth > width
        ? [
            {
              parent: null,
              locator: '.wide',
              box: { x: 0, y: 0, width: elementWidth, height: 10 },
              container: null,
              axes: 'x'
            }
          ]
        : [],
    invalidSelectors: [],
    stoppedEarly: null
  }
}

interface Harness {
  service: CheckService
  log: EventLog
  answers: Map<string, () => Promise<ProbeResult>>
  answer(pane: string, measurement: Measurement): void
  changes(since?: number): readonly Entry[]
  expressions: string[]
}

function harness(
  options: {
    project?: Project | null
    statuses?: Record<string, PaneStatus>
    config?: RepoConfig
  } = {}
): Harness {
  const log = new EventLog()
  const project = options.project === undefined ? shop : options.project
  const statuses =
    options.statuses ?? Object.fromEntries(shop.panes.map((pane) => [pane.id, LOADED]))
  const answers = new Map<string, () => Promise<ProbeResult>>()
  const expressions: string[] = []
  const service = new CheckService({
    snapshot: () => snapshotOf(project, statuses),
    probe: (pane, expression) => {
      expressions.push(expression)
      return answers.get(pane)?.() ?? Promise.resolve({ ok: false, reason: 'it has no page' })
    },
    config: async () => options.config ?? EMPTY_REPO_CONFIG,
    log,
    timeout: 50
  })
  const answer = (pane: string, measurement: Measurement): void => {
    answers.set(pane, async () => ({ ok: true, value: measurement }))
  }
  const changes = (since = 0): readonly Entry[] => log.read({ since, changes: true }).entries
  return { service, log, answers, answer, changes, expressions }
}

describe('a check', () => {
  it('reports a mobile-only overflow, grouped, with each pane checked', async () => {
    const { service, answer } = harness()
    answer(mobile.id, page(390, 420))
    answer(tablet.id, page(820, 420))
    answer(desktop.id, page(1440, 420))
    const result = await service.check()
    expect(result.findings).toBe(1)
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]).toMatchObject({
      kind: 'page-overflow',
      locator: ':root',
      panes: [{ pane: mobile.id, name: mobile.name, overflow: 30 }]
    })
    expect(result.panes.map((pane) => pane.outcome)).toEqual(['checked', 'checked', 'checked'])
    expect(result.truncated).toBe(0)
  })

  it('narrows to one pane', async () => {
    const { service, answer } = harness()
    answer(mobile.id, page(390, 420))
    answer(tablet.id, page(820, 900))
    const result = await service.check({ pane: tablet.id })
    expect(result.panes.map((pane) => pane.pane)).toEqual([tablet.id])
    expect(result.groups[0].panes[0].pane).toBe(tablet.id)
  })

  it('skips a loading, failed, crashed or silent pane, and never calls it a finding', async () => {
    const statuses = {
      [mobile.id]: { ...LOADED, load: 'pending' as const },
      [tablet.id]: { ...LOADED, load: 'failed' as const },
      [desktop.id]: LOADED
    }
    const { service, answers } = harness({ statuses })
    answers.set(desktop.id, async () => ({ ok: false, reason: 'its page crashed' }))
    const result = await service.check()
    expect(result.findings).toBe(0)
    expect(result.panes).toEqual([
      { pane: mobile.id, name: mobile.name, outcome: 'skipped', reason: 'still loading' },
      { pane: tablet.id, name: tablet.name, outcome: 'skipped', reason: 'its page failed to load' },
      { pane: desktop.id, name: desktop.name, outcome: 'skipped', reason: 'its page crashed' }
    ])

    answers.set(desktop.id, () => new Promise(() => {}))
    const silent = await service.check({ pane: desktop.id })
    expect(silent.panes[0]).toMatchObject({
      outcome: 'skipped',
      reason: expect.stringContaining('did not answer')
    })
  })

  it('skips a pane whose answer is not a measurement', async () => {
    const { service, answers } = harness()
    answers.set(mobile.id, async () => ({ ok: true, value: 'nothing to see' }))
    const result = await service.check({ pane: mobile.id })
    expect(result.panes[0].outcome).toBe('skipped')
  })

  it('writes found and resolved against the previous run, and nothing for a repeat', async () => {
    const { service, answer, changes, log } = harness()
    answer(mobile.id, page(390, 420))
    const first = await service.check({ pane: mobile.id })
    const found = changes()
    expect(found.map((entry) => [entry.type, entry.pane])).toEqual([['layout.found', mobile.id]])
    expect(found[0]).toMatchObject({
      id: first.groups[0].panes[0].id,
      kind: 'page-overflow',
      locator: ':root',
      overflow: 30
    })
    expect(first.cursor).toBe(log.cursor)

    const repeat = log.cursor
    await service.check({ pane: mobile.id })
    expect(changes(repeat)).toEqual([])

    answer(mobile.id, page(390, 390))
    const fixed = log.cursor
    const clean = await service.check({ pane: mobile.id })
    expect(clean.findings).toBe(0)
    expect(changes(fixed).map((entry) => entry.type)).toEqual(['layout.resolved'])
  })

  it('does not let a slow check roll back a newer check of the same pane', async () => {
    const { service, answer, answers, changes } = harness()
    answer(mobile.id, page(390, 420))
    let release!: (answer: ProbeResult) => void
    let started!: () => void
    const pending = new Promise<void>((resolve) => (started = resolve))
    answers.set(tablet.id, () => {
      started()
      return new Promise((resolve) => (release = resolve))
    })
    const first = service.check()
    await pending
    answer(mobile.id, page(390, 390))
    await service.check({ pane: mobile.id })
    release({ ok: true, value: page(820, 820) })
    await first
    await service.check({ pane: mobile.id })
    expect(changes()).toEqual([])
  })

  it('keeps a skipped pane’s findings rather than resolving them', async () => {
    const { service, answer, answers, changes, log } = harness()
    answer(mobile.id, page(390, 420))
    await service.check({ pane: mobile.id })
    answers.set(mobile.id, async () => ({ ok: false, reason: 'its page crashed' }))
    const before = log.cursor
    await service.check({ pane: mobile.id })
    expect(changes(before)).toEqual([])
  })

  it('reports a pane whose detector stopped early as incomplete, keeping its findings', async () => {
    const { service, answer, changes } = harness()
    answer(mobile.id, { ...page(390, 420), stoppedEarly: { visited: 4312 } })
    answer(tablet.id, page(820, 820))
    answer(desktop.id, page(1440, 1440))
    const result = await service.check()
    expect(result.panes[0]).toEqual({
      pane: mobile.id,
      name: mobile.name,
      outcome: 'incomplete',
      findings: 1,
      reason: expect.stringContaining('after 4312 elements')
    })
    expect(result.panes.slice(1).map((pane) => pane.outcome)).toEqual(['checked', 'checked'])
    expect(result.findings).toBe(1)
    expect(result.groups.map((group) => group.kind)).toEqual(['page-overflow'])
    expect(changes().map((entry) => entry.type)).toEqual(['layout.found'])
  })

  it('counts an incomplete pane with nothing found as no finding', async () => {
    const { service, answer } = harness()
    answer(mobile.id, { ...page(390, 390), stoppedEarly: { visited: 9000 } })
    const result = await service.check({ pane: mobile.id })
    expect(result.findings).toBe(0)
    expect(result.panes[0]).toMatchObject({ outcome: 'incomplete', findings: 0 })
  })

  it('resolves nothing from an incomplete check, since it did not look everywhere', async () => {
    const { service, answer, changes, log } = harness()
    answer(mobile.id, page(390, 420))
    await service.check({ pane: mobile.id })
    answer(mobile.id, { ...page(390, 390), stoppedEarly: { visited: 9000 } })
    const partial = log.cursor
    await service.check({ pane: mobile.id })
    expect(changes(partial)).toEqual([])
    answer(mobile.id, page(390, 390))
    const complete = log.cursor
    await service.check({ pane: mobile.id })
    expect(changes(complete).map((entry) => entry.type)).toEqual(['layout.resolved'])
  })

  it('logs a long locator as shown, flagged, under the whole locator’s ID', async () => {
    const { service, answers, changes } = harness()
    const locator = 'main > ' + 'div.wrapper > '.repeat(30) + 'p'
    const measured: Measurement = {
      ...page(390, 390),
      candidates: [
        {
          parent: null,
          locator,
          box: { x: 0, y: 0, width: 200, height: 10 },
          container: { x: 0, y: 0, width: 100, height: 100 },
          axes: 'both'
        }
      ]
    }
    answers.set(mobile.id, async () => ({ ok: true, value: measured }))
    const result = await service.check({ pane: mobile.id })
    expect(result.groups[0]).toMatchObject({
      locator: showLocator(locator).locator,
      locatorTruncated: true
    })
    expect(result.groups[0].panes[0].id).toBe(findingId('element-overflow', mobile.id, locator))
    expect(changes()[0]).toMatchObject({
      type: 'layout.found',
      id: findingId('element-overflow', mobile.id, locator),
      locator: showLocator(locator).locator,
      locatorTruncated: true
    })
  })

  it('caps the groups unless asked for all', async () => {
    const { service, answers } = harness()
    const many: Measurement = {
      viewport: { width: 390, height: 800 },
      scrollWidth: 390,
      candidates: Array.from({ length: 25 }, (_, index) => ({
        parent: null,
        locator: `.cut-${index}`,
        box: { x: 300, y: index * 20, width: 100 + index, height: 10 },
        container: null,
        axes: 'x' as const
      })),
      invalidSelectors: [],
      stoppedEarly: null
    }
    answers.set(mobile.id, async () => ({ ok: true, value: many }))
    const capped = await service.check({ pane: mobile.id })
    expect(capped.findings).toBe(25)
    expect(capped.groups).toHaveLength(20)
    expect(capped.truncated).toBe(5)
    const all = await service.check({ pane: mobile.id, all: true })
    expect(all.groups).toHaveLength(25)
    expect(all.truncated).toBe(0)
  })

  it('hands the project’s ignore list to the detector', async () => {
    const { service, answer, expressions } = harness({
      config: { layout: { ignore: ['.carousel'] } }
    })
    answer(mobile.id, page(390, 390))
    await service.check({ pane: mobile.id })
    expect(expressions[0]).toContain('".carousel"')
  })

  it('refuses an ignore selector no page can parse, writing nothing', async () => {
    const { service, answers, log } = harness({ config: { layout: { ignore: ['[[nope'] } } })
    answers.set(mobile.id, async () => ({
      ok: true,
      value: { ...page(390, 420), invalidSelectors: ['[[nope'] }
    }))
    const before = log.cursor
    await expect(service.check({ pane: mobile.id })).rejects.toMatchObject({
      code: 'CONFIG_UNREADABLE',
      details: { file: join('/repos/shop', '.breakpoint.json'), selectors: ['[[nope'] }
    })
    expect(log.cursor).toBe(before)
  })

  it('refuses with nothing open, and a pane the project does not have', async () => {
    await expect(harness({ project: null }).service.check()).rejects.toMatchObject({
      code: 'PROJECT_NOT_OPEN'
    })
    const error = await harness()
      .service.check({ pane: 'nope' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RouteError)
    expect((error as RouteError).code).toBe('PANE_NOT_FOUND')
  })
})

describe('the repo config on disk', () => {
  let repo: string | undefined
  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true })
    repo = undefined
  })

  it('is empty with no repo or no file', async () => {
    expect(await loadRepoConfig(null)).toEqual(EMPTY_REPO_CONFIG)
    repo = mkdtempSync(join(tmpdir(), 'bp-config-'))
    expect(await loadRepoConfig(repo)).toEqual(EMPTY_REPO_CONFIG)
  })

  it('reads layout.ignore, and refuses a file it will not use, naming it', async () => {
    repo = mkdtempSync(join(tmpdir(), 'bp-config-'))
    const file = join(repo, '.breakpoint.json')
    writeFileSync(file, JSON.stringify({ layout: { ignore: ['.carousel'] } }))
    expect(await loadRepoConfig(repo)).toEqual({ layout: { ignore: ['.carousel'] } })
    writeFileSync(file, '{ "layout": { "ignore": 3 } }')
    await expect(loadRepoConfig(repo)).rejects.toMatchObject({
      code: 'CONFIG_UNREADABLE',
      details: { file }
    })
  })
})

describe('locating an element', () => {
  it('answers where the element is now, asked with the locator as data', async () => {
    const { service, answers, expressions, changes } = harness()
    const box = { x: 0, y: 12, width: 600, height: 40 }
    answers.set(mobile.id, async () => ({ ok: true, value: box }))
    expect(await service.locate({ pane: mobile.id, locator: '#banner' })).toEqual({ box })
    expect(expressions[0]).toContain(JSON.stringify('#banner'))
    expect(changes()).toEqual([])
  })

  it('answers null for nothing found, an unreadable answer, or a pane it cannot ask', async () => {
    const statuses = {
      [mobile.id]: LOADED,
      [tablet.id]: { ...LOADED, load: 'pending' as const },
      [desktop.id]: LOADED
    }
    const { service, answers } = harness({ statuses })
    answers.set(mobile.id, async () => ({ ok: true, value: null }))
    answers.set(desktop.id, async () => ({ ok: true, value: { x: 'no' } }))
    for (const pane of [mobile.id, tablet.id, desktop.id]) {
      expect(await service.locate({ pane, locator: '.a' })).toEqual({ box: null })
    }
    answers.set(mobile.id, () => new Promise(() => {}))
    expect(await service.locate({ pane: mobile.id, locator: '.a' })).toEqual({ box: null })
  })

  it('refuses with nothing open, or a pane the project does not have', async () => {
    await expect(
      harness({ project: null }).service.locate({ pane: mobile.id, locator: '.a' })
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_OPEN' })
    await expect(harness().service.locate({ pane: 'nope', locator: '.a' })).rejects.toMatchObject({
      code: 'PANE_NOT_FOUND'
    })
  })
})
