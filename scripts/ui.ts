import { resolve } from 'node:path'
import { writeFileSync, existsSync, statSync, readFileSync, rmSync } from 'node:fs'
const ROOT = process.cwd()
const OUT = '/home/jamesgbest/.local/state/factory/jim-at-jibba-breakpoint/116/proof'
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const fixture = await startFixture()
const sandbox = new Sandbox()
const launched = await launchApp(sandbox)
const log: string[] = []
const say = (s: string) => { console.log(s); log.push(s) }
import { execFileSync } from 'node:child_process'
const clip = async () => {
  await new Promise((r) => setTimeout(r, 800))
  const has = await launched.app.evaluate(async ({ clipboard }: any) => ({ hasPng: await clipboard.has('image/png'), hasText: await clipboard.has('text/plain') }))
  let types = '', png = Buffer.alloc(0)
  try { types = execFileSync('wl-paste', ['--list-types']).toString().trim().replace(/\n/g, ',') } catch (e: any) { types = 'wl-paste failed: ' + e.message.slice(0, 80) }
  try { if (types.includes('image/png')) png = execFileSync('wl-paste', ['--type', 'image/png'], { maxBuffer: 1 << 28 }) } catch {}
  try {
    const b64 = await launched.app.evaluate(async ({ clipboard }: any) => {
      const items = await clipboard.read(); const blob = await items[0].getType('image/png')
      return Buffer.from(await blob.arrayBuffer()).toString('base64')
    })
    png = Buffer.from(b64, 'base64')
  } catch (e: any) { console.log('clipboard.read failed', e.message.slice(0, 100)) }
  const size = png.length > 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : null
  return { ...has, wlTypes: types, size, png: png.toString('base64') }
}
try {
  const page = await launched.app.firstWindow()
  const r = await runCli(sandbox, ['open', `${fixture.a}/`, '--wait', '--json'])
  say('open exit=' + r.code)
  await page.waitForTimeout(1500)
  await launched.app.evaluate(async ({ clipboard, shell }: any) => {
    clipboard.writeText('before')
    const revealed: string[] = []; (globalThis as any).revealed = revealed
    shell.showItemInFolder = (p: string) => void revealed.push(p)
  })
  say('clipboard before: ' + JSON.stringify(await clip().then(({png, ...r}) => r)))
  const logs0 = JSON.parse((await runCli(sandbox, ['logs', '--json'])).stdout)
  say('log cursor before: ' + logs0.cursor)
  await page.screenshot({ path: `${OUT}/01-before.png` })

  // pane header
  const btn = page.getByTestId('pane-screenshot').first()
  await btn.hover(); await page.screenshot({ path: `${OUT}/02-pane-header-button.png` })
  say('pane-screenshot button: title/aria=' + (await btn.getAttribute('aria-label') ?? await btn.getAttribute('title')) + ' text=' + (await btn.textContent()))
  await btn.click()
  const notice = page.getByTestId('shot-notice')
  await notice.waitFor({ timeout: 10000 })
  await page.screenshot({ path: `${OUT}/03-pane-copied-toolbar.png` })
  say('notice text: ' + (await notice.textContent()) + ' outcome=' + await notice.getAttribute('data-outcome'))
  let st = JSON.parse((await runCli(sandbox, ['state', '--json'])).stdout)
  say('state.shot: ' + JSON.stringify(st.shot))
  const c1 = await clip()
  say('clipboard after pane: ' + JSON.stringify({hasPng:c1.hasPng,hasText:c1.hasText}) + ' (read via Electron clipboard.read) ' + ' size=' + JSON.stringify(c1.size))
  writeFileSync(`${OUT}/clipboard-pane.png`, Buffer.from(c1.png, 'base64')); say('clipboard bytes == temp file bytes: ' + Buffer.from(c1.png,'base64').equals(readFileSync(st.shot.path)))
  const p1 = st.shot.path
  say(`temp file ${p1} exists=${existsSync(p1)} bytes=${existsSync(p1) ? statSync(p1).size : 0}`)
  if (existsSync(p1)) { const b = readFileSync(p1); say('PNG magic ok=' + (b.subarray(1, 4).toString() === 'PNG')); writeFileSync(`${OUT}/tempfile-pane.png`, b) }
  await page.getByTestId('shot-reveal').click()
  await page.waitForTimeout(500)
  say('Reveal -> shell.showItemInFolder called with: ' + JSON.stringify(await launched.app.evaluate(() => (globalThis as any).revealed)))
  const logs1 = JSON.parse((await runCli(sandbox, ['logs', '--json'])).stdout)
  say('log cursor after pane shot: ' + logs1.cursor + ' entries=' + JSON.stringify(logs1.entries ?? logs1.events ?? null)?.slice(0, 200))
  await notice.waitFor({ state: 'detached', timeout: 12000 })
  say('notice dismissed by itself')
  await page.screenshot({ path: `${OUT}/04-notice-gone.png` })

  // shortcut: real key press
  await launched.app.evaluate(async ({ clipboard }: any) => clipboard.writeText('before2'))
  await page.bringToFront()
  await page.keyboard.press('Control+Shift+S')
  let ok = true
  await notice.waitFor({ timeout: 4000 }).catch(() => { ok = false })
  say('real Ctrl+Shift+S keypress produced notice: ' + ok)
  if (!ok) {
    say('keypress did not reach the menu accelerator under automation; invoking the menu item (id screenshot-all) as the accelerator does')
    say('menu item: ' + JSON.stringify(await launched.app.evaluate(({ Menu }: any) => { const i = Menu.getApplicationMenu()?.getMenuItemById('screenshot-all'); const r = { label: i?.label, accelerator: i?.accelerator }; i?.click(); return r })))
    await notice.waitFor({ timeout: 10000 })
  }
  await page.screenshot({ path: `${OUT}/05-shortcut-copied-toolbar.png` })
  st = JSON.parse((await runCli(sandbox, ['state', '--json'])).stdout)
  say('state.shot: ' + JSON.stringify(st.shot))
  const c2 = await clip()
  say('clipboard after composite: ' + JSON.stringify({hasPng:c2.hasPng,hasText:c2.hasText}) + ' (read via Electron clipboard.read) ' + ' size=' + JSON.stringify(c2.size))
  writeFileSync(`${OUT}/clipboard-composite.png`, Buffer.from(c2.png, 'base64')); say('clipboard bytes == temp file bytes: ' + Buffer.from(c2.png,'base64').equals(readFileSync(st.shot.path)))
  const p2 = st.shot.path
  say(`temp file ${p2} exists=${existsSync(p2)} bytes=${existsSync(p2) ? statSync(p2).size : 0}`)
  if (existsSync(p2)) writeFileSync(`${OUT}/tempfile-composite.png`, readFileSync(p2))
  const logs2 = JSON.parse((await runCli(sandbox, ['logs', '--json'])).stdout)
  say('log cursor after composite: ' + logs2.cursor)
  say('log JSON: ' + JSON.stringify(logs2).slice(0, 300))
  rmSync(p1, { force: true }); rmSync(p2, { force: true })
} finally {
  writeFileSync(`${OUT}/ui-run.log`, log.join('\n') + '\n')
  await closeApp(launched); sandbox.dispose(); await fixture.close()
}
