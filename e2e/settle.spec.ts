import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { LogRead } from '../src/shared/event-log'
import type { RouteError } from '../src/shared/protocol'
import {
  createProject,
  projectFileName,
  writeProjectFile,
  type StoredProject
} from '../src/shared/project'
import { SETTLE_QUIET_MS, type UnsettledPane } from '../src/shared/settle'
import { snapshotReadiness, type StateSnapshot } from '../src/shared/state'
import { startFixture, type Fixture } from './fixture'
import { closeApp, launchApp, runCli, Sandbox, waitFor, type LaunchedApp } from './harness'

/**
 * `breakpoint settle` (#95): blocks until every pane is ready, has nothing in flight and has
 * been quiet for `SETTLE_QUIET_MS`, all at once, and then prints the state and cursor. Read
 * through the real command against fixture pages that are busy for a while, never quiet,
 * or hold a websocket open.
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

async function logs(since = 0): Promise<LogRead> {
  const run = await runCli(sandbox, ['logs', '--since', String(since), '--json'])
  expect(run.code).toBe(0)
  return JSON.parse(run.stdout) as LogRead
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

test('settle resolves once a page that logs and fetches for a while has gone quiet', async () => {
  launched = await launchApp(sandbox)
  const busyFor = 1_500
  const shop = makeRepo('shop', `${fixture.a}/busy?for=${busyFor}`)

  const opened = await runCli(sandbox, ['.', '--wait', '--json'], shop.repoPath)
  expect(opened.code).toBe(0)
  const started = Date.now()

  const run = await runCli(sandbox, ['settle', '--json'])

  expect(run.code).toBe(0)
  expect(run.stderr).toBe('')
  const snapshot = JSON.parse(run.stdout) as StateSnapshot
  expect(snapshotReadiness(snapshot)).toEqual({ ready: true })
  // Ready came first, so the page was still busy: settling took the rest of its busy time.
  expect(Date.now() - started).toBeGreaterThan(SETTLE_QUIET_MS)

  // Every pane had said it was done, and nothing a pane wrote after it settled is newer
  // than the cursor it printed.
  const read = await logs()
  for (const pane of shop.panes) {
    const done = read.entries.find(
      (entry) =>
        entry.pane === pane.id && entry.type === 'console.message' && entry.text === 'busy done'
    )
    expect(done, `${pane.name} said it was done`).toBeDefined()
    expect(done!.cursor).toBeLessThanOrEqual(snapshot.cursor)
  }
  const after = await logs(snapshot.cursor)
  expect(after.entries.filter((entry) => entry.pane !== null)).toEqual([])
})

test('settle on a page that never goes quiet exits 1 with TIMEOUT naming each pane and why', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}/restless`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)
  const started = Date.now()

  const run = await runCli(sandbox, ['settle', '--timeout', '2000', '--json'])

  expect(run.code).toBe(1)
  expect(run.stdout).toBe('')
  expect(Date.now() - started).toBeGreaterThanOrEqual(2_000)
  const { error } = JSON.parse(run.stderr) as { error: RouteError }
  expect(error.code).toBe('TIMEOUT')
  const unsettled = (error.details as { panes: UnsettledPane[] }).panes
  expect(unsettled.map((pane) => pane.pane)).toEqual(shop.panes.map((pane) => pane.id))
  for (const pane of unsettled) {
    // Each tick is a log and a fetch, so a restless pane is caught mid-request or just after.
    expect(['inFlight', 'active']).toContain(pane.reason.kind)
    expect(error.message).toContain(pane.name)
  }

  // Without --json the same reasons reach a person.
  const human = await runCli(sandbox, ['settle', '--timeout', '600'])
  expect(human.code).toBe(1)
  expect(human.stderr).toMatch(/^breakpoint: TIMEOUT: the panes did not settle within 600ms: /)
})

test('an open websocket in every pane does not stop it settling', async () => {
  launched = await launchApp(sandbox)
  const shop = makeRepo('shop', `${fixture.a}/socket`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)
  await waitFor(() => fixture.openSockets() >= shop.panes.length, 'every pane opened its socket')

  const run = await runCli(sandbox, ['settle', '--timeout', '5000', '--json'])

  expect(run.code, run.stderr).toBe(0)
  // Held open throughout, not settled by its closing.
  expect(fixture.openSockets()).toBeGreaterThanOrEqual(shop.panes.length)
})

test('settle with nothing open exits 1 with PROJECT_NOT_OPEN at once', async () => {
  launched = await launchApp(sandbox)

  const run = await runCli(sandbox, ['settle', '--json'])

  expect(run.code).toBe(1)
  expect((JSON.parse(run.stderr) as { error: RouteError }).error.code).toBe('PROJECT_NOT_OPEN')
})
