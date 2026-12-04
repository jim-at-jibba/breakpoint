import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { CONSOLE_ROW_HEIGHT } from '../src/shared/console-rows'
import type { LogRead } from '../src/shared/event-log'
import {
  createProject,
  projectFileName,
  writeProjectFile,
  type StoredProject
} from '../src/shared/project'
import type { StateSnapshot } from '../src/shared/state'
import { RESOLUTION_SCRIPTS, startFixture, type Fixture } from './fixture'
import {
  closeApp,
  launchApp,
  requestLine,
  runCli,
  Sandbox,
  sendRaw,
  type LaunchedApp
} from './harness'

/**
 * Opening a row (#78), probed in the real window: a long message clamped until clicked,
 * wrapping that adds lines rather than height, a logged object read in its row and nested,
 * honest once its page has gone, and a location that reaches its file at the line.
 */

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

function makeRepo(name: string, path = '/'): StoredProject {
  const repoPath = join(repos, name)
  mkdirSync(repoPath, { recursive: true })
  const project: StoredProject = {
    ...createProject(realpathSync.native(repoPath)),
    startUrl: `${fixture.a}${path}`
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

async function attached(project: StoredProject): Promise<void> {
  await expect
    .poll(
      async () => {
        const run = await runCli(sandbox, ['state', '--json'])
        const { panes } = JSON.parse(run.stdout) as StateSnapshot
        return project.panes.every((pane) => panes[pane.id]?.attachment === 'attached')
      },
      { timeout: 20_000 }
    )
    .toBe(true)
}

async function inPane(page: Page, pane: string, script: string): Promise<void> {
  const id = await page
    .locator(`webview[data-pane="${pane}"]`)
    .evaluate((element) =>
      (element as unknown as { getWebContentsId(): number }).getWebContentsId()
    )
  await launched!.app.evaluate(
    ({ webContents }, { id, script }) => webContents.fromId(id)!.executeJavaScript(script),
    { id, script }
  )
}

/** The heights of every line the list draws: rows, and the lines beneath opened ones. */
function lineHeights(page: Page): Promise<number[]> {
  return page
    .getByTestId('console-scroller')
    .locator('[data-testid^="console-"][style*="top"]')
    .evaluateAll((all) => all.map((line) => line.getBoundingClientRect().height))
}

function textLines(page: Page): Locator {
  return page.getByTestId('console-text')
}

const LONG = Array.from({ length: 120 }, (_, n) => `word${n}`).join(' ')

test('a long message is clamped until its row is opened, and wrapping adds lines, not height', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await open(shop)
  await attached(shop)
  const [mobile] = shop.panes

  await inPane(page, mobile.id, `console.log(${JSON.stringify(LONG)}); console.log('short'); 0`)
  const long = page.getByTestId('console-row').filter({ hasText: 'word0 word1' })
  const short = page.getByTestId('console-row').filter({ hasText: 'short' })
  await expect(long).toHaveCount(1)
  await expect(long).toHaveAttribute('aria-expanded', 'false')
  // A message that fits has nothing more to show, so its row is not something to open.
  await expect(short).not.toHaveAttribute('role', 'button')
  await expect(textLines(page)).toHaveCount(0)

  await long.click()
  await expect(long).toHaveAttribute('aria-expanded', 'true')
  await expect(textLines(page).first()).toBeVisible()
  // Every word is there, once, across the row and the lines beneath it.
  const shown = [
    await long.getByTestId('console-message').innerText(),
    ...(await textLines(page).allInnerTexts())
  ]
    .join(' ')
    .split(/\s+/)
    .filter(Boolean)
  expect(shown).toEqual(LONG.split(' '))
  // Nothing beneath the row overflows its line: wrapping is counted, not clipped.
  const overflowing = await textLines(page)
    .getByTestId('console-message')
    .evaluateAll((all) => all.filter((line) => line.scrollWidth > line.clientWidth + 1).length)
  expect(overflowing).toBe(0)
  expect(new Set(await lineHeights(page))).toEqual(new Set([CONSOLE_ROW_HEIGHT]))

  await long.click()
  await expect(textLines(page)).toHaveCount(0)

  // Wrapping on: every message whole without opening its row, still one height a line.
  await page.getByTestId('console-wrap').click()
  await expect(page.getByTestId('console-wrap')).toHaveAttribute('aria-pressed', 'true')
  await expect(textLines(page).first()).toBeVisible()
  await expect(long).toHaveAttribute('data-wrapped', 'true')
  await expect(short).toHaveAttribute('data-wrapped', 'false')
  expect(new Set(await lineHeights(page))).toEqual(new Set([CONSOLE_ROW_HEIGHT]))

  await page.getByTestId('console-wrap').click()
  await expect(textLines(page)).toHaveCount(0)
})

test('a logged object is read in its row, nests, and says so once its page has gone', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop')
  await open(shop)
  await attached(shop)
  const [mobile] = shop.panes

  await inPane(
    page,
    mobile.id,
    `console.log('order', { id: 7, customer: { name: 'Ada', address: { city: 'Leeds' } } }); 0`
  )
  const row = page.getByTestId('console-row').filter({ hasText: 'order' })
  await expect(row).toHaveCount(1)
  await row.click()

  const objects = page.getByTestId('console-object')
  const root = objects.and(page.locator('[data-depth="0"]'))
  await expect(root).toHaveCount(1)
  await root.click()
  const customer = objects.and(page.locator('[data-name="customer"]'))
  await expect(objects.and(page.locator('[data-name="id"]'))).toContainText('7')
  await customer.click()
  const address = objects.and(page.locator('[data-name="address"]'))
  await expect(address).toHaveAttribute('data-depth', '2')
  await address.click()
  await expect(objects.and(page.locator('[data-name="city"]'))).toContainText("'Leeds'")
  expect(new Set(await lineHeights(page))).toEqual(new Set([CONSOLE_ROW_HEIGHT]))

  // The page goes. The row stays, honest about what it can no longer read.
  await row.click()
  const allowed = await sendRaw(
    sandbox.socketPath,
    requestLine('project.setAllowedOrigins', { origins: [fixture.a] })
  )
  expect(allowed).toMatchObject({ ok: true })
  const away = await runCli(sandbox, ['open', `${fixture.a}/?again`, '--json'])
  expect(away.code).toBe(0)
  await expect
    .poll(
      async () => {
        const run = await runCli(sandbox, ['logs', '--json'])
        return (JSON.parse(run.stdout) as LogRead).entries.some(
          (entry) =>
            entry.type === 'pane.loaded' &&
            entry.pane === mobile.id &&
            entry.url === `${fixture.a}/?again`
        )
      },
      { timeout: 20_000 }
    )
    .toBe(true)
  await row.click()
  await expect(root).toHaveAttribute('aria-expanded', 'false')
  await expect(objects.and(page.locator('[data-name="customer"]'))).toHaveCount(0)
  await root.click()
  const note = page.getByTestId('console-object-note')
  await expect(note).toHaveAttribute('data-note', 'gone')
  await expect(note).toContainText('no longer live')
})

test('clicking a location opens the file at its line', async () => {
  // An editor `launch-editor` knows the arguments of, which writes down what it was given.
  const tools = mkdtempSync(join(tmpdir(), 'bp-editor-'))
  const said = join(tools, 'opened')
  const editor = join(tools, 'zed')
  writeFileSync(editor, `#!/bin/sh\nprintf '%s' "$1" > '${said}'\n`)
  chmodSync(editor, 0o755)
  const before = process.env.LAUNCH_EDITOR
  process.env.LAUNCH_EDITOR = editor
  try {
    launched = await launchApp(sandbox)
    const page = await launched.app.firstWindow()
    const shop = makeRepo('shop', '/resolution')
    mkdirSync(join(shop.repoPath, 'src'))
    writeFileSync(join(shop.repoPath, 'src', 'widget.js'), RESOLUTION_SCRIPTS['/src/widget.js'])
    await open(shop)

    const row = page.getByTestId('console-row').filter({ hasText: 'warned from the repo' })
    await expect(row.first()).toBeVisible({ timeout: 20_000 })
    const location = row.first().getByTestId('console-location')
    await expect(location).toHaveAttribute('data-opens', 'true')
    const shown = await location.innerText()
    expect(shown).toMatch(/^src\/widget\.js:\d+:\d+$/)

    await location.click()
    await expect.poll(() => existsSync(said), { timeout: 10_000 }).toBe(true)
    const [, line, column] = shown.split(':')
    expect(readFileSync(said, 'utf8')).toBe(
      `${join(shop.repoPath, 'src', 'widget.js')}:${line}:${column}`
    )
    // Opening the file is not opening the row.
    await expect(row.first()).not.toHaveAttribute('aria-expanded', 'true')
  } finally {
    if (before === undefined) delete process.env.LAUNCH_EDITOR
    else process.env.LAUNCH_EDITOR = before
    rmSync(tools, { recursive: true, force: true })
  }
})
