# Phase 3 exit check: sync against a real Next.js app and a Vite SPA (#94)

The exit criterion for Phase 3 (#84, decision 20). CI proves sync's behaviour with fixture
routes. This plan proves it against real dev servers we did not write to be followable:
Next.js App Router, whose router ignores replayed history state (ADR-0029), and a Vite SPA
with its own HMR socket.

Built for `factory prove`. Each `##` section with checks is worked by its own agent, and
the text outside the checks is shared. Run it at a `--ref` that has #91, #92, #93, #95, #96
and #101 in it. Main has all six from `fe8526f`.

```
factory prove docs/workflows/plans/2026-12-02-phase-3-exit-plan.md --ref main
```

Results go on #94 as a comment. Every ❌ becomes its own issue (`factory prove … --tickets`).

## What this does NOT retest

The e2e specs own these against the fixture: `following.spec.ts`, `history.spec.ts`,
`scroll-sync.spec.ts` and `settle.spec.ts`. This plan does not repeat their edge cases:
certificate-held followers, a removed leader, fragment-only windows, echo suppression
arithmetic, or the quiet-window maths. Only the real-app half is tested here.

---

## Setup (shared by every section)

Follow `docs/agents/proof.md` for anything not said here. **This machine is Linux
(Hyprland).** proof.md was written on macOS, so ignore its macOS paths.

1. **Build** from the worktree root: `[ -d node_modules ] || npm ci; npm run build`.
2. **Sandbox, always.** The developer's own Breakpoint is probably open.
   ```sh
   export BREAKPOINT_USER_DATA=$(mktemp -d /tmp/bp-XXXX)
   export BREAKPOINT_SOCKET=$BREAKPOINT_USER_DATA/s.sock
   BP=$PWD/bin/breakpoint
   ```
   Put `route.mjs` from proof.md §5 in your evidence directory. Every
   `node route.mjs …` below means that helper.
3. **The apps** live outside the repo, in `~/Projects/breakpoint/test-apps/`, each in its
   own git repo. Read its `README.md` first: it lists every route and control id this plan
   uses.

   | App | Dir | Start | URL |
   |---|---|---|---|
   | Next.js 16 (App Router) | `next-app` | `npm run dev` | `http://localhost:3100` |
   | Vite + React SPA | `vite-app` | `npm run dev` | `http://localhost:5173` |

   Start the dev server in the background and log its output to your evidence directory.
   Wait until the URL answers 200. If the port is taken and `setup.md` does not say an
   earlier section started that server, **stop and report**: something else is serving
   it, and you would be testing the wrong thing.
   **Each section edits app files only through the steps it gives. Finish with
   `git -C <app dir> checkout .`** so the next section starts clean.
4. **Open the app** as an ad hoc project. That allows the app's origin:
   ```sh
   $BP open http://localhost:3100/ --background --wait --json
   $BP state --json | jq '[.project.panes[] | {id, name, width}]'
   ```
   Note the pane ids. There should be three (Mobile, Tablet, Desktop). In the checks,
   **pane 0** means the first of them, the one you act in.
5. **Useful reads:**
   ```sh
   where() { node route.mjs panes.evaluate '{"expression":"location.pathname + location.search + location.hash"}'; }
   C=$($BP state --json | jq .cursor)        # take a cursor before each act
   $BP changes --since $C --json             # project.led, pane.loaded, project.stepped …
   $BP logs --since $C --json                # console lines, e.g. "next-app loaded: …"
   ```
   **Acting in one pane:** `node route.mjs panes.evaluate '{"pane":"<pane 0 id>","expression":"document.querySelector(\"#link-about\").click()"}'`.
   `panes.evaluate` runs with a user gesture (`src/shared/console.ts`, `evaluateParams`),
   so a click through it counts as the developer's click.
6. **No new window:** `hyprctl clients -j | jq '[.[] | select(.class | test("reakpoint"))] | length'`
   before and after. A count that goes up is a new window. If `hyprctl` is not available,
   count `webContents` by type through the e2e harness instead (proof.md §6, and
   `contentsByType` in `e2e/following.spec.ts`).
7. **Every check names its evidence:** the command, its output, and the cursor range read.
   Wait for the panes rather than sleeping: `$BP settle --timeout 15000 --json` after each
   act, unless the check is timing `settle` itself.
8. **Sections run one at a time, and each reuses what an earlier one set up.** The first
   section records the sandbox paths, `BP`, the evidence directory, each dev server's pid
   and log, and the pane ids in `setup.md`. Later sections read it and re-export the same
   `BREAKPOINT_USER_DATA` and `BREAKPOINT_SOCKET`. The first Vite section (V1) starts
   vite-app. Its origin is not allowed yet, so it first runs
   `node route.mjs project.setAllowedOrigins '{"origins":["http://localhost:3100","http://localhost:5173"]}'`,
   then `$BP open http://localhost:5173/ --wait`. Add vite-app to `setup.md` when you do. Leave the app and the
   dev servers running at the end of a section. **The last section (V6)** finishes with
   `$BP quit` and stops both dev servers.

A pane that **follows** reloads in full at the leader's URL. It does not replay the route
change. That is by design (ADR-0029), not a failure. A pane already at the leader's URL
does not follow.

---

## N1. Next.js: open, links and route changes are followed

- [ ] `$BP open http://localhost:3100/long --wait`: every pane is at `/long`, and changes show `project.navigated` and one `pane.loaded` per pane
- [ ] Client-side link: click `#link-about` in pane 0. Every pane ends at `/about`, with one `project.led` (`leader` = pane 0, `inPage: true`) and exactly one `pane.loaded` per *other* pane
- [ ] Full-load link: click `#anchor-about` in pane 0. Every pane ends at `/about?via=anchor`, with one `project.led` (`inPage: false`)
- [ ] Redirect: click `#anchor-redirect` in pane 0. Every pane ends at `/about?via=redirect`, and the one `project.led` names that URL, not `/redirect`
- [ ] `router.push` (`#push`) and `router.replace` (`#replace`) in pane 0 are each followed by every pane to their `?via=` URL
- [ ] Hash change: click `#link-hash` in pane 0 from `/long`. Every pane ends at `/long#middle`
- [ ] **No loops:** after each act above, wait 5 s and read changes again. Exactly one `project.led` per act, no more `pane.loaded` entries, and `where` is unchanged. Record the totals per act in a table
- [ ] Each pane's React router agrees with its URL: `#where`'s `data-pathname` equals `location.pathname` in every pane after the client-side link

## N2. Next.js: back, forward and reload move every pane

- [ ] From `/`, click `#link-about` then `#link-long` in pane 0 (two leads). `$BP back --wait --json` puts every pane on `/about`, and `$BP forward --wait --json` puts every pane on `/long`
- [ ] The page's own history: from the same state, click `#history-back` in pane 0. Every pane steps back to `/about`, and a toolbar-equivalent `$BP forward --wait` then lands every pane on `/long`
- [ ] `$BP reload --wait --json`: every pane reloads once. Count one `next-app loaded:` console line per pane since the cursor, and `project.stepped` with `step: "reload"`
- [ ] `$BP reload --hard --wait --json` does the same with `step: "hardReload"`
- [ ] Every command above exits 0 within its `--wait`, and none of them produces a `project.led`

## N3. Next.js: new windows open in place

- [ ] Click `#blank` (`target=_blank`) in pane 0. Pane 0 goes to `/about?via=blank`, every other pane follows, and the window count from Setup 6 is unchanged
- [ ] Click `#window-open` in pane 0. It goes the same way to `/about?via=open`, again with no new window
- [ ] A gestureless `window.open` creates no window, moves no pane, and writes `pane.windowDenied` with `reason: "gesture"`. `panes.evaluate` always carries a gesture, so let it expire: evaluate `setTimeout(() => window.open("/about?via=late"), 8000)` in pane 0, then wait 10 s. If it opened anyway, say so and repeat it from the e2e harness with `executeJavaScript(script, false)`. Do not mark it ✅ on the setTimeout alone if the result is ambiguous

## N4. Next.js: scroll sync follows a long page

- [ ] `breakpoint state --json` shows scroll sync on (`.scrollSync.enabled` is `true`), and no pane is degraded with cause `scroll`
- [ ] On `/long`, evaluate `window.scrollTo(0, document.documentElement.scrollHeight)` in pane 0. Within 2 s, every pane's `scrollY / (scrollHeight - innerHeight)` reads ≥ 0.99
- [ ] Scroll pane 0 to half its height. Every pane reads 0.5 ± 0.02. Then scroll *another* pane to 0.25: every pane reads 0.25 ± 0.02, so the lead changed hands
- [ ] No oscillation: sample every pane's `scrollY` five times, 200 ms apart, after the last move. Each pane's values are identical
- [ ] Following a route change keeps sync working: click `#link-home`, then `#link-long`, then repeat the bottom check
- [ ] `node route.mjs app.setScrollSync '{"enabled":false}'`, then scroll pane 0: the others stay put. Turn it back on and confirm sync resumes without a reload

## N5. Next.js: hot update and full reload

- [ ] At `/`, click `#counter` twice in **every** pane, so each reads `count: 2`
- [ ] Hot update: change `HMR marker: v1` to `v2` in `next-app/app/edit-me.tsx`. Within 10 s every pane's `#hmr-marker` reads `v2` and its `#counter` still reads `count: 2`. Since the cursor there is no `pane.loaded`, no `project.led`, and no `next-app loaded:` line
- [ ] Full reload: change `r1` to `r2` in `next-app/app/reload-marker.ts`. Every pane reloads **exactly once**. Since the cursor, each pane has one `next-app loaded: / marker=r2` line and one `pane.loaded`, with no second wave 10 s later. Each pane leading itself at the URL every other pane is already on is expected (ADR-0029, "a dev server's full reload"), and no pane follows. Record what `project.led` entries appeared
- [ ] If the full reload does not happen at all (Next kept the edit as a hot update), record that as a finding about the app rather than about Breakpoint, and say what the console showed
- [ ] `git -C ~/Projects/breakpoint/test-apps/next-app checkout .` afterwards

## N6. Next.js: settle resolves, and how long it took

- [ ] After a load: `$BP open http://localhost:3100/slow` (no `--wait`), then immediately `time $BP settle --json`. It exits 0, and only after `#slow` reads `6/6` in every pane: check with evaluate straight after it returns. Record the elapsed time, which should be about ≥ 3 s
- [ ] After a hot update: on `/`, edit `edit-me.tsx` and run `time $BP settle --json` straight away. It exits 0. Record the time
- [ ] After a full reload: edit `reload-marker.ts` and run `time $BP settle --json` straight away. It exits 0. Record the time
- [ ] The HMR websocket does not block it: with the dev server running and every page idle, `time $BP settle --json` returns in under 2 s
- [ ] A `TIMEOUT` names the reason: run `$BP settle --timeout 1000 --json` straight after `open …/slow`. It exits 1 with `TIMEOUT`, and `details.panes` names requests in flight or recent activity for each pane
- [ ] A table of every time recorded above, in ms, goes in this section's result

---

## V1–V6. Vite SPA: the same six sections

Run **N1–N6 again against `vite-app` at `http://localhost:5173`**, with these differences.
Its README maps each control id to its route, and the ids match next-app's where the
control exists.

- **The redirect is client-side, not a 307.** `/redirect` loads the SPA, then
  `<Navigate replace>` replaces it with `/about?via=redirect`. So the N1 redirect check
  passes if every pane ends at `/about?via=redirect`, nothing loops, and the totals are
  stable after 5 s. There may be more than one `project.led`, for example one for the
  load and one for the replace. Record exactly which leads appeared. This case is the
  point of running a real SPA.
- **Hot update:** edit the file the README names for the HMR marker. React Fast Refresh
  should keep `#counter`.
- **Full reload:** edit the file the README names as imported outside the React tree.
  Vite's HMR then sends a `full-reload`.
- **Logged loads:** the per-load console line reads `vite-app loaded: …`.
- Client routing is the app's own router (React Router), so `inPage: true` leads come from
  `pushState`, as with Next.

## V1. Vite: open, links and route changes are followed
- [ ] Every N1 check, against vite-app

## V2. Vite: back, forward and reload move every pane
- [ ] Every N2 check, against vite-app

## V3. Vite: new windows open in place
- [ ] Every N3 check, against vite-app

## V4. Vite: scroll sync follows a long page
- [ ] Every N4 check, against vite-app

## V5. Vite: hot update and full reload
- [ ] Every N5 check, against vite-app, finishing with `git -C ~/Projects/breakpoint/test-apps/vite-app checkout .`

## V6. Vite: settle resolves, and how long it took
- [ ] Every N6 check, against vite-app, with the timings table
