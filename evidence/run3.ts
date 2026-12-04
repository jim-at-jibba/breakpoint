import { resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli, sendRaw, requestLine } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = process.argv[2]
const log: string[] = []
const say = (s: string) => { console.log(s); log.push(s) }
const fixture = await startFixture(); const sandbox = new Sandbox()
let launched = await launchApp(sandbox, ['--force-device-scale-factor=2'])
let win = await launched.app.firstWindow()
const m = await win.evaluate(() => devicePixelRatio)
if (Math.abs(m - 2) > 0.001) { await closeApp(launched); launched = await launchApp(sandbox, [`--force-device-scale-factor=${4 / m}`]); win = await launched.app.firstWindow() }
try {
  await runCli(sandbox, ['open', `${fixture.a}/`, '--wait', '--json'])
  await win.waitForTimeout(1000)
  const cli: number[] = [], sock: number[] = []
  for (let i = 0; i < 12; i++) { const t = Date.now(); const r = await runCli(sandbox, ['shot', '--all', '-o', `${out}/t.png`, '--json']); cli.push(Date.now() - t); if (r.code !== 0) say('fail ' + r.stderr) }
  for (let i = 0; i < 12; i++) { const t = Date.now(); const r = await sendRaw(sandbox.socketPath, requestLine('shot.take', { path: `${out}/t.png` })); sock.push(Date.now() - t); if (i === 0) say('socket reply: ' + JSON.stringify(r).slice(0, 200)) }
  say(`CLI round trip (process spawn + app handoff + shot --all, 3 panes), ms: ${cli.join(', ')}`)
  say(`shot.take over the socket, ms: ${sock.join(', ')}`)
} finally { await closeApp(launched); sandbox.dispose(); await fixture.close(); writeFileSync(`${out}/timing.log`, log.join('\n')) }
