import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { Entry, LogRead } from '../src/shared/event-log'
import {
  createProject,
  projectFileName,
  writeProjectFile,
  type StoredProject
} from '../src/shared/project'
import type { Stepped } from '../src/shared/routes'
import type { StateSnapshot } from '../src/shared/state'
import { startFixture, type Fixture, type RecordedRequest } from './fixture'
import { closeApp, launchApp, runCli, Sandbox, type CliRun, type LaunchedApp } from './harness'

/**
 * Back, forward, reload and hard reload, which move every pane at once. Each pane takes a
 * step through its own history; there is no project history. Where a pane is is read from
 * the guest's own `location`, and how many times it loaded from the fixture's requests,
 * never from what the app believes it asked for.
 */

let sandbox: Sandbox
let launched: LaunchedApp | undefined
let repos: string
let fixture: Fixture

function makeRepo(name: string, changes: Partial<StoredProject> = {}): StoredProject {
  const path = join(repos, name)
  mkdirSync(path, { recursive: true })
  const project: StoredProject = {
    ...createProject(realpathSync.native(path)),
    startUrl: `${fixture.a}/`,
    allowedOrigins: [new URL(fixture.a).origin],
    zoom: 100,
    ...changes
  }
  const projects = join(sandbox.userDataDir, 'projects')
  mkdirSync(projects, { recursive: true })
  writeFileSync(
    join(projects, projectFileName(project.repoPath)),
    JSON.stringify(writeProjectFile(project))
  )
  return project
}

async function cli(args: string[]): Promise<CliRun> {
  return runCli(sandbox, args)
}

async function ok(args: string[]): Promise<CliRun> {
  const run = await cli(args)
  expect(run.stderr, args.join(' ')).toBe('')
  expect(run.code, args.join(' ')).toBe(0)
  return run
}

async function state(): Promise<StateSnapshot> {
  return JSON.parse((await ok(['state', '--json'])).stdout) as StateSnapshot
}

async function logs(since = 0): Promise<Entry[]> {
  const run = await ok(['logs', '--since', String(since), '--json'])
  return [...(JSON.parse(run.stdout) as LogRead).entries]
}

async function openReady(project: StoredProject): Promise<void> {
  const run = await runCli(sandbox, ['.', '--wait', '--json'], project.repoPath)
  expect(run.stderr).toBe('')
  expect(run.code).toBe(0)
}

function guestId(page: Page, pane: string): Promise<number> {
  return page
    .locator(`webview[data-pane="${pane}"]`)
    .evaluate((element) =>
      (element as unknown as { getWebContentsId(): number }).getWebContentsId()
    )
}

function inGuest<T>(id: number, script: string): Promise<T> {
  return launched!.app.evaluate(
    ({ webContents }, { id, script }) => webContents.fromId(id)!.executeJavaScript(script),
    { id, script }
  ) as Promise<T>
}

async function paneUrls(page: Page, project: StoredProject): Promise<string[]> {
  return Promise.all(
    project.panes.map(async (pane) =>
      inGuest<string>(await guestId(page, pane.id), 'location.href')
    )
  )
}

async function expectPanesAt(page: Page, project: StoredProject, urls: string[]): Promise<void> {
  await expect.poll(() => paneUrls(page, project), { timeout: 20_000 }).toEqual(urls)
}

function documents(path: string): RecordedRequest[] {
  return fixture
    .requests()
    .filter((request) => request.origin === fixture.a && request.url === path)
}

function stepped(run: CliRun): Stepped {
  return JSON.parse(run.stdout) as Stepped
}

test.beforeAll(async () => {
  fixture = await startFixture()
})

test.afterAll(async () => {
  await fixture.close()
})

test.beforeEach(() => {
  sandbox = new Sandbox()
  launched = undefined
  repos = mkdtempSync(join(tmpdir(), 'bp-repos-'))
})

test.afterEach(async () => {
  if (launched) await closeApp(launched)
  await sandbox.dispose()
  rmSync(repos, { recursive: true, force: true })
})

test('open A then B; back puts every pane on A, forward on B, reload reloads each once', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  const ids = shop.panes.map((pane) => pane.id)
  const every = (url: string): string[] => shop.panes.map(() => url)
  const a = `${fixture.a}/a`
  const b = `${fixture.a}/b`
  await openReady(shop)

  await ok(['open', a, '--wait'])
  await ok(['open', b, '--wait'])
  await expectPanesAt(page, shop, every(b))

  // `--wait` resolves on ready, so the panes are already there when it returns.
  const back = await ok(['back', '--wait', '--json'])
  expect(stepped(back)).toEqual({ step: 'back', panes: ids, stayed: [] })
  expect(await paneUrls(page, shop)).toEqual(every(a))

  const forward = await ok(['forward', '--wait', '--json'])
  expect(stepped(forward)).toEqual({ step: 'forward', panes: ids, stayed: [] })
  expect(await paneUrls(page, shop)).toEqual(every(b))

  // Each pane's history is at its end now, so forward has nowhere to go for any of them.
  expect((await state()).panes[ids[0]].history).toEqual({ back: true, forward: false })
  expect(stepped(await ok(['forward', '--json']))).toEqual({
    step: 'forward',
    panes: [],
    stayed: ids
  })

  const cursor = (await state()).cursor
  const requested = documents('/b').length
  const reload = await ok(['reload', '--wait', '--json'])
  expect(stepped(reload)).toEqual({ step: 'reload', panes: ids, stayed: [] })
  expect(await paneUrls(page, shop)).toEqual(every(b))
  // Once per pane: one document request each, and one arrival each.
  expect(documents('/b').length - requested).toBe(ids.length)
  const entries = await logs(cursor)
  for (const pane of ids) {
    expect(entries.filter((entry) => entry.type === 'pane.loaded' && entry.pane === pane)).toEqual([
      expect.objectContaining({ url: b })
    ])
  }
  expect(entries.filter((entry) => entry.pane === null)).toEqual([
    expect.objectContaining({ type: 'project.stepped', step: 'reload' })
  ])
  // Only navigation moves where the project points.
  expect((await state()).project?.startUrl).toBe(b)
})

test('a pane with no entry to step to stays where it is, and the others still move', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  const [mobile, tablet, desktop] = shop.panes
  await openReady(shop)

  // A route change in one pane, which the others follow (#93). Their histories are then
  // cleared, so they have nothing behind them. Stepping onto an entry in the same document
  // loads nothing, and `--wait` must still resolve.
  const pushed = `${fixture.a}/pushed`
  await inGuest(await guestId(page, mobile.id), `history.pushState({}, '', '/pushed')`)
  await expectPanesAt(
    page,
    shop,
    shop.panes.map(() => pushed)
  )
  await ok(['settle'])
  const followers = await Promise.all([tablet, desktop].map((pane) => guestId(page, pane.id)))
  await launched.app.evaluate(({ webContents }, ids) => {
    for (const id of ids) webContents.fromId(id)!.navigationHistory.clear()
  }, followers)
  await expect.poll(async () => (await state()).panes[mobile.id].history.back).toBe(true)

  const back = await ok(['back', '--wait', '--json'])
  expect(stepped(back)).toEqual({
    step: 'back',
    panes: [mobile.id],
    stayed: [tablet.id, desktop.id]
  })
  await expectPanesAt(page, shop, [`${fixture.a}/`, pushed, pushed])
})

test('a history entry made inside an iframe can be stepped and waited on', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await openReady(shop)
  const id = await guestId(page, shop.panes[0].id)
  await inGuest(
    id,
    `new Promise(resolve => {
    const frame = document.createElement('iframe')
    frame.onload = () => resolve(true)
    frame.src = '/frame'
    document.body.append(frame)
  })`
  )
  await inGuest(id, `frames[0].history.pushState({}, '', '/next')`)
  await expect(page.getByTestId('history-back')).toBeEnabled()
  await ok(['back', '--wait'])
  expect(await inGuest(id, 'frames[0].location.pathname')).toBe('/frame')
  await expect(page.getByTestId('history-forward')).toBeEnabled()

  await inGuest(
    id,
    `new Promise(resolve => {
    const frame = document.querySelector('iframe')
    frame.onload = () => resolve(true)
    frame.src = '/other-document'
  })`
  )
  await ok(['back', '--wait'])
  expect(await inGuest(id, 'frames[0].location.pathname')).toBe('/frame')
})

test('a hard reload bypasses the cache and a soft one does not', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop')
  await openReady(shop)

  const soft = documents('/').length
  await ok(['reload', '--wait'])
  const softRequests = documents('/').slice(soft)
  expect(softRequests).toHaveLength(shop.panes.length)
  for (const request of softRequests) expect(request.headers.pragma).toBeUndefined()

  const hard = documents('/').length
  expect(stepped(await ok(['reload', '--hard', '--wait', '--json'])).step).toBe('hardReload')
  const hardRequests = documents('/').slice(hard)
  expect(hardRequests).toHaveLength(shop.panes.length)
  for (const request of hardRequests) {
    expect(request.headers.pragma).toBe('no-cache')
    expect(request.headers['cache-control']).toBe('no-cache')
  }
})

test('from a terminal a step is held to the allowed origins; from the window it never is', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await openReady(shop)

  // The developer may take the panes anywhere; `b` is outside what automation may reach.
  await page.getByTestId('project-url').fill(`${fixture.b}/`)
  await page.getByTestId('project-url').press('Enter')
  await expectPanesAt(
    page,
    shop,
    shop.panes.map(() => `${fixture.b}/`)
  )

  const cursor = (await state()).cursor
  const refused = await cli(['reload', '--json'])
  expect(refused.code).toBe(1)
  expect(refused.stdout).toBe('')
  expect(JSON.parse(refused.stderr)).toMatchObject({
    error: { code: 'ORIGIN_NOT_ALLOWED', details: { url: `${fixture.b}/` } }
  })
  const entries = await logs(cursor)
  expect(entries.filter((entry) => entry.pane === null)).toEqual([
    expect.objectContaining({ type: 'project.navigationRefused', url: `${fixture.b}/` })
  ])
  expect(entries.filter((entry) => entry.type === 'pane.loaded')).toEqual([])

  // Back to `a` is allowed, so the same terminal may take it.
  expect(stepped(await ok(['back', '--wait', '--json'])).panes).toHaveLength(shop.panes.length)
  await expectPanesAt(
    page,
    shop,
    shop.panes.map(() => `${fixture.a}/`)
  )
})

test('the toolbar buttons step every pane, and are offered only where a pane can go', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await openReady(shop)
  const backButton = page.getByTestId('history-back')
  const forwardButton = page.getByTestId('history-forward')
  const reloadButton = page.getByTestId('history-reload')

  await expect(backButton).toBeDisabled()
  await expect(forwardButton).toBeDisabled()
  await expect(reloadButton).toBeEnabled()

  await ok(['open', `${fixture.a}/a`, '--wait'])
  await expect(backButton).toBeEnabled()
  await expect(forwardButton).toBeDisabled()

  await backButton.click()
  await expectPanesAt(
    page,
    shop,
    shop.panes.map(() => `${fixture.a}/`)
  )
  await expect(backButton).toBeDisabled()
  await expect(forwardButton).toBeEnabled()

  await forwardButton.click()
  await expectPanesAt(
    page,
    shop,
    shop.panes.map(() => `${fixture.a}/a`)
  )

  const before = documents('/a').length
  await reloadButton.click({ modifiers: ['Shift'] })
  await expect.poll(() => documents('/a').length - before).toBe(shop.panes.length)
  for (const request of documents('/a').slice(before)) {
    expect(request.headers.pragma).toBe('no-cache')
  }
})
