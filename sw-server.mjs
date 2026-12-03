import { createServer } from 'node:http'
const t0 = Date.now(); const log = (m) => console.log(`[+${String(Date.now()-t0).padStart(6)}ms] ${m}`)
const s = createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/') { res.setHeader('content-type','text/html'); return res.end('<!doctype html><title>sw</title><h1>sw page</h1><script>navigator.serviceWorker.register("/sw.js").then(()=>navigator.serviceWorker.ready)</script>') }
  if (u.pathname === '/sw.js') { res.setHeader('content-type','text/javascript'); return res.end(`
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(clients.claim()));
self.addEventListener('message',e=>{ if(e.data==='go') e.waitUntil(fetch('/worker-slow?ms=6000&n='+Math.random()).then(r=>r.text())) });`) }
  if (u.pathname === '/worker-slow') { log('worker request ARRIVED /worker-slow'); return setTimeout(()=>{ log('worker request ANSWERED /worker-slow'); res.end('done') }, +u.searchParams.get('ms')) }
  res.statusCode=404; res.end()
})
s.listen(0,'127.0.0.1',()=>console.log('PORT '+s.address().port))
