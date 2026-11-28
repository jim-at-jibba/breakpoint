import { resolve } from 'node:path'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = '/Users/mrbest/.local/state/factory/jim-at-jibba-breakpoint/65/proof'
const fixture = await startFixture()
const sandbox = new Sandbox()
const launched = await launchApp(sandbox)
const cli = async (label: string, ...a: string[]) => {
  const r = await runCli(sandbox, a)
  console.log(`\n$ breakpoint ${a.join(' ')}   (${label}) exit=${r.code}\n${r.stdout.trim()}${r.stderr ? '\nSTDERR '+r.stderr : ''}`)
  return r
}
const ev = (expr: string) => cli('evaluate', 'eval', expr).catch(() => null)
try {
  const window = await launched.app.firstWindow()
  await cli('open', 'open', `${fixture.a}/`, '--wait', '--json')
  await window.waitForTimeout(1500)
  await window.screenshot({ path: `${out}/01-baseline.png` })
  await cli('state0', 'state', '--json')
  await window.evaluate(() => {})
  console.log('--- sockets route evaluate')
  const { sendRaw } = await import(resolve(ROOT, 'e2e/harness.ts'))
  const { requestLine } = await import(resolve(ROOT, 'e2e/harness.ts'))
  const route = async (label: string, r: string, p?: unknown) => {
    const res = await sendRaw(sandbox.socketPath, requestLine(r, p))
    console.log(`\n[route ${r}] ${label} ${JSON.stringify(p ?? {})}\n${JSON.stringify(res).slice(0, 1500)}`)
  }
  await route('reject A and B', 'panes.evaluate', { expression: "window.pA = Promise.reject(new Error('rejection A')); window.pB = Promise.reject(new Error('rejection B')); 'ok'" })
  await window.waitForTimeout(1000)
  await cli('state after two rejections', 'state', '--json')
  await window.screenshot({ path: `${out}/02-two-rejections-count-2.png` })
  await route('handle A later', 'panes.evaluate', { expression: "window.pA.catch(() => {}); 'handled A'" })
  await window.waitForTimeout(1000)
  await cli('state after A handled', 'state', '--json')
  await window.screenshot({ path: `${out}/03-after-A-handled-count-1.png` })
  await cli('logs', 'logs', '--errors', '--json')
  await route('handle A again (no change expected)', 'panes.evaluate', { expression: "window.pA.catch(() => {}); 'again'" })
  await window.waitForTimeout(500)
  await cli('state after A again', 'state', '--json')
  await route('throw uncaught exception', 'panes.evaluate', { expression: "setTimeout(() => { throw new Error('plain uncaught') }, 0); 'scheduled'" })
  await window.waitForTimeout(800)
  await cli('state after uncaught', 'state', '--json')
  await route('handle B', 'panes.evaluate', { expression: "window.pB.catch(() => {}); 'handled B'" })
  await window.waitForTimeout(1000)
  await cli('state after B handled', 'state', '--json')
  await window.screenshot({ path: `${out}/04-after-B-handled-uncaught-remains.png` })
  await cli('logs final', 'logs', '--errors', '--json')
  await cli('quit', 'quit')
} finally {
  await closeApp(launched).catch(() => {})
  sandbox.dispose()
  await fixture.close()
}
