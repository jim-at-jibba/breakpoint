import { resolve, join } from 'node:path'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
const ROOT = process.cwd()
const OUT = process.env.OUT!
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture, LAYOUT_PAGES, LAYOUT_MOBILE_MAX } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const { createProject, projectFileName, writeProjectFile } = await import(resolve(ROOT, 'src/shared/project.ts'))
const log = (s: string) => { console.log(s) }
const fixture = await startFixture()

async function session(name: string, page_path: string, body: (ctx: any) => Promise<void>) {
  const sandbox = new Sandbox()
  const repos = mkdtempSync(join(tmpdir(), 'bp-repos-'))
  const launched = await launchApp(sandbox)
  try {
    const window = await launched.app.firstWindow()
    const path = join(repos, 'shop'); mkdirSync(path, { recursive: true })
    const startUrl = `${fixture.a}${page_path}`
    const project = { ...createProject(realpathSync.native(path)), startUrl, allowedOrigins: [new URL(startUrl).origin], zoom: 100 }
    mkdirSync(join(sandbox.userDataDir, 'projects'), { recursive: true })
    writeFileSync(join(sandbox.userDataDir, 'projects', projectFileName(project.repoPath)), JSON.stringify(writeProjectFile(project)))
    const o = await runCli(sandbox, ['.', '--wait'], project.repoPath)
    log(`[${name}] breakpoint . --wait -> exit ${o.code}`)
    await body({ sandbox, window, project })
  } finally { await closeApp(launched); await sandbox.dispose() }
}
const shot = (w: any, n: string) => w.screenshot({ path: `${OUT}/${n}.png` })
async function openTab(w: any) {
  await w.getByTestId('panel-tab').filter({ hasText: 'Layout' }).click()
  await w.getByTestId('layout-view').waitFor()
}
async function refresh(w: any) {
  await w.getByTestId('layout-refresh').click()
  await w.waitForFunction(() => !(document.querySelector('[data-testid="layout-refresh"]') as HTMLButtonElement).disabled)
}

await session('overflow', LAYOUT_PAGES.overflow, async ({ sandbox, window: w, project }) => {
  await w.waitForTimeout(1500)
  await openTab(w)
  log('empty text before refresh: ' + await w.getByTestId('layout-empty').innerText())
  log('badge count before refresh: ' + await w.getByTestId('panel-tab-count').count())
  await shot(w, '01-layout-tab-not-checked')
  await refresh(w)
  await w.waitForTimeout(500)
  await shot(w, '02-layout-tab-findings')
  const rows = w.getByTestId('layout-finding')
  const ui = []
  for (let i = 0; i < await rows.count(); i++) {
    const r = rows.nth(i)
    ui.push({ kind: await r.getAttribute('data-kind'), locator: await r.getAttribute('data-locator'), panes: await r.getAttribute('data-panes'), chips: await r.getByTestId('layout-pane-chip').count(), text: (await r.innerText()).replace(/\n/g, ' | ') })
  }
  log('UI rows: ' + JSON.stringify(ui, null, 1))
  log('UI badge: ' + await w.getByTestId('panel-tab-count').innerText())
  const chipColors = await w.evaluate(() => Array.from(document.querySelectorAll('[data-testid="layout-pane-chip"]')).map((c: any) => ({ t: c.innerText, bg: getComputedStyle(c).backgroundColor, c: getComputedStyle(c).color, border: getComputedStyle(c).borderColor, style: c.getAttribute('style') })))
  log('chips: ' + JSON.stringify(chipColors))
  const cli = await runCli(sandbox, ['check', '--json'])
  writeFileSync(`${OUT}/check-overflow.json`, cli.stdout)
  log(`CLI check --json exit ${cli.code}`)
  const parsed = JSON.parse(cli.stdout)
  log('CLI groups: ' + JSON.stringify(parsed.groups.map((g: any) => ({ kind: g.kind, locator: g.locator, panes: g.panes.map((p: any) => p.pane) })), null, 1) + ' findings=' + parsed.findings)
  const match = parsed.groups.length === ui.length && parsed.groups.every((g: any, i: number) => g.kind === ui[i].kind && g.locator === ui[i].locator && g.panes.map((p: any) => p.pane).join(' ') === ui[i].panes)
  log('UI matches CLI groups (kind, locator, panes, order): ' + match)
  // highlight
  const hold = await w.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bp-dur-highlight').trim())
  log('--bp-dur-highlight=' + hold)
  const t0 = Date.now()
  await rows.first().click()
  await w.getByTestId('pane-highlight').first().waitFor()
  await shot(w, '03-highlight-drawn')
  const drawn = await w.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="pane-highlight"]')).map((h) => { const f = document.querySelector(`webview[data-pane="${h.dataset.pane}"]`)!.getBoundingClientRect(); const b = h.getBoundingClientRect(); return { pane: h.dataset.pane, x: b.x - f.x, y: b.y - f.y, width: b.width, height: b.height } }))
  const out: any[] = []
  for (const d of drawn) {
    const ev = async (side: string) => Number((await w.evaluate((p: any) => (window as any).breakpoint.invoke('panes.evaluate', p), { pane: d.pane, expression: `document.querySelector('#banner').getBoundingClientRect().${side}` })).data.results[0].text)
    out.push({ drawn: d, element: { x: await ev('x'), y: await ev('y'), width: await ev('width'), height: await ev('height') } })
  }
  log('highlight vs #banner box per pane: ' + JSON.stringify(out, null, 1))
  const panes = project.panes.map((p: any) => `${p.id}:${p.width}`).join(' ')
  log('project panes id:width -> ' + panes + ' (mobile max ' + LAYOUT_MOBILE_MAX + ')')
  await w.getByTestId('pane-highlight').first().waitFor({ state: 'detached', timeout: 10000 })
  log('highlight gone after ms: ' + (Date.now() - t0))
  await shot(w, '04-highlight-gone')
})

await session('clean-skipped', LAYOUT_PAGES.drawer, async ({ sandbox, window: w, project }) => {
  await w.waitForTimeout(1500)
  await openTab(w); await refresh(w); await w.waitForTimeout(300)
  log('clean: ' + await w.getByTestId('layout-empty').innerText() + ' badge=' + await w.getByTestId('panel-tab-count').innerText())
  await shot(w, '05-empty-no-findings')
  const sent = await runCli(sandbox, ['open', `${fixture.a}/slow?ms=30000`])
  log('open slow exit ' + sent.code)
  await refresh(w); await w.waitForTimeout(300)
  log('skipped: ' + await w.getByTestId('layout-empty').innerText())
  const notes = w.getByTestId('layout-pane-note')
  log('notes: ' + await notes.count() + ' first outcome=' + await notes.first().getAttribute('data-outcome') + ' text=' + (await notes.first().innerText()).replace(/\n/g, ' | '))
  await shot(w, '06-skipped-panes')
  const cli = await runCli(sandbox, ['check', '--json']); writeFileSync(`${OUT}/check-skipped.json`, cli.stdout); log('CLI check while loading: exit ' + cli.code + ' ' + cli.stdout.slice(0, 600))
})
await fixture.close()
