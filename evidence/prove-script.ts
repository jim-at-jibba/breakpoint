import { resolve, join } from 'node:path'
import { mkdirSync, copyFileSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { inflateSync } from 'node:zlib'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const OUT = '/home/jamesgbest/.local/state/factory/jim-at-jibba-breakpoint/130/proof/evidence'
mkdirSync(OUT, { recursive: true })

function decode(file: string) {
  const b = readFileSync(file); let p = 8; let w = 0, h = 0, ct = 0; const idat: Buffer[] = []
  while (p < b.length) { const n = b.readUInt32BE(p); const t = b.toString('ascii', p + 4, p + 8); const d = b.subarray(p + 8, p + 8 + n)
    if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; if (d[8] !== 8 || d[12] !== 0) throw new Error('unsupported') }
    if (t === 'IDAT') idat.push(d); p += 12 + n }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0; if (!bpp) throw new Error('ct ' + ct)
  const raw = inflateSync(Buffer.concat(idat)); const stride = w * bpp; const px = Buffer.alloc(h * stride)
  for (let y = 0; y < h; y++) { const f = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) { const v = raw[y * (stride + 1) + 1 + x]; const a = x >= bpp ? px[y * stride + x - bpp] : 0
      const up = y ? px[(y - 1) * stride + x] : 0; const c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0
      let r = v
      if (f === 1) r = v + a; else if (f === 2) r = v + up; else if (f === 3) r = v + ((a + up) >> 1)
      else if (f === 4) { const pp = a + up - c; const pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c); r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c) }
      px[y * stride + x] = r & 255 } }
  return { w, h, bpp, colorType: ct, at: (x: number, y: number) => Array.from(px.subarray(y * stride + x * bpp, y * stride + x * bpp + bpp)),
    minAlpha: bpp === 4 ? Math.min(...Array.from({ length: w * h }, (_, i) => px[i * 4 + 3]).filter((_, i) => i % 7 === 0)) : 255 }
}
const page = (title: string, html = '', body = '') => `<!doctype html><html${html}><head><meta name="viewport" content="width=device-width"><title>${title}</title></head><body style="margin:0;font:16px/1.5 sans-serif;color:#000;${body}"><p style="margin:8px">Black text on whatever the canvas is.</p></body></html>`
const pages: Record<string, string> = {
  '/bare': page('bare'), '/bare-dark': page('bare-dark', ' style="color-scheme: dark"'),
  '/own': page('own', '', 'background:#336699;color:#fff'), }
const srv = createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); r.end(pages[q.url!.split('?')[0]] ?? '') })
await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok))
const A = `http://127.0.0.1:${(srv.address() as any).port}`
const log: string[] = []
const say = (s: string) => { console.log(s); log.push(s) }

async function session(path: string, name: string) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const sandbox = new Sandbox(); let l = await launchApp(sandbox, ['--force-device-scale-factor=2'])
    let w = await l.app.firstWindow(); const m = await w.evaluate(() => devicePixelRatio)
    if (Math.abs(m - 2) > 0.001) { await closeApp(l); l = await launchApp(sandbox, [`--force-device-scale-factor=${4 / m}`]); w = await l.app.firstWindow() }
    if (Math.abs((await w.evaluate(() => devicePixelRatio)) - 2) > 0.001) { await closeApp(l); sandbox.dispose(); continue }
    try {
      const o = await runCli(sandbox, ['open', A + path, '--wait', '--json']); if (o.code) throw new Error(o.stderr)
      const st = JSON.parse((await runCli(sandbox, ['state', '--json'])).stdout)
      const panes = st.project.panes; const mobile = panes.find((p: any) => p.dpr === 3)
      await w.waitForTimeout(800)
      await w.screenshot({ path: `${OUT}/${name}-window.png` })
      const single = `${OUT}/${name}-pane.png`
      const s = await runCli(sandbox, ['shot', '--pane', mobile.id, '-o', single, '--json']); say(`[${name}] shot --pane exit=${s.code} ${s.stdout.trim()}`)
      const all = await runCli(sandbox, ['shot', '--all', '--json']); say(`[${name}] shot --all exit=${all.code}`)
      const res = JSON.parse(all.stdout); copyFileSync(res.path, `${OUT}/${name}-composite.png`); rmSync(res.path, { force: true })
      return { panes, mobile, single, composite: `${OUT}/${name}-composite.png` }
    } finally { await closeApp(l); sandbox.dispose() }
  }
  throw new Error('no 2x display after retries')
}
const { compositeLayout } = await import(resolve(ROOT, 'src/main/composite.ts'))
for (const [name, path] of [['bare', '/bare'], ['dark', '/bare-dark'], ['own', '/own']] as const) {
  const r = await session(path, name)
  const d = decode(r.single)
  say(`[${name}] single pane PNG: ${d.w}x${d.h} colorType=${d.colorType} (${d.bpp === 4 ? 'RGBA' : 'RGB, no alpha channel'}) minAlpha(sampled)=${d.minAlpha}`)
  say(`[${name}] single pane pixel (4,4)=${d.at(4, 4)} centre=${d.at(d.w >> 1, d.h >> 1)} bottom-right=${d.at(d.w - 1, d.h - 1)}`)
  const c = decode(r.composite); const lay = compositeLayout(r.panes, 1280)
  say(`[${name}] composite PNG: ${c.w}x${c.h} colorType=${c.colorType} minAlpha(sampled)=${c.minAlpha}`)
  for (const [i, { image }] of lay.panes.entries()) say(`[${name}] composite pane "${r.panes[i].name}" centre pixel=${c.at(image.x + (image.width >> 1), image.y + (image.height >> 1))}`)
}
srv.close()
