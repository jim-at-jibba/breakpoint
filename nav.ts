import { resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli, sendRaw, requestLine } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = '/Users/mrbest/.local/state/factory/jim-at-jibba-breakpoint/64/proof'
const log: string[] = []
const fixture = await startFixture(); const sandbox = new Sandbox(); const launched = await launchApp(sandbox)
const st = async () => { const j = JSON.parse((await runCli(sandbox, ['state','--json'])).stdout); return j.statuses ?? j.status ?? j.panes }
const errs = async () => Object.values(await st()).map((s:any)=>s.errors).join(',')
try {
  const window = await launched.app.firstWindow()
  await runCli(sandbox, ['open', `${fixture.a}/console`, '--wait', '--json'])
  await window.waitForTimeout(2500)
  log.push('errors per pane after /console: ' + await errs())
  const id = Object.keys(await st())[0]
  const r = await sendRaw(sandbox.socketPath, requestLine('panes.evaluate', { pane: id, expression: `location.href = '${fixture.a}/'` }))
  log.push('navigate pane 1 to / : ' + JSON.stringify(r).slice(0,150))
  await window.waitForTimeout(2500)
  log.push('errors per pane after navigating pane 1 (page replaced): ' + await errs())
  await window.screenshot({ path: `${out}/4-after-navigation.png` })
  console.log(log.join('\n')); writeFileSync(`${out}/nav-run.txt`, log.join('\n')+'\n')
} finally { await closeApp(launched); sandbox.dispose(); await fixture.close() }
