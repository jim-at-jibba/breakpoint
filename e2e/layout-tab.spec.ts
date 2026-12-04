import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { Box, CheckResult } from '../src/shared/layout-check'
import {
  createProject,
  projectFileName,
  writeProjectFile,
  type StoredProject
} from '../src/shared/project'
import { LAYOUT_MOBILE_MAX, LAYOUT_PAGES, startFixture, type Fixture } from './fixture'
import { closeApp, launchApp, runCli, Sandbox, type LaunchedApp } from './harness'

/**
 * The Layout tab (#114): refresh runs the check `breakpoint check` runs, the findings are
 * listed grouped with a chip per pane, and clicking one draws the transient inspect
 * highlight on the element's box in each pane it shows in, which then goes away by itself.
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
  // Exercise one group across two affected panes while leaving Desktop unaffected.
  project.panes[1] = { ...project.panes[1], width: LAYOUT_MOBILE_MAX - 50 }
  const projects = join(sandbox.userDataDir, 'projects')
  mkdirSync(projects, { recursive: true })
  writeFileSync(
    join(projects, projectFileName(project.repoPath)),
    JSON.stringify(writeProjectFile(project))
  )
  return project
}

async function openLayoutTab(page: Page): Promise<void> {
  await page.getByTestId('panel-tab').filter({ hasText: 'Layout' }).click()
  await expect(page.getByTestId('layout-view')).toBeVisible()
}

async function refresh(page: Page): Promise<void> {
  await page.getByTestId('layout-refresh').click()
  await expect(page.getByTestId('layout-refresh')).toBeEnabled()
}

/** Where an element is in one pane's page, asked of the page itself. */
async function boxIn(page: Page, pane: string, selector: string): Promise<Box> {
  const side = async (name: keyof Box): Promise<number> => {
    const response = await page.evaluate(
      (params) => window.breakpoint.invoke('panes.evaluate', params),
      {
        pane,
        expression: `document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().${name}`
      }
    )
    if (!response.ok) throw new Error(response.error.message)
    return Number(response.data.results[0].text)
  }
  return {
    x: await side('x'),
    y: await side('y'),
    width: await side('width'),
    height: await side('height')
  }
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

test('the mobile overflow is listed as check finds it, and its highlight lands on the element', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.overflow}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)
  const narrow = shop.panes.filter((pane) => pane.width <= LAYOUT_MOBILE_MAX).map((p) => p.id)
  expect(narrow).toHaveLength(2)

  await openLayoutTab(page)
  // Nothing runs a check by itself: the tab waits to be asked.
  await expect(page.getByTestId('layout-empty')).toContainText('Not checked yet')
  await expect(page.getByTestId('panel-tab-count')).toHaveCount(0)

  await refresh(page)
  const run = await runCli(sandbox, ['check', '--json'])
  expect(run.code, run.stderr).toBe(1)
  const cli = JSON.parse(run.stdout) as CheckResult

  const rows = page.getByTestId('layout-finding')
  await expect(rows).toHaveCount(cli.groups.length)
  for (const [index, group] of cli.groups.entries()) {
    await expect(rows.nth(index)).toHaveAttribute('data-kind', group.kind)
    await expect(rows.nth(index)).toHaveAttribute('data-locator', group.locator)
    await expect(rows.nth(index)).toHaveAttribute(
      'data-panes',
      group.panes.map((pane) => pane.pane).join(' ')
    )
  }
  await expect(rows.first()).toHaveAttribute('data-kind', 'page-overflow')
  await expect(rows.first()).toHaveAttribute('data-panes', narrow.join(' '))
  await expect(rows.first().getByTestId('layout-pane-chip')).toHaveCount(narrow.length)
  await expect(page.getByTestId('panel-tab-count')).toHaveText(String(cli.findings))

  // The token as the built app has it, which its CSS minifier may have rewritten in seconds.
  const hold = await page.evaluate(() => {
    const value = getComputedStyle(document.documentElement)
      .getPropertyValue('--bp-dur-highlight')
      .trim()
    return Number.parseFloat(value) * (value.endsWith('ms') ? 1 : 1000)
  })
  expect(hold).toBeGreaterThan(0)
  const clicked = Date.now()
  await rows.first().click()
  // The highlight is transient, so everything drawn is measured at once, before the page is asked.
  await expect(page.getByTestId('pane-highlight')).toHaveCount(narrow.length)
  const drawn = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="pane-highlight"]')).map(
      (highlight) => {
        const pane = highlight.dataset.pane!
        const box = highlight.getBoundingClientRect()
        const frame = document
          .querySelector(`webview[data-pane="${pane}"]`)!
          .getBoundingClientRect()
        return {
          pane,
          x: box.x - frame.x,
          y: box.y - frame.y,
          width: box.width,
          height: box.height
        }
      }
    )
  )
  // Nothing is highlighted in a pane the finding is not in.
  expect(drawn.map((each) => each.pane).sort()).toEqual([...narrow].sort())
  for (const { pane, ...box } of drawn) {
    const element = await boxIn(page, pane, '#banner')
    // At 100% zoom a CSS px is a screen px, so the box sits at the element's own offset, and
    // is the element's whole box, though the pane draws only the part inside it.
    expect(box.x).toBeCloseTo(element.x, 0)
    expect(box.y).toBeCloseTo(element.y, 0)
    expect(box.width).toBeCloseTo(element.width, 0)
    expect(box.height).toBeCloseTo(element.height, 0)
  }
  // And it goes away on its own, but only once it has been held long enough to be seen.
  await expect(page.getByTestId('pane-highlight')).toHaveCount(0, { timeout: 10_000 })
  expect(Date.now() - clicked).toBeGreaterThanOrEqual(hold)
})

test('a clean page says so, and a pane that could not be checked says why', async () => {
  launched = await launchApp(sandbox)
  const page = await launched.app.firstWindow()
  const shop = makeRepo('shop', `${fixture.a}${LAYOUT_PAGES.drawer}`)
  expect((await runCli(sandbox, ['.', '--wait'], shop.repoPath)).code).toBe(0)

  await openLayoutTab(page)
  await refresh(page)
  await expect(page.getByTestId('layout-empty')).toHaveText(
    `No findings in ${shop.panes.length} panes.`
  )
  await expect(page.getByTestId('panel-tab-count')).toHaveText('0')
  await expect(page.getByTestId('layout-finding')).toHaveCount(0)

  // Every pane is sent to a page that takes its time, so none has loaded when it is checked.
  const sent = await runCli(sandbox, ['open', `${fixture.a}/slow?ms=30000`])
  expect(sent.code, sent.stderr).toBe(0)
  await refresh(page)
  await expect(page.getByTestId('layout-empty')).toHaveText('No pane could be checked.')
  const notes = page.getByTestId('layout-pane-note')
  await expect(notes).toHaveCount(shop.panes.length)
  await expect(notes.first()).toHaveAttribute('data-outcome', 'skipped')
  await expect(notes.first()).toContainText('still loading')
})
