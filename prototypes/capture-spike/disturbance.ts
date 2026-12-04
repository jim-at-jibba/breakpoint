// Whether each candidate fires resize or resolution changes in the page, at 100% zoom.
//   npx vite-node prototypes/capture-spike/disturbance.ts [force-device-scale-factor]
import { resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli, sendRaw, requestLine } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const scale = process.argv[2]
const out = `/tmp/proof-2/evidence/disturbance-${scale ?? 'native'}`
mkdirSync(out, { recursive: true })
const fixture = await startFixture()
const sandbox = new Sandbox()
const launched = await launchApp(sandbox, scale ? [`--force-device-scale-factor=${scale}`] : [])
try {
  const page = await launched.app.firstWindow()
  const r = await runCli(sandbox, ['open', `${fixture.a}/`, '--wait', '--json'])
  if (r.code !== 0) throw new Error(r.stderr + r.stdout)
  const zoom = await sendRaw(sandbox.socketPath, requestLine('project.setZoom', { zoom: 100 }))
  if (!zoom.ok) throw new Error(zoom.error.message)
  const st = JSON.parse((await runCli(sandbox, ['state', '--json'])).stdout)
  await page.waitForTimeout(1000)
  await page.screenshot({ path: `${out}/window.png` })
  const ev = (id: number, s: string) => launched.app.evaluate(({ webContents }, { id, s }) => webContents.fromId(id)!.executeJavaScript(s), { id, s })
  for (const pane of st.project.panes) {
    const wv = page.locator(`webview[data-pane="${pane.id}"]`)
    const id = await wv.evaluate((e: any) => e.getWebContentsId())
    const box = await wv.evaluate((e: any) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, onScreen: b.right > 0 && b.left < innerWidth && b.bottom > 0 && b.top < innerHeight } })
    const tag = `${pane.name}@${pane.dpr}x`
    await ev(id, `window.__r = 0; window.__mq = 0; addEventListener('resize', () => window.__r++); matchMedia('(resolution: ${pane.dpr}dppx)').addEventListener('change', () => window.__mq++); 0`)
    const candidates: Record<string, string> = {
      clipScale: `wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: a.w, height: a.h, scale: 1 / a.dpr } }).then(r => r.data)`,
      beyond: `wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }).then(r => r.data)`,
      cleared: `wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').then(() => wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png' })).then(async r => { await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: a.w, height: a.h, deviceScaleFactor: a.dpr, mobile: a.mobile }); return r.data })`,
      guestCapturePage: `wc.capturePage().then(i => i.resize({ width: a.w, height: a.h, quality: 'best' }).toPNG().toString('base64'))`
    }
    for (const [name, expr] of Object.entries(candidates)) {
      const data = await launched.app.evaluate(new Function('electron', 'a', `const wc = electron.webContents.fromId(a.id); return ${expr}`) as any, { id, w: pane.width, h: pane.height, dpr: pane.dpr, mobile: pane.mobile })
      await page.waitForTimeout(300)
      const seen = await ev(id, `({ resizes: window.__r, mqChanges: window.__mq, inner: [innerWidth, innerHeight, devicePixelRatio] })`)
      await ev(id, `window.__r = 0; window.__mq = 0; 0`)
      writeFileSync(`${out}/${tag}-${name}.png`, Buffer.from(data, 'base64'))
      console.log(tag, JSON.stringify(box), name, JSON.stringify(seen))
    }
  }
} finally {
  await closeApp(launched)
  sandbox.dispose()
  await fixture.close()
}
