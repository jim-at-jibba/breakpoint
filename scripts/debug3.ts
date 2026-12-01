import { resolve, join } from 'node:path'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
const ROOT = process.cwd()
const H = await import(resolve(ROOT, 'e2e/harness.ts'))
const F = await import(resolve(ROOT, 'e2e/fixture.ts'))
const PR = await import(resolve(ROOT, 'src/shared/project.ts'))
const SS = await import(resolve(ROOT, 'src/shared/scroll-sync.ts'))
const out = '/home/jamesgbest/.local/state/factory/jim-at-jibba-breakpoint/96/proof'
const log = (s: string) => { console.log(s); appendFileSync(`${out}/debug3-run.log`, s + '\n') }
writeFileSync(`${out}/debug3-run.log`, '')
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
  await open(); await w.waitForTimeout(2500)
  const ids = await Promise.all(project.panes.map((p:any)=>gid(w,p.id)))
  await launched.app.evaluate(({ webContents }: any, ids: number[]) => {
    const ev: any[] = []; Reflect.set(globalThis, '__ev', ev)
    ids.forEach((id, i) => webContents.fromId(id).debugger.on('message', (_e: any, m: string, p: any) => { if (m === 'Runtime.bindingCalled') ev.push([Date.now()%100000, i, JSON.parse(p.payload).type, Math.round(JSON.parse(p.payload).top ?? -1), p.executionContextId]); if (m==='Runtime.executionContextsCleared'||m==='Runtime.executionContextDestroyed') ev.push([Date.now()%100000,i,m]) }))
  }, ids)
  const dump = async () => JSON.stringify(await launched.app.evaluate(() => Reflect.get(globalThis,'__ev').splice(0)))
  const heights = await pos(w); log('settled heights: ' + JSON.stringify(heights))
  const lead = project.panes[2].id
  for (const ratio of [0.3, 0.75, 1, 0]) {
    await inPane(w, lead, `scrollTo(0, Math.round((document.scrollingElement.scrollHeight-innerHeight)*${ratio})); 0`)
    await w.waitForTimeout(900)
    const p = await pos(w)
    log(`leader (pane 3) at ratio ${ratio}: ` + JSON.stringify(p.map((x:any)=>({top:x.top,max:x.max,ratio:+(x.top/x.max).toFixed(3)}))))
    log('  events: ' + await dump())
    await w.screenshot({ path: `${out}/dbg3-${String(ratio).replace('.','_')}.png` })
  }
} catch (e) { log('ERROR ' + e) } finally { await H.closeApp(launched); sandbox.dispose(); await fixture.close() }
