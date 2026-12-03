// Every candidate on every pane of the ad hoc project. Build first (npx electron-vite build), then from the repo root:
//   npx vite-node prototypes/capture-spike/candidates.ts <force-device-scale-factor>
// Writes /tmp/proof-2/evidence/display-<factor>x/.
import { resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const scale = process.argv[2] ?? '2'
const out = `/tmp/proof-2/evidence/display-${scale}x`
mkdirSync(out, { recursive: true })

const fixture = await startFixture()
const sandbox = new Sandbox()
const launched = await launchApp(sandbox, [`--force-device-scale-factor=${scale}`])
const results: any[] = []
try {
  const page = await launched.app.firstWindow()
  const r = await runCli(sandbox, ['open', `${fixture.a}/`, '--wait', '--json'])
  if (r.code !== 0) throw new Error(r.stderr + r.stdout)
  const st = JSON.parse((await runCli(sandbox, ['state', '--json'])).stdout)
  await page.waitForTimeout(1000)
  await page.screenshot({ path: `${out}/window.png` })
  const panes = st.project.panes
  for (const pane of panes) {
    const id = await page.locator(`webview[data-pane="${pane.id}"]`).evaluate((e: any) => e.getWebContentsId())
    const box = await page.locator(`webview[data-pane="${pane.id}"]`).evaluate((e: any) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height } })
    const tag = `${pane.name.replace(/\W+/g, '-')}-${pane.width}x${pane.height}@${pane.dpr}x`
    const run = (name: string, fn: string, arg: any) =>
      launched.app.evaluate(new Function('electron', 'arg', `return (${fn})(electron, arg)`) as any, arg)
        .then(async (res: any) => {
          writeFileSync(`${out}/${tag}-${name}.png`, Buffer.from(res.png, 'base64'))
          const { png, ...rest } = res
          results.push({ pane: tag, candidate: name, ...rest })
          console.log(tag, name, JSON.stringify(rest))
        }, (e: any) => { results.push({ pane: tag, candidate: name, error: String(e) }); console.log(tag, name, 'ERROR', String(e)) })

    const probe = `async (wc, png) => {
      const { nativeImage } = require('electron')
      const img = nativeImage.createFromBuffer(Buffer.from(png, 'base64'))
      const { width, height } = img.getSize()
      const bmp = img.toBitmap()
      const px = (x, y) => { const o = (y * width + x) * 4; return [bmp[o+2], bmp[o+1], bmp[o]] }
      const red = (p) => p[0] > 180 && p[1] < 90 && p[2] < 90
      let redRows = 0
      const xs = 10
      for (let y = 0; y < height; y++) if (red(px(xs, y))) redRows++
      return { width, height, bottomLeft: px(5, height - 5), bottomRight: px(width - 5, height - 5), redRowsAtX10: redRows }
    }`
    const cdp = (params: string) => `async ({ webContents, nativeImage }, { id, w, h, dpr }) => {
      const wc = webContents.fromId(id)
      const t = Date.now()
      const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', ${params})
      const ms = Date.now() - t
      const img = nativeImage.createFromBuffer(Buffer.from(data, 'base64'))
      const { width, height } = img.getSize()
      const bmp = img.toBitmap()
      const px = (x, y) => { const o = (y * width + x) * 4; return [bmp[o+2], bmp[o+1], bmp[o]] }
      const red = (p) => p[0] > 180 && p[1] < 90 && p[2] < 90
      let redRows = 0
      for (let y = 0; y < height; y++) if (red(px(10, y))) redRows++
      return { ms, width, height, bottomLeft: px(5, height - 5), bottomRight: px(width - 5, height - 5), redRowsAtX10: redRows, png: data }
    }`
    const arg = { id, w: pane.width, h: pane.height, dpr: pane.dpr }
    await run('A-plain', cdp(`{ format: 'png' }`), arg)
    await run('B-clip-scale', cdp(`{ format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 1 / dpr } }`), arg)
    await run('B2-clip-scale1', cdp(`{ format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 1 } }`), arg)
    await run('C-beyond-viewport', cdp(`{ format: 'png', captureBeyondViewport: true }`), arg)
    await run('C2-beyond-viewport-clip-scale', cdp(`{ format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height: h, scale: 1 / dpr } }`), arg)
    await run('C3-fromSurface-false', cdp(`{ format: 'png', fromSurface: false }`), arg)
    // D: emulation cleared, then restored
    await run('D-emulation-cleared', `async ({ webContents, nativeImage }, { id, w, h, dpr, mobile }) => {
      const wc = webContents.fromId(id)
      const t = Date.now()
      await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride')
      const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png' })
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile })
      const ms = Date.now() - t
      const img = nativeImage.createFromBuffer(Buffer.from(data, 'base64'))
      const { width, height } = img.getSize()
      const bmp = img.toBitmap()
      const px = (x, y) => { const o = (y * width + x) * 4; return [bmp[o+2], bmp[o+1], bmp[o]] }
      const red = (p) => p[0] > 180 && p[1] < 90 && p[2] < 90
      let redRows = 0
      for (let y = 0; y < height; y++) if (red(px(10, y))) redRows++
      return { ms, width, height, bottomLeft: px(5, height - 5), bottomRight: px(width - 5, height - 5), redRowsAtX10: redRows, png: data }
    }`, { ...arg, mobile: pane.mobile })
    // E: guest webContents.capturePage()
    await run('E-guest-capturePage', `async ({ webContents }, { id, w, h }) => {
      const wc = webContents.fromId(id)
      const t = Date.now()
      const img0 = await wc.capturePage()
      const ms = Date.now() - t
      const s0 = img0.getSize()
      const img = img0.resize({ width: w, height: h, quality: 'best' })
      const { width, height } = img.getSize()
      const bmp = img.toBitmap()
      const px = (x, y) => { const o = (y * width + x) * 4; return [bmp[o+2], bmp[o+1], bmp[o]] }
      const red = (p) => p[0] > 180 && p[1] < 90 && p[2] < 90
      let redRows = 0
      for (let y = 0; y < height; y++) if (red(px(10, y))) redRows++
      return { ms, raw: s0, width, height, bottomLeft: px(5, height - 5), bottomRight: px(width - 5, height - 5), redRowsAtX10: redRows, png: img0.toPNG().toString('base64') }
    }`, arg)
    // F: host capturePage cropped to the pane's drawn box
    await run('F-host-capturePage', `async ({ BrowserWindow }, { box, w, h }) => {
      const win = BrowserWindow.getAllWindows().find((c) => c.isVisible())
      const t = Date.now()
      const rect = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
      const img0 = await win.webContents.capturePage(rect)
      const ms = Date.now() - t
      const s0 = img0.getSize()
      const img = img0.resize({ width: w, height: h, quality: 'best' })
      const { width, height } = img.getSize()
      const bmp = img.toBitmap()
      const px = (x, y) => { const o = (y * width + x) * 4; return [bmp[o+2], bmp[o+1], bmp[o]] }
      const red = (p) => p[0] > 180 && p[1] < 90 && p[2] < 90
      let redRows = 0
      for (let y = 0; y < height; y++) if (red(px(10, y))) redRows++
      return { ms, rect, raw: s0, width, height, bottomLeft: px(5, height - 5), bottomRight: px(width - 5, height - 5), redRowsAtX10: redRows, png: img0.toPNG().toString('base64') }
    }`, { ...arg, box })
  }
  writeFileSync(`${out}/results.json`, JSON.stringify(results, null, 2))
} finally {
  await closeApp(launched)
  sandbox.dispose()
  await fixture.close()
}
