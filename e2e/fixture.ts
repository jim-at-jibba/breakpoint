import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { bundle, BUNDLE_ENTRIES, BUNDLE_PATH, type BundleEntry } from './bundle'

/**
 * The page the panes load in tests. Written for Phase 1 and deliberately not lifted
 * from the Phase 0 spike, which stays throwaway.
 *
 * Two loopback origins, `127.0.0.1` and `localhost` on different ports: different
 * hosts are different sites, so a navigation between them is genuinely cross-site and
 * swaps renderer process. Each serves the same page, which carries:
 *
 * - a hit target of a known size, `HIT_TARGET` CSS px, pinned to the bottom-left corner
 *   of the viewport, which is where a pane that is shorter than it claims stops being
 *   clickable. It counts its clicks in `data-hits`.
 * - hairline rules, 1 CSS px every `RULE_SPACING`, horizontal and vertical, so a pane
 *   drawn at the wrong scale shows doubled, missing or smeared lines.
 * - a `target=_blank` link and a button that calls `window.open`, both pointed at the
 *   other origin, for asserting that neither spawns a window.
 * - a second hit target, `#corner`, pinned to the bottom-right corner, which is only where
 *   the pane's edge is if the page laid out at the pane's declared width.
 * - an image offered at 1x, 2x and 3x through `srcset`, so the variant a pane asks the
 *   server for says which device pixel ratio it is rendering at.
 * - a swatch, `#scheme`, pinned top-right: `SCHEME_SWATCH.light` unless the page is told
 *   it prefers dark, then `SCHEME_SWATCH.dark`, for reading the scheme off the raster.
 *
 * `/console` is a different page, for console capture: see `consolePage`. `/resolution` is
 * another, for resolving what it logs to paths in a repo: see `RESOLUTION_SCRIPTS`.
 * `/bundled` loads a production-style bundle, served with its map beneath it: see `bundle`.
 * `/bundled?entry=responsive` loads the bundle's other entry, which throws only in a pane
 * narrower than 640 CSS px and asks the other origin for something it will not share.
 * `/flood` logs 2,000 entries in one second: see `FLOOD`.
 * `/busy?for=<ms>` logs and fetches for a while then goes quiet, `/restless` never goes
 * quiet, and `/socket` holds a websocket open for as long as the page lives: see `BUSY`.
 * `/layout/<case>` are the layout checks' pages (#111): see `LAYOUT_PAGES`.
 * `/lead` is a page that takes itself somewhere three ways — a link, a link to a redirect,
 * and a script setting `location` — for following: see `LEAD`. `/route` and every path under
 * it is one single-page app that moves itself without loading — `pushState`, `replaceState`,
 * a hash change, `history.back()` — and asks for new windows: see `ROUTE`.
 *
 * Every request either origin answers is recorded with its headers, which is what a
 * server doing device detection would see.
 *
 * `startSecureFixture` serves the same page over TLS, with a certificate generated when
 * the test runs rather than committed. It is the origin the certificate cases need: a
 * self-signed certificate on loopback, one from an authority nobody knows, an expired
 * one, one naming another host, and one on a host that is not this machine.
 */

export const HIT_TARGET = 44
export const RULE_SPACING = 8
export const SWATCH = 40
export const SCHEME_SWATCH = { light: [255, 255, 255], dark: [0, 0, 0] } as const

export interface RecordedRequest {
  origin: string
  /** Path and query, as the request line carried it. */
  url: string
  headers: Record<string, string | string[] | undefined>
}

export interface Fixture {
  /** `http://127.0.0.1:<port>` */
  a: string
  /** `http://localhost:<port>`: a different site from `a`. */
  b: string
  requests(): RecordedRequest[]
  /** Websockets `/socket` pages have open now, across both origins. */
  openSockets(): number
  close(): Promise<void>
}

export interface SecureFixture {
  /** `https://<host>:<port>` */
  origin: string
  requests(): RecordedRequest[]
  close(): Promise<void>
}

export interface SecureFixtureOptions {
  /**
   * The host the origin is spelled with. A host that is not this machine is reached by
   * launching the app with Chromium's `--host-resolver-rules`; the server itself always
   * listens on loopback.
   */
  host: string
  /** PEM. `cert` may carry a chain, for a certificate signed by a private authority. */
  certificate: { cert: string; key: string }
}

function page(origin: string, other: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>fixture ${origin}</title>
<script>
  document.documentElement.dataset.touchAtStart = String('ontouchstart' in window);
  document.documentElement.dataset.initialTouches = '0';
  if ('ontouchstart' in window) {
    document.addEventListener('touchstart', () => {
      const data = document.documentElement.dataset;
      data.initialTouches = String(Number(data.initialTouches) + 1);
    });
  }
</script>
<style>
  html, body { margin: 0; height: 100%; }
  body {
    font: 12px/1.4 system-ui, sans-serif;
    background-color: #fff;
    background-image:
      repeating-linear-gradient(to bottom, #000 0 1px, transparent 1px ${RULE_SPACING}px),
      repeating-linear-gradient(to right, #000 0 1px, transparent 1px ${RULE_SPACING}px);
  }
  main { background: #fff; padding: 8px; display: inline-block; }
  #scheme {
    position: fixed; right: 0; top: 0; width: ${SWATCH}px; height: ${SWATCH}px;
    background: rgb(${SCHEME_SWATCH.light.join(' ')});
  }
  @media (prefers-color-scheme: dark) {
    #scheme { background: rgb(${SCHEME_SWATCH.dark.join(' ')}); }
  }
  #corner {
    position: fixed; right: 0; bottom: 0;
    width: ${HIT_TARGET}px; height: ${HIT_TARGET}px;
    margin: 0; padding: 0; border: 0; box-sizing: border-box;
    background: #33d;
  }
  #target {
    position: fixed; left: 0; bottom: 0;
    width: ${HIT_TARGET}px; height: ${HIT_TARGET}px;
    margin: 0; padding: 0; border: 0; box-sizing: border-box;
    background: #d33;
  }
</style>
</head>
<body>
<main>
  <p id="origin">${origin}</p>
  <a id="blank" href="${other}/" target="_blank">other origin, new window</a>
  <button id="open" type="button" onclick="window.open('${other}/')">window.open</button>
  <input id="draft" aria-label="Draft">
  <img id="asset" alt="" width="16" height="16"
    src="/asset?x=1" srcset="/asset?x=1 1x, /asset?x=2 2x, /asset?x=3 3x">
</main>
<div id="scheme"></div>
<button id="corner" type="button" data-hits="0"
  onclick="this.dataset.hits = String(Number(this.dataset.hits) + 1)"></button>
<button id="target" type="button" data-hits="0"
  onclick="this.dataset.hits = String(Number(this.dataset.hits) + 1)"></button>
</body>
</html>
`
}

/**
 * The page console capture is proved against, at `/console`. Its first script logs at
 * every level before anything else on the page has run; `/console.js` then throws, rejects,
 * and asks the other origin for something it will not share, which the browser reports as
 * a CORS failure of its own.
 */
function consolePage(other: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>console</title>
<script>
  console.log('first %s', 'words', 42, { id: 7, name: 'Ada' }, [1, 2]);
  console.debug('at debug');
  console.info('at info');
  console.warn('at warn');
  console.error('at error');
</script>
<script src="/console.js" data-other="${other}"></script>
</head>
<body><p>console</p></body>
</html>
`
}

const CONSOLE_SCRIPT = `const other = document.currentScript.dataset.other;
function explode() {
  throw new TypeError('thrown at every width');
}
setTimeout(explode, 0);
Promise.reject(new Error('nobody caught this'));
fetch(other + '/not-shared').catch(() => {});
`

/**
 * What `/resolution` loads, by path. `/src/widget.js` is shaped like a dev server's answer:
 * a test whose repo holds this file at `src/widget.js` expects it to resolve. The bundle is
 * deliberately unresolvable — no repo holds `assets/bundle-3f9a.js`, and it names no source
 * map — and it is what calls into the widget, so one stack holds frames of both.
 */
export const RESOLUTION_SCRIPTS = {
  '/src/widget.js': `function inner() {
  throw new RangeError('thrown from the repo');
}
function outer() {
  inner();
}
window.fromTheRepo = outer;
console.warn('warned from the repo');
`,
  '/assets/bundle-3f9a.js': `console.info('logged from a bundle');
setTimeout(function bundled() { window.fromTheRepo(); }, 0);
`
} as const

const RESOLUTION_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>resolution</title>
${Object.keys(RESOLUTION_SCRIPTS)
  .map((path) => `<script src="${path}"></script>`)
  .join('\n')}
</head>
<body><p>resolution</p></body>
</html>
`

/**
 * `/flood`, PRD §10's load: `FLOOD.entries` console entries spread evenly over
 * `FLOOD.milliseconds`, starting as the page loads. Each says `flood <n>`, so none
 * collapses into another and every one is a row. `window.flooded` resolves with how long
 * the page took to say them all, so a test can check the rate it was held to.
 */
/**
 * A page much taller than any pane, whose text wraps, so it is a different height at every
 * width: what proportional scroll sync is for (#96). It sets a main-world global, which the
 * scroll script's isolated world must not see.
 */
export const TALL_PATH = '/tall'

const TALL_PAGE = `<!doctype html>
<html><head><meta name="viewport" content="width=device-width"><title>tall</title></head>
<body style="margin:0;font:16px/1.5 sans-serif">
${Array.from({ length: 160 }, (_, index) => `<p>Paragraph ${index}: the quick brown fox jumps over the lazy dog, again and again, so that this line wraps at narrow widths.</p>`).join('\n')}
<script>window.pageGlobal = 'main world'</script>
</body></html>`

/**
 * Pages that paint no background, whose canvas a capture must be flattened onto (#130):
 * `BARE.light` declares no `color-scheme`, so its canvas is white; `BARE.dark` declares
 * `color-scheme: dark`, so its canvas is Chromium's dark one. Each draws a black block of
 * text at the top left and leaves the rest of the page bare.
 */
export const BARE = { light: '/bare', dark: '/bare-dark' } as const

const barePage = (scheme: 'light' | 'dark'): string => `<!doctype html>
<html${scheme === 'dark' ? ' style="color-scheme: dark"' : ''}><head>
<meta name="viewport" content="width=device-width"><title>bare</title></head>
<body style="margin:0;font:16px/1.5 sans-serif;color:#000">
<p style="margin:8px">Black text on whatever the canvas is.</p>
</body></html>`

/**
 * The layout checks' pages (#111), one case each, every one on the same plain page. The
 * first three are findings below `LAYOUT_MOBILE_MAX` CSS px wide and nowhere else; the last
 * three are never findings at any width.
 *
 * - `overflow`: a banner 600px wide below the breakpoint, so the page scrolls sideways.
 * - `row`: a row of fixed-width items below the breakpoint whose last, the Apply button,
 *   sits wholly past the right edge and is what widens the page (#131). Beside it, a fixed
 *   drawer parked wholly off the right edge, which widens nothing and is never named.
 * - `clipped`: a 300px line inside a 200px `overflow: hidden` box, below the breakpoint.
 * - `drawer`: a fixed menu translated wholly off the left edge.
 * - `carousel`: a strip of slides wider than the viewport inside `overflow-x: auto`.
 * - `ignored`: a 2000px element marked `data-breakpoint-ignore`, in a page that hides its
 *   horizontal overflow so it does not scroll.
 */
export const LAYOUT_MOBILE_MAX = 600

const LAYOUT_CASES: Readonly<Record<string, string>> = {
  overflow: `<style>
  #banner { width: 100%; height: 40px; background: #c33 }
  @media (max-width: ${LAYOUT_MOBILE_MAX}px) { #banner { width: 600px } }
</style>
<div id="banner"></div>`,
  row: `<style>
  .row { display: flex; gap: 12px }
  .row > * { flex: 1 1 0; min-width: 0; height: 40px; background: #c33 }
  @media (max-width: ${LAYOUT_MOBILE_MAX}px) {
    .row > * { flex: none }
    .row > .label { width: 72px }
    .row > .code { width: 300px }
    .row > .apply { width: 120px }
  }
</style>
<div class="row"><span class="label">Coupon</span><span class="code"></span><button class="apply">Apply</button></div>
<div style="contain: paint; height: 20px"><span style="position: absolute; left: 200vw">Clipped</span></div>
<nav class="drawer" style="position: fixed; top: 0; right: 0; width: 280px; height: 100vh;
  transform: translateX(100%); background: #333"><a href="#">Home</a></nav>`,
  clipped: `<style>
  .box { width: 400px; max-width: 100%; height: 60px; overflow: hidden; background: #eee }
  .line { width: 300px; height: 20px; background: #36c }
  @media (max-width: ${LAYOUT_MOBILE_MAX}px) { .box { width: 200px } }
</style>
<div class="box"><div class="line" data-testid="clipped-line"></div></div>`,
  drawer: `<style>
  #drawer { position: fixed; top: 0; left: 0; width: 280px; height: 100vh;
    transform: translateX(-100%); background: #333 }
</style>
<nav id="drawer"><a href="#">Home</a></nav>`,
  carousel: `<style>
  .carousel { overflow-x: auto; white-space: nowrap }
  .slide { display: inline-block; width: 300px; height: 80px; background: #9c6; overflow: hidden }
  .art { width: 400px; height: 80px }
</style>
<div class="carousel">${'<div class="slide"><div class="art"></div></div>'.repeat(8)}</div>`,
  ignored: `<style>
  body { overflow-x: hidden }
  .marquee { width: 2000px; height: 30px; background: #fc3 }
</style>
<div class="marquee" data-breakpoint-ignore></div>
<div style="position: absolute; left: 200vw; white-space: nowrap">${'<span>Hidden</span>'.repeat(1001)}</div>`
}

export const LAYOUT_PAGES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.keys(LAYOUT_CASES).map((name) => [name, `/layout/${name}`])
)

function layoutPage(name: string): string | undefined {
  const body = LAYOUT_CASES[name]
  if (body === undefined) return undefined
  return `<!doctype html>
<html><head><meta name="viewport" content="width=device-width"><title>${name}</title></head>
<body style="margin:0;font:16px/1.5 sans-serif">
<h1>${name}</h1>
${body}
</body></html>`
}

export const FLOOD_PATH = '/flood'
export const FLOOD = { entries: 2_000, milliseconds: 1_000 } as const

const FLOOD_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>flood</title>
<script>
  window.flooded = new Promise((resolve) => {
    const total = ${FLOOD.entries};
    const span = ${FLOOD.milliseconds};
    const start = performance.now();
    let sent = 0;
    function tick() {
      const due = Math.min(total, Math.ceil(((performance.now() - start) / span) * total));
      while (sent < due) console.log('flood ' + sent++);
      if (sent < total) setTimeout(tick, 4);
      else resolve(performance.now() - start);
    }
    tick();
  });
</script>
</head>
<body><p>flood</p></body>
</html>
`

/**
 * The pages `settle` is proved against. Each logs and fetches every `BUSY.everyMs`: `/busy`
 * for as long as `?for=` says and then once more to say it is done, `/restless` for as
 * long as the page lives. Each fetch takes `BUSY.fetchMs` to answer, so a request is in
 * flight for most of every tick. `/socket` opens a websocket to `/ws` and leaves it open,
 * as a dev server's HMR client does, and says so in `data-socket`.
 */
export const BUSY = { everyMs: 100, fetchMs: 60 } as const

function busyPage(forMs: number | null): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>busy</title>
<script>
  const start = performance.now();
  let tick = 0;
  const timer = setInterval(() => {
    const until = ${forMs === null ? 'Infinity' : forMs};
    if (performance.now() - start >= until) {
      clearInterval(timer);
      console.log('busy done');
      return;
    }
    console.log('busy ' + tick++);
    fetch('/slow?ms=${BUSY.fetchMs}&n=' + tick).catch(() => {});
  }, ${BUSY.everyMs});
</script>
</head>
<body><p>busy</p></body>
</html>
`
}

/**
 * Where `/lead`'s three ways out go. `#link` goes to `linked`; `#redirect` goes through
 * `/redirect` and lands on `redirected`; `#script` sets `location` to `scripted`.
 */
export const LEAD = {
  path: '/lead',
  linked: '/linked',
  redirected: '/redirected',
  scripted: '/scripted'
} as const

const LEAD_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>lead</title>
</head>
<body>
<a id="link" href="${LEAD.linked}">a link</a>
<a id="redirect" href="/redirect?to=${encodeURIComponent(LEAD.redirected)}">a redirect</a>
<button id="script" type="button" onclick="location.href = '${LEAD.scripted}'">a script</button>
</body>
</html>
`

/**
 * `/route`'s ways of moving and of asking for a window. Every path under `/route` serves the
 * same page, as a single-page app's server does, so a pane can load any URL its router wrote.
 * `#push` and `#pushAgain` call `pushState` to `pushed` and `pushedAgain`, `#replace` calls
 * `replaceState` to `replaced`, `#hash` sets the hash to `hash`, and `#back` calls
 * `history.back()`. `#blank` is a `target=_blank` link and `#open` a button calling
 * `window.open`, both to `opened`: whether either has a user gesture is up to the click.
 * `#redirect` is a plain link to `redirect`, which, loaded in full, `replaceState`s itself to
 * `redirected` straight away, as a single-page app's client-side redirect does (#105).
 */
export const ROUTE = {
  path: '/route',
  pushed: '/route/pushed',
  pushedAgain: '/route/again',
  replaced: '/route/replaced',
  hash: '#hashed',
  opened: '/route/opened',
  redirect: '/route/redirect',
  redirected: '/route/redirected'
} as const

const ROUTE_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>route</title>
<script>
  if (location.pathname === '${ROUTE.redirect}') history.replaceState({}, '', '${ROUTE.redirected}');
</script>
</head>
<body>
<button id="push" type="button" onclick="history.pushState({}, '', '${ROUTE.pushed}')">pushState</button>
<button id="pushAgain" type="button" onclick="history.pushState({}, '', '${ROUTE.pushedAgain}')">pushState again</button>
<button id="replace" type="button" onclick="history.replaceState({}, '', '${ROUTE.replaced}')">replaceState</button>
<button id="hash" type="button" onclick="location.hash = '${ROUTE.hash}'">a hash change</button>
<button id="back" type="button" onclick="history.back()">history.back()</button>
<a id="blank" href="${ROUTE.opened}" target="_blank">a new window</a>
<button id="open" type="button" onclick="window.open('${ROUTE.opened}')">window.open</button>
<a id="redirect" href="${ROUTE.redirect}">a client-side redirect</a>
</body>
</html>
`

const SOCKET_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>socket</title>
<script>
  const socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  socket.addEventListener('open', () => (document.documentElement.dataset.socket = 'open'));
  socket.addEventListener('close', () => (document.documentElement.dataset.socket = 'closed'));
</script>
</head>
<body><p>socket</p><a id="again" href="/socket?again">another socket page</a></body>
</html>
`

/** The websocket handshake's answer, by RFC 6455. Nothing is ever sent over it. */
function acceptSocket(request: IncomingMessage, socket: Socket, open: Set<Socket>): void {
  const key = request.headers['sec-websocket-key']
  if (new URL(request.url ?? '/', 'http://fixture').pathname !== '/ws' || typeof key !== 'string') {
    socket.destroy()
    return
  }
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64')
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      ''
    ].join('\r\n')
  )
  open.add(socket)
  socket.on('error', () => socket.destroy())
  socket.on('close', () => open.delete(socket))
}

/**
 * The other origin rides on the document, because a module script has no `currentScript`.
 * The viewport is the device's, as a responsive site declares it: without it a pane with
 * the mobile flag lays out at Chromium's 980 CSS px whatever its width.
 */
function bundledPage(entry: string, other: string): string {
  return `<!doctype html>
<html data-other="${other}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>bundled</title>
<script type="module" src="${entry}"></script>
</head>
<body><p>bundled</p></body>
</html>
`
}

function asset(scale: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><text y="12">${scale}</text></svg>`
}

/** The one request handler both the plain and the TLS origins answer with. */
function respond(
  origin: () => string,
  other: () => string,
  recorded: RecordedRequest[]
): RequestListener {
  return (request, response) => {
    recorded.push({ origin: origin(), url: request.url ?? '/', headers: { ...request.headers } })
    if (request.url === '/favicon.ico') {
      response.writeHead(204).end()
      return
    }
    const target = new URL(request.url ?? '/', 'http://fixture')
    if (target.pathname === '/asset') {
      response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' })
      response.end(asset(target.searchParams.get('x') ?? '?'))
      return
    }
    if (target.pathname === '/console' || target.pathname === '/console.js') {
      const script = target.pathname === '/console.js'
      response.writeHead(200, {
        'content-type': script ? 'text/javascript' : 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(script ? CONSOLE_SCRIPT : consolePage(other()))
      return
    }
    if (target.pathname === FLOOD_PATH) {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(FLOOD_PAGE)
      return
    }
    if (target.pathname === '/busy' || target.pathname === '/restless') {
      const forMs = target.pathname === '/busy' ? Number(target.searchParams.get('for')) || 0 : null
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(busyPage(forMs))
      return
    }
    if (target.pathname === '/slow') {
      const milliseconds = Math.max(0, Number(target.searchParams.get('ms')) || 0)
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
        response.end('slow')
      }, milliseconds)
      return
    }
    if (target.pathname === LEAD.path) {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(LEAD_PAGE)
      return
    }
    if (target.pathname === ROUTE.path || target.pathname.startsWith(`${ROUTE.path}/`)) {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(ROUTE_PAGE)
      return
    }
    if (target.pathname === BARE.light || target.pathname === BARE.dark) {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(barePage(target.pathname === BARE.dark ? 'dark' : 'light'))
      return
    }
    if (target.pathname === '/socket') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(SOCKET_PAGE)
      return
    }
    if (target.pathname === '/resolution') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(RESOLUTION_PAGE)
      return
    }
    if (Object.hasOwn(RESOLUTION_SCRIPTS, target.pathname)) {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
      response.end(RESOLUTION_SCRIPTS[target.pathname as keyof typeof RESOLUTION_SCRIPTS])
      return
    }
    if (target.pathname === BUNDLE_PATH || target.pathname.startsWith(`${BUNDLE_PATH}/`)) {
      // Built on first asking, so a test that never loads it never waits on a bundler.
      void bundle().then(
        ({ entries, files }) => {
          const file = files.get(target.pathname)
          const name = target.searchParams.get('entry') ?? 'main'
          if (target.pathname === BUNDLE_PATH && BUNDLE_ENTRIES.includes(name as BundleEntry)) {
            response.writeHead(200, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store'
            })
            response.end(bundledPage(entries[name as BundleEntry], other()))
          } else if (file === undefined) {
            response.writeHead(404).end()
          } else {
            const type = target.pathname.endsWith('.map') ? 'application/json' : 'text/javascript'
            response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
            response.end(file)
          }
        },
        (error: unknown) => {
          response.writeHead(500, { 'content-type': 'text/plain' }).end(String(error))
        }
      )
      return
    }
    const layout = target.pathname.startsWith('/layout/')
      ? layoutPage(target.pathname.slice('/layout/'.length))
      : undefined
    if (layout !== undefined) {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(layout)
      return
    }
    if (target.pathname === TALL_PATH) {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(TALL_PAGE)
      return
    }
    if (target.pathname === '/redirect') {
      response.writeHead(302, { location: target.searchParams.get('to') ?? '/' }).end()
      return
    }
    const sendPage = (): void => {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
      })
      response.end(page(origin(), other()))
    }
    if (target.pathname === '/delay') {
      const milliseconds = Math.max(0, Number(target.searchParams.get('ms')) || 0)
      setTimeout(sendPage, milliseconds)
      return
    }
    sendPage()
  }
}

/** Dual-stack, so `localhost` answers whichever loopback address it resolves to. */
function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port: 0, host: '::', ipv6Only: false }, () => {
      resolve((server.address() as AddressInfo).port)
    })
  })
}

function close(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise<void>((resolve) => server.close(() => resolve()))
}

async function serve(
  host: string,
  other: () => string,
  recorded: RecordedRequest[],
  sockets: Set<Socket>
): Promise<{ server: Server; origin: string }> {
  let origin = ''
  const server = createServer(respond(() => origin, other, recorded))
  server.on('upgrade', (request: IncomingMessage, socket: Socket) =>
    acceptSocket(request, socket, sockets)
  )
  const port = await listen(server)
  origin = `http://${host}:${port}`
  return { server, origin }
}

export async function startSecureFixture({
  host,
  certificate
}: SecureFixtureOptions): Promise<SecureFixture> {
  const recorded: RecordedRequest[] = []
  let origin = ''
  const server = createSecureServer(
    certificate,
    respond(
      () => origin,
      () => origin,
      recorded
    )
  )
  const port = await listen(server)
  origin = `https://${host}:${port}`

  return {
    origin,
    requests: () => [...recorded],
    close: () => close(server)
  }
}

export async function startFixture(): Promise<Fixture> {
  const origins = { a: '', b: '' }
  const recorded: RecordedRequest[] = []
  const sockets = new Set<Socket>()
  const a = await serve('127.0.0.1', () => origins.b, recorded, sockets)
  const b = await serve('localhost', () => origins.a, recorded, sockets)
  origins.a = a.origin
  origins.b = b.origin

  return {
    a: a.origin,
    b: b.origin,
    requests: () => [...recorded],
    openSockets: () => sockets.size,
    close: async () => {
      // An upgraded socket is no longer the server's, so closing it is not either.
      for (const socket of sockets) socket.destroy()
      for (const { server } of [a, b]) await close(server)
    }
  }
}
