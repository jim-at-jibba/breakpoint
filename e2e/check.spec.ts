import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { LogRead } from '../src/shared/event-log'
import type { CheckResult } from '../src/shared/layout-check'
import type { RouteError } from '../src/shared/protocol'
import {
  createProject,
  projectFileName,
  writeProjectFile,
  type StoredProject
} from '../src/shared/project'
import { LAYOUT_MOBILE_MAX, LAYOUT_PAGES, startFixture, type Fixture } from './fixture'
import { closeApp, launchApp, runCli, Sandbox, type LaunchedApp } from './harness'

/**
 * `breakpoint check` (#111): the layout checks, read through the real command against the
 * fixture's layout pages. Two of them are findings in the narrow pane only; three are never
 * findings at any width.
 */

let sandbox: Sandbox
let launched: LaunchedApp | undefined
let repos: string
let fixture: Fixture

function makeRepo(name: string, startUrl: string): StoredProject {
  const path = join(repos, name)
  mkdirSync(path, { recursive: true })
  const project: StoredProject = {
    ...createProject(realpathSync.native(path)),
    startUrl,
    allowedOrigins: [new URL(startUrl).origin],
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

async function check(): Promise<{ code: number; result: CheckResult }> {
  const run = await runCli(sandbox, ['check', '--json'])
  expect([0, 1], run.stderr).toContain(run.code)
  return { code: run.code, result: JSON.parse(run.stdout) as CheckResult }
}

async function visit(page: string): Promise<void> {
  const run = await runCli(sandbox, ['open', `${fixture.a}${page}`, '--wait'])
  expect(run.code, run.stderr).toBe(0)
}

test.beforeAll(async () => {
  fixture = await startFixture()
})

test.afterAll(async () => {
  await fixture.close()
})

test.beforeEach(() => {
  sandbox = new Sandbox()
  repos = mkdtempSync(join(tmpdir(), 'bp-repos-'))
  launched = undefined
})

test.afterEach(async () => {
  if (launched) await closeApp(launched)
  sandbox.dispose()
  rmSync(repos, { recursive: true, force: true })
})

test('a mobile-only overflow and a clipped child are findings in the narrow pane only', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.overflow}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)
  const narrow = shop.panes.filter((pane) => pane.width <= LAYOUT_MOBILE_MAX).map((p) => p.id)
  expect(narrow.length).toBeGreaterThan(0)

  const overflow = await check()
  expect(overflow.code).toBe(1)
  expect(overflow.result.groups.map((group) => [group.kind, group.locator])).toEqual([
    ['page-overflow', ':root']
  ])
  expect(overflow.result.groups[0].panes.map((pane) => pane.pane)).toEqual(narrow)
  expect(overflow.result.groups[0].panes[0].offenders?.[0].locator).toBe('#banner')

  await visit(LAYOUT_PAGES.clipped)
  const clipped = await check()
  expect(clipped.code).toBe(1)
  expect(clipped.result.groups.map((group) => [group.kind, group.locator])).toEqual([
    ['element-overflow', '[data-testid="clipped-line"]']
  ])
  expect(clipped.result.groups[0].panes.map((pane) => pane.pane)).toEqual(narrow)
  expect(clipped.result.groups[0].panes[0].overflow).toBe(100)

  // The second run resolved the first one's finding and found its own.
  const read = JSON.parse(
    (await runCli(sandbox, ['changes', '--since', String(overflow.result.cursor), '--json'])).stdout
  ) as LogRead
  const layout = read.entries.filter((entry) => entry.type.startsWith('layout.'))
  expect(layout.map((entry) => entry.type).sort()).toEqual(
    [...narrow.map(() => 'layout.found'), ...narrow.map(() => 'layout.resolved')].sort()
  )
})

test('a page overflow names the element wholly past the right edge that causes it', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.row}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)
  const narrow = shop.panes.filter((pane) => pane.width <= LAYOUT_MOBILE_MAX)
  expect(narrow.length).toBeGreaterThan(0)

  const { code, result } = await check()
  expect(code).toBe(1)
  expect(result.groups.map((group) => [group.kind, group.locator])).toEqual([
    ['page-overflow', ':root']
  ])
  const [group] = result.groups
  expect(group.panes.map((pane) => pane.pane)).toEqual(narrow.map((pane) => pane.id))
  // The Apply button alone widens the page; the fixed drawer off the same edge never does.
  for (const pane of group.panes) {
    expect(pane.offenders?.map((each) => each.locator)).toEqual(['button.apply'])
    expect(pane.offenders?.[0].overflow).toBe(pane.overflow)
  }
})

test('a drawer off the edge, a carousel and an ignored element are never findings', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.drawer}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)

  for (const page of [LAYOUT_PAGES.drawer, LAYOUT_PAGES.carousel, LAYOUT_PAGES.ignored]) {
    await visit(page)
    const run = await runCli(sandbox, ['check'])
    expect(run.code, `${page}: ${run.stdout}`).toBe(0)
    expect(run.stdout).toContain(`No findings in ${shop.panes.length} panes.`)
  }
})

test('.breakpoint.json ignores what it names, and a bad one fails the check', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.clipped}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)
  const config = join(shop.repoPath!, '.breakpoint.json')

  writeFileSync(config, JSON.stringify({ layout: { ignore: ['.box'] } }))
  expect((await check()).code).toBe(0)

  writeFileSync(config, JSON.stringify({ layout: { ignore: ['[[nope'] } }))
  const bad = await runCli(sandbox, ['check', '--json'])
  expect(bad.code).toBe(1)
  expect((JSON.parse(bad.stderr) as { error: RouteError }).error.code).toBe('CONFIG_UNREADABLE')
})

test('check never launches the app: it exits 3 when nothing is running', async () => {
  const run = await runCli(sandbox, ['check', '--json'])
  expect(run.code).toBe(3)
  expect((JSON.parse(run.stderr) as { error: RouteError }).error.code).toBe('APP_NOT_RUNNING')
})
