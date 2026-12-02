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
import type { StateSnapshot } from '../src/shared/state'
import { LEAD, startFixture, type Fixture, type RecordedRequest } from './fixture'
import { closeApp, launchApp, runCli, Sandbox, type CliRun, type LaunchedApp } from './harness'

/**
 * Following (#92, ADR-0029): a pane whose page takes itself somewhere leads, and every other
 * pane follows by loading where it landed. No loop is proved by counting each guest's
 * `did-navigate`, never by comparing URLs: a loop that bounces back lands where it started.
 */

let sandbox: Sandbox
let launched: LaunchedApp | undefined
let repos: string
let fixture: Fixture

function makeRepo(name: string): StoredProject {
  const path = join(repos, name)
  mkdirSync(path, { recursive: true })
  const project: StoredProject = {
    ...createProject(realpathSync.native(path)),
    startUrl: `${fixture.a}${LEAD.path}`,
    allowedOrigins: [new URL(fixture.a).origin],
    zoom: 100
  }
  const projects = join(sandbox.userDataDir, 'projects')
  mkdirSync(projects, { recursive: true })
  writeFileSync(
    join(projects, projectFileName(project.repoPath)),
    JSON.stringify(writeProjectFile(project))
  )
  return project
}

async function ok(args: string[], cwd?: string): Promise<CliRun> {
  const run = await runCli(sandbox, args, cwd)
  expect(run.stderr, args.join(' ')).toBe('')
  expect(run.code, args.join(' ')).toBe(0)
  return run
}

async function state(): Promise<StateSnapshot> {
  return JSON.parse((await ok(['state', '--json'])).stdout) as StateSnapshot
}

async function logs(since: number): Promise<Entry[]> {
  const run = await ok(['logs', '--since', String(since), '--json'])
  return [...(JSON.parse(run.stdout) as LogRead).entries]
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

async function guestIds(page: Page, project: StoredProject): Promise<number[]> {
  return Promise.all(project.panes.map((pane) => guestId(page, pane.id)))
}

async function paneUrls(page: Page, project: StoredProject): Promise<string[]> {
  const ids = await guestIds(page, project)
  return Promise.all(ids.map((id) => inGuest<string>(id, 'location.href')))
}

async function expectPanesAt(page: Page, project: StoredProject, url: string): Promise<void> {
  await expect
    .poll(() => paneUrls(page, project), { timeout: 20_000 })
    .toEqual(project.panes.map(() => url))
}

/** Starts counting each guest's main-frame commits, from zero. */
async function countNavigations(ids: number[]): Promise<void> {
  await launched!.app.evaluate(({ webContents }, ids) => {
    const counts = ((globalThis as Record<string, unknown>).navigations ??= {}) as Record<
      number,
      number
    >
    for (const id of ids) {
      if (counts[id] === undefined) {
        webContents.fromId(id)!.on('did-navigate', () => (counts[id] += 1))
      }
      counts[id] = 0
    }
  }, ids)
}

function navigations(ids: number[]): Promise<number[]> {
  return launched!.app.evaluate((_electron, ids) => {
    const counts = (globalThis as Record<string, unknown>).navigations as Record<number, number>
    return ids.map((id) => counts[id])
  }, ids)
}

function documents(path: string): RecordedRequest[] {
  return fixture
    .requests()
    .filter((request) => request.origin === fixture.a && request.url === path)
}

/** Every pane has stopped changing, so a late extra load would already have happened. */
async function settled(): Promise<void> {
  await ok(['settle'])
}

function clickIn(id: number, selector: string): Promise<unknown> {
  return inGuest(id, `document.querySelector(${JSON.stringify(selector)}).click(); 0`)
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
  sandbox.dispose()
  rmSync(repos, { recursive: true, force: true })
})

test('a link clicked in one pane moves every pane there, once each, and is one lead', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await ok(['.', '--wait'], shop.repoPath)
  const ids = await guestIds(page, shop)
  const leader = shop.panes[0].id
  const linked = `${fixture.a}${LEAD.linked}`

  // Preserve log off: a full-load lead clears the Console as navigating does.
  const preserve = await page.evaluate(() =>
    window.breakpoint.invoke('app.setPreserveLog', { preserveLog: false })
  )
  expect(preserve.ok).toBe(true)
  await countNavigations(ids)
  const cursor = (await state()).cursor

  await clickIn(ids[0], '#link')
  await expectPanesAt(page, shop, linked)
  await settled()

  expect(await navigations(ids)).toEqual(ids.map(() => 1))
  expect(documents(LEAD.linked)).toHaveLength(ids.length)
  const entries = await logs(cursor)
  const leads = entries.filter((entry) => entry.type === 'project.led')
  expect(leads).toEqual([
    expect.objectContaining({ type: 'project.led', pane: null, leader, url: linked })
  ])
  expect(entries.filter((entry) => entry.type === 'pane.notFollowed')).toEqual([])
  for (const pane of shop.panes) {
    expect(
      entries.filter((entry) => entry.type === 'pane.loaded' && entry.pane === pane.id)
    ).toEqual([expect.objectContaining({ url: linked })])
  }
  // `changes` sees the lead.
  const changes = JSON.parse(
    (await ok(['changes', '--since', String(cursor), '--json'])).stdout
  ) as LogRead
  expect(changes.entries.filter((entry) => entry.type === 'project.led')).toHaveLength(1)

  const after = await state()
  expect(after.console).toEqual({ floor: leads[0].cursor, preserveLog: false })
  // Only navigation moves where the project points.
  expect(after.project?.startUrl).toBe(shop.startUrl)
})

test('a redirect is followed to where it landed, and a script setting location is followed', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await ok(['.', '--wait'], shop.repoPath)
  const ids = await guestIds(page, shop)
  await countNavigations(ids)

  await clickIn(ids[1], '#redirect')
  await expectPanesAt(page, shop, `${fixture.a}${LEAD.redirected}`)
  await settled()
  expect(await navigations(ids)).toEqual(ids.map(() => 1))
  // Only the leader went through the redirect; the others went straight to where it landed.
  expect(fixture.requests().filter((request) => request.url.startsWith('/redirect?'))).toHaveLength(
    1
  )
  expect(documents(LEAD.redirected)).toHaveLength(ids.length)

  await ok(['open', `${fixture.a}${LEAD.path}`, '--wait'])
  await countNavigations(ids)
  const cursor = (await state()).cursor
  await clickIn(ids[2], '#script')
  await expectPanesAt(page, shop, `${fixture.a}${LEAD.scripted}`)
  await settled()
  expect(await navigations(ids)).toEqual(ids.map(() => 1))
  expect((await logs(cursor)).filter((entry) => entry.type === 'project.led')).toEqual([
    expect.objectContaining({ leader: shop.panes[2].id, url: `${fixture.a}${LEAD.scripted}` })
  ])
})

test('every page reloading itself at once reloads each pane exactly once', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await ok(['.', '--wait'], shop.repoPath)
  const ids = await guestIds(page, shop)
  await countNavigations(ids)
  const before = documents(LEAD.path).length

  // A dev server's full reload: every page reloads itself over its own socket.
  await Promise.all(ids.map((id) => inGuest(id, 'setTimeout(() => location.reload(), 0); 0')))
  await expect.poll(() => documents(LEAD.path).length - before).toBe(ids.length)
  await settled()

  expect(await navigations(ids)).toEqual(ids.map(() => 1))
  expect(documents(LEAD.path).length - before).toBe(ids.length)
})

test("open, reload, back and forward are the app's own moves, and nothing leads", async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop')
  await ok(['.', '--wait'], shop.repoPath)
  const cursor = (await state()).cursor

  await ok(['open', `${fixture.a}/a`, '--wait'])
  await ok(['back', '--wait'])
  await ok(['forward', '--wait'])
  await ok(['reload', '--wait'])
  await ok(['reload', '--hard', '--wait'])
  await settled()

  expect((await logs(cursor)).filter((entry) => entry.type === 'project.led')).toEqual([])
})

test('a failed pane stays where it is, the others follow, and it says why', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await ok(['.', '--wait'], shop.repoPath)
  const ids = await guestIds(page, shop)
  const [leader, follower, failed] = shop.panes

  // Nothing listens on port 1, so this one pane's page fails to load.
  await launched.app.evaluate(({ webContents }, id) => {
    void webContents
      .fromId(id)!
      .loadURL('http://127.0.0.1:1/')
      .catch(() => undefined)
  }, ids[2])
  await expect.poll(async () => (await state()).panes[failed.id].load).toBe('failed')
  const cursor = (await state()).cursor

  await clickIn(ids[0], '#link')
  const linked = `${fixture.a}${LEAD.linked}`
  await expect
    .poll(async () => (await paneUrls(page, shop)).slice(0, 2), { timeout: 20_000 })
    .toEqual([linked, linked])
  // The failed pane is never ready, so settle cannot succeed: give a late load time instead.
  await runCli(sandbox, ['settle', '--timeout', '1500'])

  expect(await inGuest<string>(ids[2], 'location.href')).not.toBe(linked)
  const entries = await logs(cursor)
  expect(entries.filter((entry) => entry.type === 'pane.notFollowed')).toEqual([
    expect.objectContaining({ pane: failed.id, leader: leader.id, url: linked, reason: 'failed' })
  ])
  expect(
    entries.filter((entry) => entry.type === 'pane.loaded' && entry.pane === follower.id)
  ).toEqual([expect.objectContaining({ url: linked })])
})

test('an open websocket in every pane survives following', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await ok(['.', '--wait'], shop.repoPath)
  await ok(['open', `${fixture.a}/socket`, '--wait'])
  const ids = await guestIds(page, shop)
  const sockets = (): Promise<string[]> =>
    Promise.all(ids.map((id) => inGuest<string>(id, 'document.documentElement.dataset.socket')))
  await expect.poll(sockets).toEqual(ids.map(() => 'open'))
  await countNavigations(ids)

  await clickIn(ids[0], '#again')
  await expectPanesAt(page, shop, `${fixture.a}/socket?again`)
  await settled()

  expect(await navigations(ids)).toEqual(ids.map(() => 1))
  await expect.poll(sockets).toEqual(ids.map(() => 'open'))
})
