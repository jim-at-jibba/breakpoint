import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { AssertCleanResult } from '../src/shared/assert-clean'
import type { RouteError } from '../src/shared/protocol'
import {
  createProject,
  projectFileName,
  writeProjectFile,
  type StoredProject
} from '../src/shared/project'
import type { StateSnapshot } from '../src/shared/state'
import { LAYOUT_PAGES, startFixture, type Fixture } from './fixture'
import { closeApp, launchApp, runCli, Sandbox, type LaunchedApp } from './harness'

/**
 * `breakpoint assert-clean` (#112): the "done?" gate, through the real command against the
 * fixture. A page with a mobile-only overflow fails it, a page that throws and fails a
 * request fails it, and a clean page passes — even straight after a dirty one, because
 * errors before the cursor do not count.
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

/** Points every pane at a page and waits for it to settle; answers with the cursor then. */
async function visit(page: string): Promise<number> {
  const open = await runCli(sandbox, ['open', `${fixture.a}${page}`, '--wait'])
  expect(open.code, open.stderr).toBe(0)
  const settle = await runCli(sandbox, ['settle', '--json'])
  expect(settle.code, settle.stderr).toBe(0)
  return (JSON.parse(settle.stdout) as StateSnapshot).cursor
}

async function assertClean(since: number): Promise<{ code: number; result: AssertCleanResult }> {
  const run = await runCli(sandbox, ['assert-clean', '--since', String(since), '--json'])
  expect([0, 1], run.stderr).toContain(run.code)
  return { code: run.code, result: JSON.parse(run.stdout) as AssertCleanResult }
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

test('a dirty route fails and a clean one passes', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.drawer}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)

  // An overflow that was there before the cursor is still a finding.
  const overflow = await visit(LAYOUT_PAGES.overflow)
  const dirty = await assertClean(overflow)
  expect(dirty.code).toBe(1)
  expect(dirty.result.clean).toBe(false)
  expect(dirty.result.check.findings).toBeGreaterThan(0)
  const text = await runCli(sandbox, ['assert-clean', '--since', String(overflow)])
  expect(text.code).toBe(1)
  expect(text.stdout).toContain('page overflow  :root')
  expect(text.stdout).toContain('Not clean: ')

  const drawer = await visit(LAYOUT_PAGES.drawer)
  const clean = await assertClean(drawer)
  expect(clean.code, JSON.stringify(clean.result)).toBe(0)
  expect(clean.result).toMatchObject({
    clean: true,
    since: drawer,
    errors: { count: 0 },
    failedRequests: { count: 0 },
    check: { findings: 0 }
  })
})

test('an error or failed request since the cursor fails; one before it does not', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.drawer}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)
  const before = await visit(LAYOUT_PAGES.drawer)

  // `/console` throws, rejects and is refused a cross-origin fetch, at every width.
  await visit('/console')
  await expect
    .poll(async () => {
      const { result } = await assertClean(before)
      return [result.errors.count > 0, result.failedRequests.count > 0]
    })
    .toEqual([true, true])
  const noisy = await assertClean(before)
  expect(noisy.code).toBe(1)
  expect(noisy.result.check.findings).toBe(0)
  expect(noisy.result.errors.groups.map((group) => group.text)).toContain(
    'Uncaught TypeError: thrown at every width'
  )
  expect(noisy.result.failedRequests.groups[0]).toMatchObject({
    url: `${fixture.b}/not-shared`
  })

  const after = await visit(LAYOUT_PAGES.drawer)
  const clean = await assertClean(after)
  expect(clean.code, JSON.stringify(clean.result)).toBe(0)
})

test('assert-clean never launches the app: it exits 3 when nothing is running', async () => {
  const run = await runCli(sandbox, ['assert-clean', '--since', '0', '--json'])
  expect(run.code).toBe(3)
  expect((JSON.parse(run.stderr) as { error: RouteError }).error.code).toBe('APP_NOT_RUNNING')
})
