import { resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli, sendRaw, requestLine } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = '/Users/mrbest/.local/state/factory/jim-at-jibba-breakpoint/63/proof'
const log: string[] = []
const say = (s: string) => { console.log(s); log.push(s) }
const fixture = await startFixture()
const sandbox = new Sandbox()
const launched = await launchApp(sandbox)
const loads = async () => {
  const r = await runCli(sandbox, ['state', '--json'])
  const s = JSON.parse(r.stdout)
  return JSON.stringify(Object.entries(s.panes ?? {}).map(([id, p]: any) => ({ id, load: p.load, attach: p.attachment, errors: p.errors })))
}
const evalAll = async (expression: string) => (await sendRaw(sandbox.socketPath, requestLine('panes.evaluate', { expression }))).toString?.() 
try {
  const window = await launched.app.firstWindow()
  const r = await runCli(sandbox, ['open', `${fixture.a}/`, '--wait', '--json'])
  say(`$ breakpoint open ${fixture.a}/ --wait --json  -> exit ${r.code}`)
  say('state after open: ' + await loads())
  await window.waitForTimeout(800)
  await window.screenshot({ path: `${out}/1-loaded-before-iframe.png` })

  const inj = await sendRaw(sandbox.socketPath, requestLine('panes.evaluate', { expression: `new Promise(res=>{const f=document.createElement('iframe');f.src='/delay?ms=300';f.onload=()=>res('iframe onload');document.body.appendChild(f)})` }))
  say('inject iframe: ' + JSON.stringify(inj).slice(0, 400))
  for (const t of [0, 1000, 3000]) { await window.waitForTimeout(t); say(`state ${t}ms after iframe onload: ` + await loads()) }
  await window.screenshot({ path: `${out}/2-loaded-after-iframe.png` })
  const w = await runCli(sandbox, ['state', '--wait', '--json'])
  say(`$ breakpoint state --wait --json -> exit ${w.code}; ` + w.stdout.slice(0, 300))

  // second iframe, then --wait immediately with timing
  await sendRaw(sandbox.socketPath, requestLine('panes.evaluate', { expression: `new Promise(res=>{const f=document.createElement('iframe');f.src='/delay?ms=1500';document.body.appendChild(f);res('started')})` }))
  const t0 = Date.now(); const w2 = await runCli(sandbox, ['state', '--wait', '--json'])
  say(`slow iframe still loading; state --wait -> exit ${w2.code} in ${Date.now() - t0}ms; ` + await loads())

  // subframe that fails
  await sendRaw(sandbox.socketPath, requestLine('panes.evaluate', { expression: `new Promise(res=>{const f=document.createElement('iframe');f.src='http://127.0.0.1:1/nope';f.onload=f.onerror=()=>res('done');document.body.appendChild(f)})` }))
  await window.waitForTimeout(1500)
  say('after failing iframe: ' + await loads())

  // main frame navigation: loading, then loaded
  await sendRaw(sandbox.socketPath, requestLine('panes.evaluate', { expression: `setTimeout(()=>{location.href='/delay?ms=1500'},0); 'navigating'` }))
  await window.waitForTimeout(500)
  say('main-frame navigation in flight (500ms): ' + await loads())
  await window.screenshot({ path: `${out}/3-main-navigation-loading.png` })
  const t1 = Date.now(); const w3 = await runCli(sandbox, ['state', '--wait', '--json'])
  say(`state --wait after main nav -> exit ${w3.code} in ${Date.now() - t1}ms; ` + await loads())
  await window.screenshot({ path: `${out}/4-main-navigation-loaded.png` })

  // failed main load then recovery
  await sendRaw(sandbox.socketPath, requestLine('panes.evaluate', { expression: `setTimeout(()=>{location.href='http://127.0.0.1:1/'},0); 'navigating'` }))
  await window.waitForTimeout(1500)
  say('main-frame load fails: ' + await loads())
  await window.screenshot({ path: `${out}/5-main-failed.png` })
  await runCli(sandbox, ['open', `${fixture.a}/`, '--wait', '--json'])
  say('re-open good page: ' + await loads())
  await window.screenshot({ path: `${out}/6-recovered.png` })
} finally {
  writeFileSync(`${out}/run.log`, log.join('\n') + '\n')
  await closeApp(launched); sandbox.dispose(); await fixture.close()
}
