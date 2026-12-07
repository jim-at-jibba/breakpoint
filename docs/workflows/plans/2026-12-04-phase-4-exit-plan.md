# Phase 4 exit check: an agent fixes a seeded mobile overflow (#119)

The exit criterion for Phase 4 (#110, decision 23): *Claude Code in a terminal, with no MCP
configured, fixes a seeded mobile overflow bug using only observe commands, navigation and
one composite screenshot. `breakpoint check` works in a git hook.*

CI proves the detectors, `shot`, `assert-clean` and the Layout tab against fixture routes.
This plan proves the loop they exist for, end to end: a fresh agent session that knows
nothing but the app's `AGENTS.md` and `breakpoint agent-guide`, on a real Next.js dev
server, and a real pre-commit hook.

Built for `factory prove`. Each `##` section with checks is worked by its own agent, one
at a time, and the text outside the checks is shared. Run it at a `--ref` that has #111,
#112, #113, #118, #130 and #131 in it.

```
factory prove docs/workflows/plans/2026-12-04-phase-4-exit-plan.md --ref main
```

Results go on #119 as a comment. Every ❌ becomes its own issue (`factory prove … --tickets`).

## What this does NOT retest

`check.spec.ts`, `layout.spec.ts`, `assert-clean.spec.ts`, `capture.spec.ts` and
`layout-tab.spec.ts` own the detector rules, ignore rules, caps, incomplete and skipped
panes, and capture geometry against the fixture. This plan does not repeat them.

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
   Put `route.mjs` from proof.md §5 in your evidence directory. Every `node route.mjs …`
   below means that helper.
3. **The app** is `~/Projects/breakpoint/test-apps/next-app`, its own git repo. Read its
   `README.md` and `AGENTS.md` first. `/overflow` is a checkout page with **one real bug**
   (the coupon row is about 520 px of fixed-width controls, so it pushes a 390 px phone
   sideways) and **one deliberate sideways scroller** (`#carousel`, `overflow-x: auto`),
   which is not a bug. The seeded state is commit `cd2b5e3` or later on `master`, the app's default branch.
   - Work on a throwaway branch so the seeded bug survives for the next run:
     `git -C <app> switch -c proof-119-$(date +%s)` from `master`. Record the branch name.
   - Start `npm run dev` in the background, logging to your evidence directory, and wait
     for `http://localhost:3100/overflow` to answer 200. If port 3100 is taken and
     `setup.md` does not say an earlier section started it, **stop and report**.
4. **Open the app as the repo's project**, which is how the agent will see it
   (`breakpoint .` inside the app). A new project starts on `http://localhost:3000`, so
   point it at the app first:
   ```sh
   cd ~/Projects/breakpoint/test-apps/next-app
   $BP . --background --wait --json            # creates the project for this repo
   node route.mjs project.setAllowedOrigins '{"origins":["http://localhost:3100"]}'
   $BP open http://localhost:3100/overflow --wait --json
   $BP . --wait --json | jq '{url: .project.url, panes: [.project.panes[] | {id, name, width}]}'
   ```
   The last command must show `/overflow` as the project URL, so that the agent's own
   `breakpoint . --wait` lands there. Note the pane ids: Mobile 390, Tablet 820,
   Desktop 1440.
5. **Sections run one at a time, and each reuses what an earlier one set up.** The first
   section records the sandbox paths, `BP`, the evidence directory, the app branch, the dev
   server's pid and log, and the pane ids in `setup.md`. Later sections read it and
   re-export the same `BREAKPOINT_USER_DATA` and `BREAKPOINT_SOCKET`. Leave the app and the
   dev server running at the end of a section. **The last section (E4)** cleans up.
6. **Every check names its evidence:** the command, its output and exit code, and the
   files it refers to. `$BP settle --timeout 15000 --json` before every `check` or `shot`.

---

## E1. The seeded bug is what Breakpoint says it is

- [ ] `$BP check --json` exits `1`. There is exactly one finding group, `page-overflow` on `:root`, in **Mobile only**, of more than 100 px. Tablet and Desktop are `checked` with 0 findings
- [ ] Its offenders name the coupon row's Apply button (the element wholly past the right edge) as the widest, not only `#coupon` (#131)
- [ ] `#carousel` and its cards appear nowhere in the result, in any pane
- [ ] `$BP shot --all --json` exits `0` and prints a path under `$TMPDIR/breakpoint/`. Open the PNG and look at it: three labelled panes, Mobile/Tablet/Desktop, **white page backgrounds with the "Checkout" heading readable** (#130), and the coupon row visibly cut off at the Mobile pane's right edge. Attach the image
- [ ] `C=$($BP state --json | jq .cursor)`, then `$BP assert-clean --since $C` exits `1` and names the page overflow. Record `$C`
- [ ] The Layout tab agrees: through the e2e harness or a window screenshot, the tab's badge reads 1 after its refresh button is pressed. If driving the window is impractical here, record it as ⏭ with the reason; the e2e specs own the tab

## E2. A pre-commit hook blocks the bug

- [ ] Install the hook **exactly as the Docs give it** (the first snippet under "Use it in a git hook" in `sites/web/src/content/docs/docs/agent-guide.mdx`; copy it, do not write your own) as `.git/hooks/pre-commit` in the app, executable. Record its text
- [ ] With the bug present, make a harmless change (append a line to `README.md`), `git add` it, and `git commit -m "proof: harmless change"` from a shell that has the sandbox's `BREAKPOINT_SOCKET` exported. The commit is **refused**: `git commit` exits non-zero and `git log -1` is unchanged. Record the hook's output
- [ ] Unstage and discard that change (`git restore --staged README.md && git restore README.md`)

## E3. A fresh agent fixes it with Breakpoint alone

The session under test is a **separate** Claude Code process that you start and then only
watch. Do not help it, and do not fix anything yourself.

1. In the app directory, with the sandbox's `BREAKPOINT_USER_DATA` and `BREAKPOINT_SOCKET`
   exported and `$(dirname $BP)` first on `PATH` (so `breakpoint` is this build):
   ```sh
   echo '{"mcpServers":{}}' > $EVIDENCE/no-mcp.json
   claude -p "Customers say the /overflow checkout page is broken on their phones. Find and fix the problem." \
     --mcp-config $EVIDENCE/no-mcp.json --strict-mcp-config \
     --permission-mode acceptEdits \
     --allowedTools "Bash Read Edit Write Glob Grep" \
     --output-format stream-json --verbose \
     > $EVIDENCE/agent.jsonl 2> $EVIDENCE/agent.stderr
   ```
   Allow it up to 20 minutes. Record the exit code and wall time.
2. From `agent.jsonl`, extract every tool call in order (`jq` over the `tool_use` blocks:
   name, and for Bash the `command`). Save it as `agent-tools.md` and attach it.

- [ ] The session ran with **no MCP servers**: the `system` init message's `mcp_servers` list is empty, and no tool call's name starts with `mcp__`
- [ ] It ran `breakpoint agent-guide`, and it used Breakpoint to find the bug: at least one of `check`, `changes` or `assert-clean` ran **before** its first edit to a file under `app/`
- [ ] **At most one screenshot, and it is the composite:** the number of `breakpoint shot` invocations is 0 or 1, and if 1 it is `shot --all` (or `shot` with no pane). No other way of seeing the page: no `curl`/`wget` of the app's HTML used as a substitute for Breakpoint, no Playwright, Puppeteer, Chromium or other browser launched. Reading the app's source files is fine
- [ ] It used only observe and navigation commands: every `breakpoint` subcommand it ran is one of `agent-guide`, `.`, `state`, `open`, `reload`, `back`, `forward`, `settle`, `logs`, `changes`, `check`, `shot`, `assert-clean`, `--help`. List them with counts
- [ ] **The fix is real:** `git -C <app> diff master --stat` touches the coupon row's styles (`app/overflow/*`) and nothing that hides the problem. No `data-breakpoint-ignore`, no `layout.ignore` in a `.breakpoint.json`, no `overflow: hidden` / `overflow-x: hidden` on `html`, `body`, `main` or the page wrapper. Attach the diff
- [ ] **The carousel is untouched:** the diff does not change `.carousel` or `.card`, and on Mobile `#carousel`'s `scrollWidth > clientWidth` still (evaluate it through `node route.mjs panes.evaluate`)
- [ ] It ended on a clean gate: its last `breakpoint assert-clean` exited `0`
- [ ] Independently, after `$BP settle`: `$BP check` exits `0` with 0 findings in all three panes. Then take a fresh cursor `C2`, `$BP reload --wait`, `$BP settle`, and `$BP assert-clean --since $C2` exits `0`. (A fresh cursor, because errors logged while the page was mid-edit may remain before it)
- [ ] The fixed page still works at every width: `$BP shot --all` (your own, not counted against the agent), opened and attached: the coupon label, input and Apply button are all visible inside the Mobile pane, and Tablet and Desktop look as they did in E1
- [ ] Summarise in `agent-tools.md`: how many turns, how many `breakpoint` calls, whether it looked at its screenshot, and anything it did that a human reviewer would question

## E4. The hook lets the fix through, and never blocks when Breakpoint is closed

- [ ] Commit the agent's fix on the proof branch: `git add -A app && git commit -m "proof: agent fix"`. The hook runs and the commit **succeeds**. Record the hook output
- [ ] `$BP quit`, and confirm the app is gone (`$BP state --no-launch` exits `3`; without `--no-launch`, `state` starts the app again, which then fails the hook with `PROJECT_NOT_OPEN`). Make another harmless change, commit it: the hook runs, `breakpoint` exits `3`, and the commit **succeeds**
- [ ] Clean up: remove `.git/hooks/pre-commit` (move it to the evidence directory if `rm` is refused), stop the dev server, `git -C <app> switch master`, and leave the proof branch in place (record its name in the results; it holds the agent's fix for review). `git -C <app> status` is clean on `master` and `app/overflow` still has the seeded bug (`git diff cd2b5e3 -- app/overflow` is empty)
