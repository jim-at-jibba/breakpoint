import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { capturePane, type Viewport } from '../src/main/capture'
import type { Pane } from '../src/shared/project'
import type { ShotResult } from '../src/shared/shot'
import type { StateSnapshot } from '../src/shared/state'
import { compositeLayout } from '../src/main/composite'
import { BARE, HIT_TARGET, startFixture, type Fixture } from './fixture'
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
 * Capturing a pane, on the path ADR-0031 chose: the guest's own `capturePage()`, scaled
 * to the pane's CSS viewport.
 *
 * #2's failure was CDP `Page.captureScreenshot` on a pane emulating more DPR than the
 * display: an image sized from the emulated DPR, filled from a surface rastered at the
 * display's, so the page wraps and repeats down and across it. The app is launched at 2×
 * so the ad hoc project's Mobile @3x pane is exactly that case, beside a @2x and a @1x.
 *
 * Tiling is read off the fixture's two corner targets, which are `position: fixed` and so
 * drawn exactly once on a whole page: red bottom-left, blue bottom-right. A tiled capture
 * shows them again, somewhere else.
 *
 * `capturePane` runs here as its own source, evaluated in the main process: it is written
 * to be self-contained for exactly this.
 */

const DISPLAY_SCALE = 2

let sandbox: Sandbox
let launched: LaunchedApp | undefined
let fixture: Fixture

interface Captured {
  ok: boolean
  reason?: string
  surface?: Viewport
  scale?: number
  width?: number
  height?: number
  /** BGRA, base64. */
  bitmap?: string
}

type Rgb = [number, number, number]

test.beforeAll(async () => {
  fixture = await startFixture()
})

test.afterAll(async () => {
  await fixture.close()
})

test.beforeEach(() => {
  sandbox = new Sandbox()
  launched = undefined
})

test.afterEach(async () => {
  if (launched) await closeApp(launched)
  sandbox.dispose()
})

async function openFixture(): Promise<{ page: Page; panes: Pane[] }> {
  launched = await launchApp(sandbox, [`--force-device-scale-factor=${DISPLAY_SCALE}`])
  let page = await launched.app.firstWindow()
  const measured = await page.evaluate(() => devicePixelRatio)
  if (Math.abs(measured - DISPLAY_SCALE) > 0.001) {
    // Wayland multiplies the switch by the output scale.
    await closeApp(launched)
    launched = undefined
    const adjusted = (DISPLAY_SCALE * DISPLAY_SCALE) / measured
    launched = await launchApp(sandbox, [`--force-device-scale-factor=${adjusted}`])
    page = await launched.app.firstWindow()
  }
  expect(await page.evaluate(() => devicePixelRatio)).toBeCloseTo(DISPLAY_SCALE, 3)
  return { page, panes: await openPanes('/') }
}

async function openPanes(path: string): Promise<Pane[]> {
  const open = await runCli(sandbox, ['open', `${fixture.a}${path}`, '--wait', '--json'])
  expect(open.stderr).toBe('')
  expect(open.code).toBe(0)
  const state = await runCli(sandbox, ['state', '--json'])
  const panes = (JSON.parse(state.stdout) as StateSnapshot).project!.panes
  // Mobile @3x, Tablet @2x, Desktop @1x: above, at and below the display's scale.
  expect(panes.map((pane) => pane.dpr)).toEqual([3, 2, 1])
  return panes
}

function guestId(page: Page, pane: string): Promise<number> {
  return page
    .locator(`webview[data-pane="${pane}"]`)
    .evaluate((element) =>
      (element as unknown as { getWebContentsId(): number }).getWebContentsId()
    )
}

/** Whether the pane's frame lies wholly inside the window, measured host-side. */
function wholeInWindow(page: Page, pane: string): Promise<boolean> {
  return page.locator(`webview[data-pane="${pane}"]`).evaluate((element) => {
    const box = element.getBoundingClientRect()
    return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
  })
}

function inGuest<T>(id: number, script: string): Promise<T> {
  return launched!.app.evaluate(
    ({ webContents }, { id, script }) => webContents.fromId(id)!.executeJavaScript(script),
    { id, script }
  ) as Promise<T>
}

function capture(id: number, viewport: Viewport, displayScale: number): Promise<Captured> {
  return launched!.app.evaluate(
    async ({ webContents }, { source, id, viewport, displayScale }) => {
      const run = (0, eval)(`(${source})`) as typeof capturePane
      const result = await run(webContents.fromId(id)!, viewport, displayScale)
      if (!result.ok) return result
      const { width, height } = result.image.getSize()
      return {
        ok: true,
        scale: result.scale,
        width,
        height,
        bitmap: result.image.toBitmap().toString('base64')
      }
    },
    { source: capturePane.toString(), id, viewport, displayScale }
  )
}

function pixels(captured: Captured): (x: number, y: number) => Rgb {
  const bitmap = Buffer.from(captured.bitmap!, 'base64')
  return (x, y) => {
    const offset = (y * captured.width! + x) * 4
    // BGRA on every platform Electron ships.
    return [bitmap[offset + 2], bitmap[offset + 1], bitmap[offset]]
  }
}

/** Within a resize's blur of `expected`. */
const near =
  (expected: Rgb) =>
  (actual: Rgb): boolean =>
    actual.every((channel, index) => Math.abs(channel - expected[index]) <= 24)
/** The fixture's `#target` and `#corner`: `#d33` and `#33d`. */
const isRed = near([0xdd, 0x33, 0x33])
const isBlue = near([0x33, 0x33, 0xdd])

/**
 * Each corner target exactly where the page puts it, and nowhere else: a tiled capture
 * draws one of them again somewhere it does not belong.
 */
function expectUntiled(captured: Captured, pane: Pane): void {
  const at = pixels(captured)
  const { width, height } = pane
  const inset = 6
  expect(isRed(at(inset, height - inset)), `${pane.name}: red bottom-left`).toBe(true)
  expect(isBlue(at(width - inset, height - inset)), `${pane.name}: blue bottom-right`).toBe(true)
  // A solid block of a target's colour, which anti-aliased text never makes.
  const BLOCK = 6
  const solid = (x: number, y: number, colour: (pixel: Rgb) => boolean): boolean => {
    for (let dy = 0; dy < BLOCK; dy++) {
      for (let dx = 0; dx < BLOCK; dx++) if (!colour(at(x + dx, y + dy))) return false
    }
    return true
  }
  const strays: string[] = []
  const margin = HIT_TARGET + 2 // the resize blurs an edge by a px or so
  for (let y = 0; y <= height - BLOCK; y += 4) {
    for (let x = 0; x <= width - BLOCK; x += 4) {
      const nearBottom = y >= height - margin
      const red = solid(x, y, isRed) && !(nearBottom && x < margin)
      const blue = solid(x, y, isBlue) && !(nearBottom && x >= width - margin - BLOCK)
      if (red || blue) strays.push(`${red ? 'red' : 'blue'} at ${x},${y}`)
    }
  }
  expect(strays.slice(0, 5), `${pane.name}: a corner target drawn elsewhere (tiled)`).toEqual([])
}

/** A PNG the app wrote, read back in the app's main process as a bitmap. */
function readPng(path: string): Promise<Captured> {
  return launched!.app.evaluate(({ nativeImage }, path) => {
    const image = nativeImage.createFromPath(path)
    const { width, height } = image.getSize()
    return { ok: !image.isEmpty(), width, height, bitmap: image.toBitmap().toString('base64') }
  }, path)
}

test('a pane captures as its CSS viewport, untiled, at @3x, @2x and @1x', async () => {
  const { page, panes } = await openFixture()
  const hostScale = await page.evaluate(() => devicePixelRatio)
  test.info().annotations.push({ type: 'display scale', description: String(hostScale) })

  for (const pane of panes) {
    // Fit, the ad hoc default, draws every pane whole: the only case a capture is whole.
    expect(await wholeInWindow(page, pane.id), `${pane.name} drawn whole`).toBe(true)
    const id = await guestId(page, pane.id)
    await inGuest(
      id,
      `window.__disturbed = 0;
       addEventListener('resize', () => window.__disturbed++);
       matchMedia('(resolution: ${pane.dpr}dppx)').addEventListener('change', () => window.__disturbed++);
       0`
    )

    const captured = await capture(id, { width: pane.width, height: pane.height }, hostScale)

    expect(captured.ok, `${pane.name} captured`).toBe(true)
    expect({ width: captured.width, height: captured.height }, `${pane.name}'s image`).toEqual({
      width: pane.width,
      height: pane.height
    })
    // Rastered at the display's scale, whatever the pane emulates.
    expect(captured.scale, `${pane.name}'s raster scale`).toBeCloseTo(hostScale, 1)

    expectUntiled(captured, pane)

    // Capturing left the page alone: no resize, no change of resolution.
    await page.waitForTimeout(200)
    expect(await inGuest<number>(id, 'window.__disturbed'), `${pane.name} disturbed`).toBe(0)
  }
})

test('a pane not wholly in the window is refused, not stretched', async () => {
  const { page, panes } = await openFixture()
  // At 100% the canvas is wider than the 1280-wide window, so the Desktop pane runs off it.
  await sendRaw(sandbox.socketPath, requestLine('project.setZoom', { zoom: 100 }))
  const desktop = panes.find((pane) => pane.dpr === 1)!
  await expect.poll(() => wholeInWindow(page, desktop.id)).toBe(false)

  const captured = await capture(
    await guestId(page, desktop.id),
    { width: desktop.width, height: desktop.height },
    await page.evaluate(() => devicePixelRatio)
  )

  expect(captured).toMatchObject({ ok: false, reason: 'partial' })
})

/**
 * `breakpoint shot` end to end (#113): the command, the route and the service, on the
 * same 2× display. A @3x pane is the case #2 tiled on.
 */
test('breakpoint shot writes a @3x pane at its CSS viewport, untiled', async () => {
  const { panes } = await openFixture()
  const mobile = panes.find((pane) => pane.dpr === 3)!
  const out = join(sandbox.userDataDir, 'mobile.png')

  const shot = await runCli(sandbox, ['shot', '--pane', mobile.id, '-o', out, '--json'])

  expect(shot.stderr).toBe('')
  expect(shot.code).toBe(0)
  const result = JSON.parse(shot.stdout) as ShotResult
  expect(result).toMatchObject({ path: out, target: mobile.id, width: 390, height: 844, scale: 1 })
  const captured = await readPng(out)
  expect({ width: captured.width, height: captured.height }).toEqual({
    width: mobile.width,
    height: mobile.height
  })
  expectUntiled(captured, mobile)
})

test('breakpoint shot --all writes a labelled composite to the temp directory', async () => {
  const { panes } = await openFixture()
  const before = await runCli(sandbox, ['logs', '--json'])

  const started = Date.now()
  const shot = await runCli(sandbox, ['shot', '--all', '--json'])
  const elapsed = Date.now() - started

  expect(shot.stderr).toBe('')
  expect(shot.code).toBe(0)
  const result = JSON.parse(shot.stdout) as ShotResult
  try {
    test.info().annotations.push({
      type: 'shot --all, 3 panes, CLI round trip',
      description: `${elapsed} ms`
    })
    expect(result.path.startsWith(join(tmpdir(), 'breakpoint'))).toBe(true)
    expect(result.path.endsWith('-all.png')).toBe(true)
    expect(result.panes.map((pane) => pane.pane)).toEqual(panes.map((pane) => pane.id))
    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(1280)
    const captured = await readPng(result.path)
    expect({ width: captured.width, height: captured.height }).toEqual({
      width: result.width,
      height: result.height
    })
    // A screenshot is not a change: nothing reached the log.
    const after = await runCli(sandbox, ['logs', '--json'])
    expect(JSON.parse(after.stdout).cursor).toBe(JSON.parse(before.stdout).cursor)
  } finally {
    rmSync(result.path, { force: true })
  }
})

test('breakpoint shot refuses a pane not wholly in the window, exiting 2', async () => {
  const { page, panes } = await openFixture()
  await sendRaw(sandbox.socketPath, requestLine('project.setZoom', { zoom: 100 }))
  const desktop = panes.find((pane) => pane.dpr === 1)!
  await expect.poll(() => wholeInWindow(page, desktop.id)).toBe(false)

  const shot = await runCli(sandbox, ['shot', '--pane', desktop.id, '--json'])

  expect(shot.code).toBe(2)
  expect(shot.stdout).toBe('')
  expect(JSON.parse(shot.stderr).error.code).toBe('SHOT_FAILED')
})

/**
 * The in-app screenshot (#116): the pane header's button and ⌘⇧S both go through
 * `shot.take` with `clipboard`. The image lands on the clipboard and in the temp file
 * `shot` writes, the toolbar says "Copied · Reveal", Reveal shows the file, and nothing
 * reaches the event log.
 */
async function shotNotice(): Promise<StateSnapshot['shot']> {
  const state = await runCli(sandbox, ['state', '--json'])
  return (JSON.parse(state.stdout) as StateSnapshot).shot
}

function clipboardHasPng(): Promise<boolean> {
  return launched!.app.evaluate(async ({ clipboard }) => clipboard.has('image/png'))
}

test('the pane header copies a pane to the clipboard, and Reveal shows its file', async () => {
  const { page } = await openFixture()
  await launched!.app.evaluate(async ({ clipboard }) => clipboard.writeText('before'))
  // The file manager is the OS's: stand in for it rather than open one.
  await launched!.app.evaluate(({ shell }) => {
    const revealed: string[] = []
    ;(globalThis as { revealed?: string[] }).revealed = revealed
    shell.showItemInFolder = (path: string) => void revealed.push(path)
  })
  const before = await runCli(sandbox, ['logs', '--json'])

  const button = page.getByTestId('pane-screenshot').first()
  const pane = await button.getAttribute('data-pane')
  await button.click()

  const notice = page.getByTestId('shot-notice')
  await expect(notice).toHaveAttribute('data-outcome', 'copied')
  await expect(notice).toContainText('Copied')
  const shot = await shotNotice()
  expect(shot).toMatchObject({ outcome: 'copied', target: pane })
  const path = shot?.outcome === 'copied' ? shot.path : ''
  try {
    expect(path.startsWith(join(tmpdir(), 'breakpoint'))).toBe(true)
    expect(path.endsWith(`-${pane}.png`)).toBe(true)
    expect((await readPng(path)).ok).toBe(true)
    expect(await clipboardHasPng()).toBe(true)

    await page.getByTestId('shot-reveal').click()
    await expect
      .poll(() =>
        launched!.app.evaluate(() => (globalThis as { revealed?: string[] }).revealed ?? [])
      )
      .toEqual([path])

    // A screenshot is not a change: nothing reached the log.
    const after = await runCli(sandbox, ['logs', '--json'])
    expect(JSON.parse(after.stdout).cursor).toBe(JSON.parse(before.stdout).cursor)
    // And the confirmation goes away by itself.
    await expect(notice).toHaveCount(0, { timeout: 10_000 })
  } finally {
    rmSync(path, { force: true })
  }
})

test('Reveal reports a file manager failure even when the PNG exists', async () => {
  const { page } = await openFixture()
  await launched!.app.evaluate(({ shell }) => {
    shell.showItemInFolder = () => {
      throw new Error('file manager unavailable')
    }
  })
  await page.getByTestId('pane-screenshot').first().click()
  const notice = page.getByTestId('shot-notice')
  const reveal = page.getByTestId('shot-reveal')
  await expect(reveal).toBeVisible()
  const path = await notice.getAttribute('title')
  try {
    await reveal.click()
    await expect(notice).toContainText('could not reveal: file manager unavailable')
  } finally {
    if (path) rmSync(path, { force: true })
  }
})

test('⌘⇧S copies the composite to the clipboard through the menu', async () => {
  const { page } = await openFixture()
  await launched!.app.evaluate(async ({ clipboard }) => clipboard.writeText('before'))

  await launched!.app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById('screenshot-all')
    if (item?.accelerator !== 'CommandOrControl+Shift+S') throw new Error('no ⌘⇧S item')
    item.click()
  })

  await expect(page.getByTestId('shot-notice')).toHaveAttribute('data-outcome', 'copied')
  const shot = await shotNotice()
  expect(shot).toMatchObject({ outcome: 'copied', target: 'all' })
  const path = shot?.outcome === 'copied' ? shot.path : ''
  try {
    expect(path.endsWith('-all.png')).toBe(true)
    expect((await readPng(path)).ok).toBe(true)
    expect(await clipboardHasPng()).toBe(true)
  } finally {
    rmSync(path, { force: true })
  }
})

/**
 * A page that paints no background (#130): `capturePage()` leaves it transparent, which
 * the composite drew black and a pane's PNG left see-through. Every capture is flattened
 * onto the canvas the pane shows behind the page: white, or Chromium's dark canvas for a
 * page whose `color-scheme` is dark.
 */
function alphaAt(captured: Captured, x: number, y: number): number {
  return Buffer.from(captured.bitmap!, 'base64')[(y * captured.width! + x) * 4 + 3]
}

/** Some pixel in the top-left text block is dark: the text is there, not lost in black. */
function hasText(at: (x: number, y: number) => Rgb, left: number, top: number): boolean {
  for (let y = top; y < top + 30; y++) {
    for (let x = left; x < left + 120; x++) if (at(x, y).every((c) => c < 96)) return true
  }
  return false
}

test('a page with no background shoots opaque and white, single and composite', async () => {
  launched = await launchApp(sandbox)
  const panes = await openPanes(BARE.light)
  const mobile = panes.find((pane) => pane.dpr === 3)!
  const out = join(sandbox.userDataDir, 'bare.png')

  const single = await runCli(sandbox, ['shot', '--pane', mobile.id, '-o', out, '--json'])
  expect(single.code).toBe(0)
  const captured = await readPng(out)
  const at = pixels(captured)
  expect(hasText(at, 0, 0), 'the text is drawn').toBe(true)
  // Behind the text, and on the bare page below it.
  expect(at(4, 4), 'behind the text').toEqual([255, 255, 255])
  expect(at(mobile.width / 2, mobile.height / 2)).toEqual([255, 255, 255])
  for (const [x, y] of [
    [0, 0],
    [mobile.width / 2, mobile.height / 2],
    [mobile.width - 1, mobile.height - 1]
  ]) {
    expect(alphaAt(captured, x, y), `alpha at ${x},${y}`).toBe(255)
  }

  const all = await runCli(sandbox, ['shot', '--all', '--json'])
  expect(all.code).toBe(0)
  const result = JSON.parse(all.stdout) as ShotResult
  try {
    const composite = await readPng(result.path)
    const atComposite = pixels(composite)
    const layout = compositeLayout(panes, 1280)
    for (const [index, { image }] of layout.panes.entries()) {
      const middle = atComposite(
        image.x + Math.floor(image.width / 2),
        image.y + Math.floor(image.height / 2)
      )
      expect(middle, `${panes[index].name} in the composite`).toEqual([255, 255, 255])
    }
  } finally {
    rmSync(result.path, { force: true })
  }
})

test('a page declaring color-scheme: dark with no background shoots on the dark canvas', async () => {
  launched = await launchApp(sandbox)
  const panes = await openPanes(BARE.dark)
  const mobile = panes.find((pane) => pane.dpr === 3)!
  const out = join(sandbox.userDataDir, 'bare-dark.png')

  const shot = await runCli(sandbox, ['shot', '--pane', mobile.id, '-o', out, '--json'])

  expect(shot.code).toBe(0)
  const captured = await readPng(out)
  const middle = pixels(captured)(mobile.width / 2, mobile.height / 2)
  expect(middle, 'the dark canvas').toEqual([18, 18, 18])
  expect(alphaAt(captured, mobile.width / 2, mobile.height / 2)).toBe(255)
})
