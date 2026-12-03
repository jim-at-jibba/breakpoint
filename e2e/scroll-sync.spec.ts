import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import {
  createProject,
  newPaneId,
  projectFileName,
  writeProjectFile,
  type StoredProject
} from '../src/shared/project'
import { SCROLL_APPLY, SCROLL_BINDING, SCROLL_WORLD } from '../src/shared/scroll-sync'
import type { StateSnapshot } from '../src/shared/state'
import { startFixture, TALL_PATH, type Fixture } from './fixture'
import { closeApp, launchApp, runCli, Sandbox, type LaunchedApp } from './harness'

/**
 * Scroll sync (#96), probed in the real window: proportional, on by default, the pane that
 * scrolled leads and the others land at the same share of their own height, with no echo
 * and no oscillation, and a pane scrolled right after sync moved it leads at once (#101). Off, the others stay put. The script reports from an isolated world
 * the page cannot see into, and `Page`'s event volume with six panes is measured.
 */

/** How long every other pane may take to reach its bottom once one pane has. */
const SYNC_DEADLINE_MS = 2000

let sandbox: Sandbox
let launched: LaunchedApp | undefined
let repos: string
let fixture: Fixture

test.beforeEach(async () => {
  sandbox = new Sandbox()
  launched = undefined
  repos = mkdtempSync(join(tmpdir(), 'bp-repos-'))
  fixture = await startFixture()
})

test.afterEach(async () => {
  if (launched) await closeApp(launched)
  await sandbox.dispose()
  rmSync(repos, { recursive: true, force: true })
  await fixture.close()
})

function makeRepo(name: string, doubled = false): StoredProject {
  const path = join(repos, name)
  mkdirSync(path, { recursive: true })
  const base = createProject(realpathSync.native(path))
  const project: StoredProject = {
    ...base,
    startUrl: `${fixture.a}${TALL_PATH}`,
    allowedOrigins: [fixture.a],
    panes: doubled
      ? [...base.panes, ...base.panes.map((pane) => ({ ...pane, id: newPaneId() }))]
      : base.panes
  }
  const projects = join(sandbox.userDataDir, 'projects')
  mkdirSync(projects, { recursive: true })
  writeFileSync(
    join(projects, projectFileName(project.repoPath)),
    JSON.stringify(writeProjectFile(project))
  )
  return project
}

async function open(project: StoredProject): Promise<void> {
  const run = await runCli(sandbox, ['.', '--json'], project.repoPath)
  expect(run.stderr).toBe('')
  expect(run.code).toBe(0)
}

async function state(): Promise<StateSnapshot> {
  const run = await runCli(sandbox, ['state', '--json'])
  expect(run.code).toBe(0)
  return JSON.parse(run.stdout) as StateSnapshot
}

/** Every pane loaded the tall page, and none is degraded: each script reported in. */
async function installed(project: StoredProject): Promise<void> {
  await expect
    .poll(
      async () => {
        const { panes } = await state()
        return project.panes.every(
          (pane) => panes[pane.id]?.load === 'loaded' && panes[pane.id]?.attachment === 'attached'
        )
      },
      { timeout: 20_000 }
    )
    .toBe(true)
}

async function guestId(page: Page, pane: string): Promise<number> {
  return page
    .locator(`webview[data-pane="${pane}"]`)
    .evaluate((element) =>
      (element as unknown as { getWebContentsId(): number }).getWebContentsId()
    )
}

/** Runs `script` in the pane's main world: the page's own JavaScript. */
async function inPane<T>(page: Page, pane: string, script: string): Promise<T> {
  const id = await guestId(page, pane)
  return launched!.app.evaluate(
    ({ webContents }, { id, script }) => webContents.fromId(id)!.executeJavaScript(script),
    { id, script }
  ) as Promise<T>
}

interface Position {
  top: number
  max: number
}

async function position(page: Page, pane: string): Promise<Position> {
  return inPane<Position>(
    page,
    pane,
    `({ top: Math.round(scrollY), max: document.scrollingElement.scrollHeight - innerHeight })`
  )
}

async function positions(page: Page, project: StoredProject): Promise<Position[]> {
  return Promise.all(project.panes.map((pane) => position(page, pane.id)))
}

test('scrolling one pane to its bottom takes every other to its own bottom, once', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await open(shop)
  await installed(shop)
  expect((await state()).scrollSync).toEqual({ enabled: true })
  // The install report arrived on every pane: none is degraded for want of it.
  await expect
    .poll(async () => {
      const { panes } = await state()
      return shop.panes.flatMap((pane) => panes[pane.id].degraded.map(({ cause }) => cause))
    })
    .not.toContain('scroll')

  const [leader, ...followers] = shop.panes
  const before = await positions(page, shop)
  // The panes are different heights, so a proportional move is not a pixel copy.
  expect(new Set(before.map(({ max }) => max)).size).toBeGreaterThan(1)

  await inPane(page, leader.id, 'scrollTo(0, document.scrollingElement.scrollHeight); 0')

  await expect
    .poll(
      async () =>
        (await Promise.all(followers.map((pane) => position(page, pane.id)))).every(
          ({ top, max }) => max - top <= 2
        ),
      { timeout: SYNC_DEADLINE_MS, intervals: [50] }
    )
    .toBe(true)

  // No echo and no oscillation: where everything landed is where it stays.
  const landed = await positions(page, shop)
  await page.waitForTimeout(600)
  expect(await positions(page, shop)).toEqual(landed)
  expect(landed[0].max - landed[0].top).toBeLessThanOrEqual(2)

  // A follower scrolled by hand now leads, and the old leader follows it to the top.
  await inPane(page, followers[0].id, 'scrollTo(0, 0); 0')
  await expect
    .poll(async () => (await positions(page, shop)).map(({ top }) => top), {
      timeout: SYNC_DEADLINE_MS,
      intervals: [50]
    })
    .toEqual(shop.panes.map(() => 0))
})

test('two panes scrolled in quick succession leave every pane at the last one’s position (#101)', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await open(shop)
  await installed(shop)
  const [first, second] = shop.panes

  // The second pane is scrolled back to the top by hand the moment sync moves it, before
  // its script can report sync's move: what the old 400 ms echo window swallowed. The
  // page's own listener does it, so the timing does not hang on a round trip.
  await inPane(
    page,
    second.id,
    `addEventListener('scroll', () => scrollTo(0, 0), { once: true }); 0`
  )
  await inPane(page, first.id, 'scrollTo(0, document.scrollingElement.scrollHeight); 0')

  await expect
    .poll(async () => (await positions(page, shop)).map(({ top }) => top), {
      timeout: SYNC_DEADLINE_MS,
      intervals: [50]
    })
    .toEqual(shop.panes.map(() => 0))
  // And it stays there: nothing that was swallowed or replayed moves it afterwards.
  await page.waitForTimeout(600)
  expect((await positions(page, shop)).map(({ top }) => top)).toEqual(shop.panes.map(() => 0))
})

test('with scroll sync off the other panes stay put, and the setting outlives a restart', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await open(shop)
  await installed(shop)

  const toggle = page.getByTestId('scroll-sync')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect((await state()).scrollSync).toEqual({ enabled: false })

  const [leader, ...followers] = shop.panes
  await inPane(page, leader.id, 'scrollTo(0, document.scrollingElement.scrollHeight); 0')
  await page.waitForTimeout(SYNC_DEADLINE_MS)
  for (const pane of followers) expect((await position(page, pane.id)).top).toBe(0)

  await closeApp(launched)
  launched = await launchApp(sandbox)
  await open(shop)
  expect((await state()).scrollSync).toEqual({ enabled: false })
})

test('the page cannot see the binding, and the script cannot see the page', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await open(shop)
  await installed(shop)
  const [pane] = shop.panes

  expect(
    await inPane(
      page,
      pane.id,
      `[typeof window.pageGlobal, typeof window[${JSON.stringify(SCROLL_BINDING)}], typeof window[${JSON.stringify(SCROLL_APPLY)}]]`
    )
  ).toEqual(['string', 'undefined', 'undefined'])

  // The isolated world, found by its name as it is created on a reload, asked the same.
  const id = await guestId(page, pane.id)
  const seen = await launched.app.evaluate(
    async ({ webContents }, { id, world, binding }) => {
      const guest = webContents.fromId(id)!
      const context = new Promise<number>((resolve) => {
        const listener = (_event: unknown, method: string, params: unknown): void => {
          const created = params as { context?: { id: number; name: string } }
          if (method === 'Runtime.executionContextCreated' && created.context?.name === world) {
            guest.debugger.removeListener('message', listener)
            resolve(created.context.id)
          }
        }
        guest.debugger.on('message', listener)
      })
      guest.reload()
      const contextId = await context
      await new Promise<void>((resolve) => guest.once('did-finish-load', () => resolve()))
      const answer = (await guest.debugger.sendCommand('Runtime.evaluate', {
        expression: `[typeof window.pageGlobal, typeof window[${JSON.stringify(binding)}]]`,
        contextId,
        returnByValue: true
      })) as { result: { value: unknown } }
      return answer.result.value
    },
    { id, world: SCROLL_WORLD, binding: SCROLL_BINDING }
  )
  expect(seen).toEqual(['undefined', 'function'])
})

test('measures the Page event volume with six panes through a few loads (§12 item 8)', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop', true)
  expect(shop.panes).toHaveLength(6)
  await open(shop)
  await installed(shop)

  const ids = await Promise.all(shop.panes.map((pane) => guestId(page, pane.id)))
  await launched.app.evaluate(({ webContents }, ids) => {
    const counts: Record<string, number> = {}
    Reflect.set(globalThis, '__pageEvents', counts)
    for (const id of ids) {
      webContents.fromId(id)!.debugger.on('message', (_event, method: string) => {
        if (method.startsWith('Page.')) counts[method] = (counts[method] ?? 0) + 1
      })
    }
  }, ids)

  const loads = 3
  for (let load = 0; load < loads; load += 1) {
    const run = await runCli(sandbox, ['open', `${fixture.a}${TALL_PATH}?load=${load}`, '--wait'])
    expect(run.code, run.stderr).toBe(0)
  }
  await page.waitForTimeout(500)

  const counts = await launched.app.evaluate(
    () => Reflect.get(globalThis, '__pageEvents') as Record<string, number>
  )
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
  const perPaneLoad = total / (shop.panes.length * loads)
  console.log(
    `Page events, 6 panes × ${loads} loads: ${total} (${perPaneLoad.toFixed(1)} per pane per load)`,
    JSON.stringify(counts)
  )
  // A tripwire, not a budget: a few frame and lifecycle events per load is the expectation.
  expect(perPaneLoad).toBeLessThan(100)
})
