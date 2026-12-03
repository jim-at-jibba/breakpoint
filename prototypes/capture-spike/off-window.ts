// The guest capture of a pane partly outside the window, at 100% zoom on a 2x display.
//   npx vite-node prototypes/capture-spike/off-window.ts
import { resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli, sendRaw, requestLine } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = `/tmp/proof-2/evidence/offscreen`
mkdirSync(out, { recursive: true })
const fixture = await startFixture()
const sandbox = new Sandbox()
const launched = await launchApp(sandbox, ['--force-device-scale-factor=1.25'])
try {
  const page = await launched.app.firstWindow()
  await runCli(sandbox, ['open', `${fixture.a}/`, '--wait', '--json'])
  const zoom = await sendRaw(sandbox.socketPath, requestLine('project.setZoom', { zoom: 100 }))
  if (!zoom.ok) throw new Error(zoom.error.message)
  const st = JSON.parse((await runCli(sandbox, ['state', '--json'])).stdout)
  await page.waitForTimeout(1000)
  const desktop = st.project.panes.find((p: any) => p.dpr === 1)
  const wv = page.locator(`webview[data-pane="${desktop.id}"]`)
  const id = await wv.evaluate((e: any) => e.getWebContentsId())
  const probe = async (name: string, expr: string) => {
    const res = await launched.app.evaluate(new Function('electron', 'a', `const wc = electron.webContents.fromId(a.id); return (async () => { ${expr} })().then(img => { const r = img.resize({ width: 1440, height: 900 }); const b = r.toBitmap(); const px = (x, y) => { const o = (y * 1440 + x) * 4; return [b[o+2], b[o+1], b[o]] }; return { raw: img.getSize(), corner: px(1420, 880), swatch: px(1420, 20), png: r.toPNG().toString('base64') } })`) as any, { id })
    writeFileSync(`${out}/${name}.png`, Buffer.from(res.png, 'base64'))
    console.log(name, JSON.stringify({ raw: res.raw, corner: res.corner, swatch: res.swatch }), await wv.evaluate((e: any) => { const b = e.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.right), innerWidth] }))
  }
  await probe('partly-offscreen', `return wc.capturePage()`)
  await probe('partly-offscreen-invalidate', `wc.invalidate(); await new Promise(r => setTimeout(r, 200)); return wc.capturePage()`)
  await probe('partly-offscreen-stayHidden', `return wc.capturePage(undefined, { stayHidden: true, stayAwake: true })`)
  // push it fully off-screen
  await page.locator('[data-testid="canvas"]').evaluate((c: any) => { const s = c.closest('[data-testid="canvas"]'); (document.scrollingElement as any).scrollLeft = 0 })
  await page.locator(`[data-testid="pane"][data-pane="${st.project.panes[0].id}"]`).evaluate((e: any) => e.scrollIntoView({ inline: 'start' }))
  await page.waitForTimeout(300)
  await probe('after-scroll', `return wc.capturePage()`)
  await page.locator(`[data-testid="pane"][data-pane="${desktop.id}"]`).evaluate((e: any) => e.scrollIntoView({ inline: 'end' }))
  await page.waitForTimeout(500)
  await probe('scrolled-into-view', `return wc.capturePage()`)
  await page.setViewportSize?.({ width: 600, height: 400 }).catch(() => {})
} finally {
  await closeApp(launched)
  sandbox.dispose()
  await fixture.close()
}
