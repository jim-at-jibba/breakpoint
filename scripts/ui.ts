import { resolve, join } from 'node:path'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
const ROOT = process.cwd()
const H = await import(resolve(ROOT, 'e2e/harness.ts'))
const F = await import(resolve(ROOT, 'e2e/fixture.ts'))
const PR = await import(resolve(ROOT, 'src/shared/project.ts'))
const SS = await import(resolve(ROOT, 'src/shared/scroll-sync.ts'))
const out = '/home/jamesgbest/.local/state/factory/jim-at-jibba-breakpoint/96/proof'
const log = (s: string) => { console.log(s); appendFileSync(`${out}/ui-run.log`, s + '\n') }
writeFileSync(`${out}/ui-run.log`, '')
const fixture = await F.startFixture()
const sandbox = new H.Sandbox()
let launched = await H.launchApp(sandbox)
const repos = mkdtempSync(join(tmpdir(), 'bp-repos-'))
const path = join(repos, 'shop'); mkdirSync(path)
const base = PR.createProject(realpathSync.native(path))
const project = { ...base, startUrl: `${fixture.a}${F.TALL_PATH}`, allowedOrigins: [fixture.a],
  panes: [...base.panes, ...base.panes.map((p: any) => ({ ...p, id: PR.newPaneId() }))] }
mkdirSync(join(sandbox.userDataDir, 'projects'), { recursive: true })
writeFileSync(join(sandbox.userDataDir, 'projects', PR.projectFileName(project.repoPath)), JSON.stringify(PR.writeProjectFile(project)))
const state = async () => JSON.parse((await H.runCli(sandbox, ['state', '--json'])).stdout)
const route = async (r: string, p?: unknown) => (await H.sendRaw(sandbox.socketPath, H.requestLine(r, p)))
const gid = (w: any, id: string) => w.locator(`webview[data-pane="${id}"]`).evaluate((e: any) => e.getWebContentsId())
const inPane = async (w: any, id: string, script: string) => { const g = await gid(w, id); return launched.app.evaluate(({ webContents }: any, a: any) => webContents.fromId(a.g).executeJavaScript(a.script), { g, script }) }
const pos = async (w: any) => Promise.all(project.panes.map((p: any) => inPane(w, p.id, `({top:Math.round(scrollY),max:document.scrollingElement.scrollHeight-innerHeight})`)))
const settings = () => readFileSync(join(sandbox.userDataDir, 'settings.json'), 'utf8')
async function open() { const r = await H.runCli(sandbox, ['.', '--json'], project.repoPath); log(`open code=${r.code}`)
  for (let i=0;i<100;i++){ const s = await state(); if (project.panes.every((p:any)=>s.panes[p.id]?.load==='loaded'&&s.panes[p.id]?.attachment==='attached')) return; await new Promise(r=>setTimeout(r,200)) } throw new Error('not loaded') }
try {
  const w = await launched.app.firstWindow()
  await w.setViewportSize({ width: 1600, height: 900 })
  await open(); await w.waitForTimeout(800)
  let s = await state()
  log('default scrollSync: ' + JSON.stringify(s.scrollSync))
  log('degraded causes: ' + JSON.stringify(project.panes.map((p:any)=>s.panes[p.id].degraded)))
  log('before scroll positions: ' + JSON.stringify(await pos(w)))
  await w.screenshot({ path: `${out}/01-on-initial.png` })
  const t0 = Date.now()
  await inPane(w, project.panes[0].id, 'scrollTo(0, document.scrollingElement.scrollHeight); 0')
  let p: any[] = []
  for (;;) { p = await pos(w); if (p.every((x: any) => x.max - x.top <= 2)) break; if (Date.now()-t0>3000) break; await new Promise(r=>setTimeout(r,25)) }
  log(`all at bottom after ${Date.now()-t0} ms: ` + JSON.stringify(p))
  await w.waitForTimeout(800); const p2 = await pos(w)
  log('800ms later (no oscillation): ' + JSON.stringify(p2) + ' equal=' + (JSON.stringify(p)===JSON.stringify(p2)))
  await w.screenshot({ path: `${out}/02-on-after-bottom.png` })
  // proportional midpoint
  await inPane(w, project.panes[0].id, 'scrollTo(0, (document.scrollingElement.scrollHeight-innerHeight)/2); 0')
  await w.waitForTimeout(800); const pm = await pos(w)
  log('midpoint ratios: ' + JSON.stringify(pm.map((x:any)=>+(x.top/x.max).toFixed(3))) + ' ' + JSON.stringify(pm))
  await w.screenshot({ path: `${out}/03-on-midpoint.png` })
  // toggle off via UI
  await w.getByTestId('scroll-sync').click(); await w.waitForTimeout(400)
  log('aria-pressed after click: ' + await w.getByTestId('scroll-sync').getAttribute('aria-pressed'))
  log('state.scrollSync: ' + JSON.stringify((await state()).scrollSync))
  log('settings.json: ' + settings())
  await w.screenshot({ path: `${out}/04-off.png` })
  await inPane(w, project.panes[0].id, 'scrollTo(0, 0); 0'); await w.waitForTimeout(1500)
  const poff = await pos(w); log('off: leader to top, positions: ' + JSON.stringify(poff))
  await w.screenshot({ path: `${out}/05-off-after-scroll.png` })
  // route
  log('route app.setScrollSync {enabled:true}: ' + JSON.stringify(await route('app.setScrollSync', { enabled: true })))
  await w.waitForTimeout(300)
  log('toggle aria-pressed after route: ' + await w.getByTestId('scroll-sync').getAttribute('aria-pressed'))
  log('route app.setScrollSync {enabled:false}: ' + JSON.stringify(await route('app.setScrollSync', { enabled: false })))
  log('route bad params: ' + JSON.stringify(await route('app.setScrollSync', { enabled: 'x' })))
  log('settings.json: ' + settings())
  // restart persists
  await H.closeApp(launched); launched = await H.launchApp(sandbox)
  const w2 = await launched.app.firstWindow(); await w2.setViewportSize({ width: 1600, height: 900 })
  await open(); await w2.waitForTimeout(800)
  log('after restart scrollSync: ' + JSON.stringify((await state()).scrollSync) + ' aria-pressed=' + await w2.getByTestId('scroll-sync').getAttribute('aria-pressed'))
  await w2.screenshot({ path: `${out}/06-off-after-restart.png` })
  await route('app.setScrollSync', { enabled: true })
  // isolation
  const id0 = project.panes[0].id
  log('main world: ' + JSON.stringify(await inPane(w2, id0, `[typeof window.pageGlobal, typeof window[${JSON.stringify(SS.SCROLL_BINDING)}], typeof window[${JSON.stringify(SS.SCROLL_APPLY)}]]`)))
  // degraded: remove binding then reload so install report never arrives
  const g = await gid(w2, id0)
  await launched.app.evaluate(async ({ webContents }: any, a: any) => {
    const gc = webContents.fromId(a.g)
    await gc.debugger.sendCommand('Runtime.removeBinding', { name: a.b })
    gc.reload()
  }, { g, b: SS.SCROLL_BINDING })
  await w2.waitForTimeout(4500)
  s = await state()
  log('degraded after binding removed + reload: ' + JSON.stringify(s.panes[id0].degraded))
  log('other panes degraded: ' + JSON.stringify(project.panes.slice(1).map((q:any)=>s.panes[q.id].degraded.length)))
  await w2.screenshot({ path: `${out}/07-degraded-pane.png` })
  const lg = await H.runCli(sandbox, ['logs', '--json']); writeFileSync(`${out}/degraded-logs.json`, lg.stdout)
  writeFileSync(`${out}/degraded-state.json`, JSON.stringify(s, null, 2))
  log('logs mention: ' + (lg.stdout.match(/scrollFailed[^"]*/g) || []).slice(0,2).join(' | '))
} catch (e) { log('ERROR ' + e) } finally { await H.closeApp(launched); sandbox.dispose(); await fixture.close() }
