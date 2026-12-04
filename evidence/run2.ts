import { resolve } from 'node:path'
import { writeFileSync, existsSync, readdirSync } from 'node:fs'
import { execSync } from 'node:child_process'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli, sendRaw, requestLine } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = process.argv[2]
const log: string[] = []
const say = (s: string) => { console.log(s); log.push(s) }
const fixture = await startFixture()
const sandbox = new Sandbox()
const inRepo = '/tmp/pl113'
process.env.TMPDIR = inRepo
say(`TMPDIR=${inRepo} (inside the repo)`)
let launched = await launchApp(sandbox, ['--force-device-scale-factor=2'])
let win = await launched.app.firstWindow()
const m = await win.evaluate(() => devicePixelRatio)
if (Math.abs(m - 2) > 0.001) { await closeApp(launched); launched = await launchApp(sandbox, [`--force-device-scale-factor=${4 / m}`]); win = await launched.app.firstWindow() }
const run = async (args: string[]) => { const t = Date.now(); const r = await runCli(sandbox, args); say(`$ breakpoint ${args.join(' ')}\n# exit ${r.code} in ${Date.now() - t} ms\n${r.stdout.trim().slice(0,500)}\n${r.stderr.trim().slice(0,500)}`); return r }
try {
  // repo project for the worktree
  await run([ROOT])
  await sendRaw(sandbox.socketPath, requestLine('project.setAllowedOrigins', { origins: [fixture.a, fixture.b] }))
  await run(['open', `${fixture.a}/`, '--wait', '--json'])
  say('git status before:\n' + execSync('git status --short', { cwd: ROOT }).toString())
  await run(['shot', '--all', '--json'])
  await run(['shot', '--pane', JSON.parse((await runCli(sandbox, ['state','--json'])).stdout).project.panes[0].id, '--json'])
  say('out/breakpoint exists? ' + existsSync(resolve(ROOT,'out/breakpoint')))
  say('git status after:\n' + execSync('git status --short', { cwd: ROOT }).toString() + '(end)')
  const dest = `${out}/explicit-o.png`
  await run(['shot', '--all', '-o', dest, '--json'])
  // timing at the socket, bypassing the CLI process
  const times: number[] = []
  for (let i = 0; i < 6; i++) { const t = Date.now(); const r = await sendRaw(sandbox.socketPath, requestLine('shot.take', { target: 'all', output: `${out}/t.png` })); times.push(Date.now() - t); if (i === 0) say('socket reply: ' + JSON.stringify(r).slice(0, 300)) }
  say('shot.take all (socket) ms: ' + times.join(', '))
  // refusal
  await sendRaw(sandbox.socketPath, requestLine('project.setZoom', { zoom: 100 }))
  await win.waitForTimeout(1000)
  await win.screenshot({ path: `${out}/window-zoom100.png` })
  await run(['shot', '--all', '--json'])
} finally { await closeApp(launched); sandbox.dispose(); await fixture.close(); writeFileSync(`${out}/manual-run2.log`, log.join('\n\n')) }
