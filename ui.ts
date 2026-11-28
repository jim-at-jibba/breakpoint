import { resolve } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = '/Users/mrbest/.local/state/factory/jim-at-jibba-breakpoint/64/proof'
mkdirSync(out, { recursive: true })
const log: string[] = []
const say = (s: string) => { console.log(s); log.push(s) }
const fixture = await startFixture()
const sandbox = new Sandbox()
const launched = await launchApp(sandbox)
const errs = async () => {
  const r = await runCli(sandbox, ['state', '--json'])
  const j = JSON.parse(r.stdout)
  const st = j.statuses ?? j.status ?? j.panes
  return JSON.stringify(st)
}
try {
  const window = await launched.app.firstWindow()
  const r = await runCli(sandbox, ['open', `${fixture.a}/console`, '--wait', '--json'])
  say(`open exit=${r.code}`)
  await window.waitForTimeout(2500)
  say('1 after load of /console: ' + await errs())
  await window.screenshot({ path: `${out}/1-errors-counted.png` })
  const n = await window.evaluate(() => document.querySelectorAll('webview').length)
  say('webview count: ' + n)
  // replace the guest: detach the <webview> and attach it again, which destroys the guest and creates a new one
  await window.evaluate(() => {
    const w = document.querySelector('webview')!
    const p = w.parentElement!
    const next = w.nextSibling
    w.remove()
    p.insertBefore(w, next)
  })
  await window.waitForTimeout(1000)
  say('2 right after guest replaced: ' + await errs())
  await window.screenshot({ path: `${out}/2-after-guest-replaced.png` })
  await window.waitForTimeout(3000)
  say('3 3s later: ' + await errs())
  await window.screenshot({ path: `${out}/3-settled.png` })
  writeFileSync(`${out}/live-run.txt`, log.join('\n') + '\n')
} finally {
  await closeApp(launched); sandbox.dispose(); await fixture.close()
}
