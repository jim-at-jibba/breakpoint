# Proving a change against the running app

How a proof agent gets real evidence from Breakpoint: start the app in a sandbox, drive it
from the CLI, its socket or Playwright, and keep what it printed or drew. Reading the code
is not evidence. A unit test run supports a claim, but it does not prove it on its own.

Everything below was run and checked on macOS. Work from the worktree root. Put scripts
and evidence **outside the repository**, for example in `/tmp/proof-<ticket>/`, and leave
the tree exactly as you found it.

## 1. Build first, every time

```sh
[ -d node_modules ] || npm ci
npm run build
```

The CLI and the e2e harness both run `out/`, not the source. A stale `out/` produces
confusing failures, such as every pane stuck at `loading` and `--wait` timing out, that
look like the bug you are proving. Rebuild after every commit you prove.

## 2. Never touch the developer's Breakpoint

The developer probably has Breakpoint open. A CLI command without a sandbox hands off to
*their* app and moves *their* panes. Always export a throwaway user data directory and
socket first:

```sh
export BREAKPOINT_USER_DATA=$(mktemp -d /tmp/bp-XXXX)
export BREAKPOINT_SOCKET=$BREAKPOINT_USER_DATA/s.sock   # keep it short: ~104-byte limit
BP=$PWD/bin/breakpoint
```

Each sandbox is its own app instance, so several proof agents can run at once without
clashing. Finish with `$BP quit`.

## 3. Something for the panes to load: the e2e fixture

`e2e/fixture.ts` serves two loopback origins, `a` (`127.0.0.1`) and `b` (`localhost`),
each on a free port. Its header comment lists every page. The useful ones:

| Path | What it does |
|---|---|
| `/` | Hit targets, hairline rules, a `target=_blank` link, a `window.open` button, a DPR-revealing `srcset` image, a scheme swatch |
| `/console` | Logs at every level, throws, leaves an unhandled rejection, triggers a CORS error and a failed load |
| `/resolution` | Logs from scripts that resolve to paths in a repo |
| `/bundled`, `/bundled?entry=responsive` | A production-style bundle with source maps. `responsive` throws only below 640 CSS px |
| `/flood` | 2,000 entries in one second |
| `/route`, `/route/…` | One single-page app at every path: buttons for `pushState`, `replaceState`, a hash change and `history.back()`, a `target=_blank` link and a `window.open` button |
| `/delay?ms=N` | Answers after N ms |

To run it on its own, keep this script outside the repo:

```ts
// /tmp/proof-<ticket>/serve.ts  —  run: npx vite-node /tmp/proof-<ticket>/serve.ts
import { resolve } from 'node:path'
const { startFixture } = await import(resolve(process.cwd(), 'e2e/fixture.ts'))
const f = await startFixture()
console.log(JSON.stringify({ a: f.a, b: f.b }))
```

```sh
npx vite-node /tmp/proof-<ticket>/serve.ts > /tmp/proof-<ticket>/fixture.json &
# wait until fixture.json has a line, then:
A=$(node -p "require('/tmp/proof-<ticket>/fixture.json').a")
```

If you need a page the fixture does not have, write it beside your script and serve it
from there. Do not add it to `e2e/` unless the Ticket asks for it.

## 4. Driving the app from the CLI

```sh
$BP open "$A/console" --wait --json   # starts the app; an ad hoc project allowed on $A
$BP state --json                      # panes, load state, error counts, cursor
$BP logs --errors --json              # also --pane, --level, --since <cursor|5m>
$BP changes --since <cursor> --json
$BP quit
```

`open` with no project open creates an ad hoc project whose allowed origins are that URL's
origin. Two things to know:

- **`breakpoint .` makes a repo project that starts at `http://localhost:3000`.** With nothing
  there, `--wait` times out after 30 s. Do not pass `--wait` to `.`. Open the fixture
  afterwards.
- **`open` from the CLI is refused (`ORIGIN_NOT_ALLOWED`) for an origin the project does not
  allow** (ADR-0013). To use both fixture origins, or a repo project, set the list over the
  socket (next section).

`--background` works and keeps the window from taking focus. Prefer it.

## 5. Routes the CLI does not expose: the socket

Every behaviour is a route (`src/shared/routes.ts`), and the socket takes one JSON line
per request. Keep this helper outside the repo:

```js
// /tmp/proof-<ticket>/route.mjs  —  run: node route.mjs <route> '<json params>'
import { connect } from 'node:net'
const [route, params] = process.argv.slice(2)
const s = connect(process.env.BREAKPOINT_SOCKET)
let buf = ''
s.on('connect', () => s.write(JSON.stringify({ id: 'proof', route, params: params ? JSON.parse(params) : undefined }) + '\n'))
s.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { console.log(buf.slice(0, i)); s.destroy() } })
s.on('error', (e) => { console.error(e.message); process.exit(3) })
```

```sh
node route.mjs project.setAllowedOrigins "{\"origins\":[\"$A\",\"$B\"]}"
node route.mjs panes.evaluate '{"expression":"location.pathname"}'   # every pane; add "pane":"<id>" for one
```

`panes.evaluate` is how to make a page do something on demand: inject an iframe, reject
a promise, scroll. Its answers come back per pane. Anything the page logs while it runs
reaches the log like any other entry.

## 6. UI evidence: Playwright against the real window

For anything visible (the Console, pane headers, the panel), drive the real window with
the e2e harness and save screenshots. Keep the script outside the repo and run it from the
worktree root:

```ts
// /tmp/proof-<ticket>/ui.ts  —  run: npx vite-node /tmp/proof-<ticket>/ui.ts
import { resolve } from 'node:path'
import { mkdirSync } from 'node:fs'
const ROOT = process.cwd()
const { Sandbox, launchApp, closeApp, runCli } = await import(resolve(ROOT, 'e2e/harness.ts'))
const { startFixture } = await import(resolve(ROOT, 'e2e/fixture.ts'))
const out = '/tmp/proof-<ticket>/evidence'
mkdirSync(out, { recursive: true })

const fixture = await startFixture()
const sandbox = new Sandbox()                // its own user data and socket
const launched = await launchApp(sandbox)
try {
  const window = await launched.app.firstWindow()
  const r = await runCli(sandbox, ['open', `${fixture.a}/console`, '--wait', '--json'])
  console.log('open', r.code, r.stdout.slice(0, 200))
  await window.waitForTimeout(1500)
  await window.screenshot({ path: `${out}/console.png` })
  // window.getByRole(...).click(), window.keyboard, etc. Then screenshot each state.
} finally {
  await closeApp(launched)
  sandbox.dispose()
  await fixture.close()
}
```

`runCli(sandbox, args)` returns `{ code, stdout, stderr }`, and `sendRaw(sandbox.socketPath,
requestLine(route, params))` sends a route. Both come from `e2e/harness.ts`. The specs in
`e2e/` show how each surface is reached. `e2e/console-rows.spec.ts`, `console.spec.ts` and
`pane-header.spec.ts` are good starting points for Console and header work. Read the
screenshot back before you mark a criterion ✅.

Screenshots of the window are reliable. Screenshots *of a pane's page* through CDP
`Page.captureScreenshot` are not: a pane emulating more DPR than the display tiles (issue #2).
A pane's own guest `webContents.capturePage()`, scaled to its CSS viewport, is reliable while the
pane is drawn wholly inside the window (ADR-0031). `capturePane` in `src/main/capture.ts` does
that and refuses a pane that is not whole, and `e2e/capture.spec.ts` shows how to run it from a
script.

## 7. Running the e2e suite

`npx playwright test e2e/<file>.spec.ts --reporter=line` runs one spec against `out/`, so
build first. The whole suite takes about 4 minutes locally and is flaky on CI (#47). A
failure in a spec your change did not touch is worth noting, not chasing. The Check
(`docs/agents/check.sh`) leaves e2e out on purpose.

## 8. Logging in

Nothing to log in to. Breakpoint has no accounts, and the fixture needs no credentials.
