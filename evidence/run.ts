import { resolve } from 'node:path'
import { writeFileSync, statSync, readdirSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = process.argv[2]
const log: string[] = []
const say = (s: string) => { console.log(s); log.push(s) }
const fixture = await startFixture()
const sandbox = new Sandbox()
let launched = await launchApp(sandbox, ['--force-device-scale-factor=2'])
let win = await launched.app.firstWindow()
const m = await win.evaluate(() => devicePixelRatio)
if (Math.abs(m - 2) > 0.001) { await closeApp(launched); launched = await launchApp(sandbox, [`--force-device-scale-factor=${4 / m}`]); win = await launched.app.firstWindow() }
say(`display devicePixelRatio = ${await win.evaluate(() => devicePixelRatio)}`)
const run = async (args: string[]) => { const t = Date.now(); const r = await runCli(sandbox, args); say(`$ breakpoint ${args.join(' ')}\n# exit ${r.code} in ${Date.now() - t} ms\n${r.stdout.trim()}\n${r.stderr.trim()}`); return r }
try {
  await run(['open', `${fixture.a}/`, '--wait', '--json'])
  await win.waitForTimeout(1000)
  await win.screenshot({ path: `${out}/window-3-panes.png` })
  const st = await run(['state', '--json'])
  const panes = JSON.parse(st.stdout).project.panes
  say('panes: ' + JSON.stringify(panes.map((p: any) => [p.id, p.name, p.width, p.height, p.dpr])))
  const mobile = panes.find((p: any) => p.dpr === 3)
  await run(['shot', '--pane', mobile.id, '-o', `${out}/mobile-3x.png`, '--json'])
  await run(['shot', '--pane', mobile.id, '-o', `${out}/mobile-3x-alias.png`])
  await run(['shot', '--all', '-o', `${out}/composite.png`, '--json'])
  const times: number[] = []
  for (let i = 0; i < 5; i++) { const t = Date.now(); const r = await runCli(sandbox, ['shot', '--all', '--json']); times.push(Date.now() - t); const p = JSON.parse(r.stdout).path; say(`all #${i} ${times[i]}ms -> ${p}`) }
  say('shot --all x5 ms: ' + times.join(', '))
  await run(['shot', '--all', '--max', '600', '-o', `${out}/composite-max600.png`, '--json'])
  await run(['shot', '--pane', 'nope', '--json'])
  await run(['shot', '--bogus'])
  await run(['shot', '--all', '--pane', mobile.id])
  // refusal
  await run(['zoom', '100']).catch(() => {})
  await win.waitForTimeout(800)
  await win.screenshot({ path: `${out}/window-zoom100.png` })
  await run(['shot', '--all', '--json'])
} finally { await closeApp(launched); sandbox.dispose(); await fixture.close(); writeFileSync(`${out}/manual-run.log`, log.join('\n\n')) }
