import { resolve, join } from 'node:path'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
const ROOT = process.cwd()
const OUT = '/home/jamesgbest/.local/state/factory/jim-at-jibba-breakpoint/111/proof'
const { Sandbox, launchApp, closeApp, runCli, sendRaw } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const { createProject, projectFileName, writeProjectFile } = await import(resolve(ROOT, 'src/shared/project.ts'))
const { requestLine } = await import(resolve(ROOT, 'e2e/harness.ts')).catch(() => ({}))
const LOG = `${OUT}/session.log`
writeFileSync(LOG, '')
const say = (s: string) => { console.log(s); appendFileSync(LOG, s + '\n') }
async function cli(name: string, sb: any, args: string[], cwd?: string) {
  const r = await runCli(sb, args, cwd)
  say(`\n$ breakpoint ${args.join(' ')}   # ${name}`)
  if (r.stdout) { say(r.stdout.trimEnd()); appendFileSync(`${OUT}/${name}.stdout.txt`, r.stdout) }
  if (r.stderr) say('[stderr] ' + r.stderr.trimEnd())
  say(`[exit ${r.code}]`)
  writeFileSync(`${OUT}/${name}.txt`, `$ breakpoint ${args.join(' ')}\n${r.stdout}${r.stderr ? '[stderr] ' + r.stderr : ''}[exit ${r.code}]\n`)
  return r
}
const many = createServer((_q, res) => {
  const items = Array.from({ length: 25 }, (_, i) => `<div class="box"><div class="l" id="item-${i}"></div></div>`).join('')
  res.setHeader('content-type', 'text/html')
  res.end(`<!doctype html><meta name=viewport content="width=device-width"><body style="margin:0"><style>.box{width:100px;height:20px;overflow:hidden}.l{width:200px;height:10px;background:#c33}</style>${items}`)
})
await new Promise<void>((r) => many.listen(0, '127.0.0.1', r))
const manyOrigin = `http://127.0.0.1:${(many.address() as any).port}`
const fixture = await startFixture()
const sb = new Sandbox()
const repos = mkdtempSync(join(tmpdir(), 'bp-repos-'))
const path = join(repos, 'shop'); mkdirSync(path)
const project = { ...createProject(realpathSync.native(path)), startUrl: `${fixture.a}/layout/overflow`, allowedOrigins: [fixture.a, manyOrigin], zoom: 100 }
mkdirSync(join(sb.userDataDir, 'projects'), { recursive: true })
writeFileSync(join(sb.userDataDir, 'projects', projectFileName(project.repoPath)), JSON.stringify(writeProjectFile(project)))
const shot = async (w: any, n: string) => { await w.waitForTimeout(500); await w.screenshot({ path: `${OUT}/shots/${n}.png` }) }
try {
  say('=== app not running ===')
  await cli('01-not-running', sb, ['check'])
  await cli('01-not-running-json', sb, ['check', '--json'])
  const launched = await launchApp(sb)
  const w = await launched.app.firstWindow()
  await cli('02-open', sb, ['.', '--wait'], path)
  const st = JSON.parse((await cli('02-state', sb, ['state', '--json'])).stdout)
  const panes = st.project.panes.map((p: any) => `${p.id} ${p.name} ${p.width}`)
  say('panes: ' + panes.join(' | '))
  await shot(w, '02-overflow-page')
  await cli('03-check-overflow', sb, ['check'])
  const j = await cli('03-check-overflow-json', sb, ['check', '--json'])
  const narrow = JSON.parse(j.stdout).groups[0].panes[0].pane
  const wide = st.project.panes.find((p: any) => p.width > 600).id
  await cli('04-pane-narrow', sb, ['check', '--pane', narrow])
  await cli('04-pane-wide-clean', sb, ['check', '--pane', wide])
  await cli('04-pane-wide-clean-json', sb, ['check', '--pane', wide, '--json'])
  await cli('04-pane-missing', sb, ['check', '--pane', 'nope', '--json'])
  await shot(w, '03-check-after-overflow')

  await cli('05-open-clipped', sb, ['open', `${fixture.a}/layout/clipped`, '--wait'])
  await shot(w, '05-clipped-page')
  const cur = JSON.parse(j.stdout).cursor
  await cli('05-check-clipped', sb, ['check'])
  await cli('05-changes', sb, ['changes', '--since', String(cur), '--json'])

  for (const p of ['drawer', 'carousel', 'ignored']) {
    await cli(`06-open-${p}`, sb, ['open', `${fixture.a}/layout/${p}`, '--wait'])
    await shot(w, `06-${p}-page`)
    await cli(`06-check-${p}`, sb, ['check'])
  }

  await cli('07-open-many', sb, ['open', `${manyOrigin}/`, '--wait'])
  const m = await cli('07-check-many-json', sb, ['check', '--json'])
  const mj = JSON.parse(m.stdout); say(`groups=${mj.groups.length} truncated=${mj.truncated} findings=${mj.findings}`)
  await cli('07-check-many', sb, ['check'])
  const v = await cli('07-check-many-verbose-json', sb, ['check', '--verbose', '--json'])
  const vj = JSON.parse(v.stdout); say(`VERBOSE groups=${vj.groups.length} truncated=${vj.truncated} findings=${vj.findings}`)
  await shot(w, '07-many-page')

  // loading: slow page, not waited for
  await cli('08-open-slow', sb, ['open', `${fixture.a}/delay?ms=9000`])
  await cli('08-check-loading', sb, ['check', '--json'])
  await shot(w, '08-loading')
  await new Promise((r) => setTimeout(r, 10000))

  // crash
  await cli('09-open-overflow', sb, ['open', `${fixture.a}/layout/overflow`, '--wait'])
  await launched.app.evaluate(({ webContents }: any) => {
    const wcs = webContents.getAllWebContents().filter((c: any) => /layout\/overflow/.test(c.getURL()))
    wcs[0].forcefullyCrashRenderer()
  })
  await new Promise((r) => setTimeout(r, 1500))
  await cli('09-check-crashed', sb, ['check', '--json'])
  await cli('09-check-crashed-text', sb, ['check'])
  await shot(w, '09-crashed')

  // layout.ignore
  await cli('10-open-clipped', sb, ['open', `${fixture.a}/layout/clipped`, '--wait'])
  writeFileSync(join(path, '.breakpoint.json'), JSON.stringify({ layout: { ignore: ['.box'] } }))
  say('\n.breakpoint.json = {"layout":{"ignore":[".box"]}}')
  await cli('10-check-ignored-by-config', sb, ['check'])
  writeFileSync(join(path, '.breakpoint.json'), JSON.stringify({ layout: { ignore: ['[[nope'] } }))
  say('\n.breakpoint.json = {"layout":{"ignore":["[[nope"]}}')
  await cli('10-check-bad-selector', sb, ['check', '--json'])
  writeFileSync(join(path, '.breakpoint.json'), JSON.stringify({ layout: { ignore: [], bogus: 1 } }))
  say('\n.breakpoint.json = unknown key')
  await cli('10-check-bad-key', sb, ['check', '--json'])
  await closeApp(launched)
} finally { sb.dispose(); await fixture.close(); many.close() }
