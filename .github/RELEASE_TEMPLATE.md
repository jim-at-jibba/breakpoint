<!--
  These are the notes `release.yml` publishes, verbatim. Edit this file and commit it
  BEFORE tagging — the notes ship with the release because they are part of the commit
  the tag points at.

  The three sections below are not optional while Breakpoint is pre-v1: which phase this
  is, what is degraded per platform, and what macOS users have to type. Everything else
  is yours.
-->

## What this is

Breakpoint is **Phase 3 of 7**. Panes, emulation, presets, layouts, projects,
certificates, the console, and navigation and scroll sync work. Screenshots, layout checks
and agent control do not exist yet.

This is a pre-release. It is useful, and it is not finished.

## What changed

<!-- Written by hand. Auto-generated commit lists are noise at this stage. -->

**The console (Phase 2).** Every pane's console messages, uncaught exceptions and browser
messages land in one event log.
- Stack frames resolve to paths in your repo, through source maps when the page serves
  them. Click a location to open the file at that line in your editor.
- A Console panel docks to the bottom or the right. It has rows pinned to the bottom,
  collapsing of repeated messages, filters by pane, level and text, Clear, and a Preserve
  log option. Open a row to see the full message and expand logged objects.
- A REPL evaluates in every pane at once, and a button opens real Chromium DevTools on any
  pane.
- Each pane's header counts its errors, and flashes when a new one arrives.
- `breakpoint logs` reads the log by pane, level and time. `breakpoint changes` says what
  went wrong and where the pages went.

**Sync (Phase 3).** Panes move together.
- Back, forward, reload and hard reload move every pane, from the toolbar or with
  `breakpoint back`, `forward` and `reload [--hard]`, each with `--wait`.
- A pane that takes itself somewhere leads, and the other panes follow. That covers a
  link, a redirect, a client-side route change, the page's own history steps, and a
  `target=_blank` link or `window.open`, which open in place.
- Scrolling one pane scrolls the others to the same share of their height. It is on by
  default, with an app-wide toggle.
- `breakpoint settle` blocks until every pane is ready, has nothing in flight, and has been
  quiet for 500 ms. It times out with the reason for each pane.

Checked against a real Next.js App Router app and a Vite SPA (#94).

## Installing on macOS

Breakpoint is not code-signed yet. After moving `Breakpoint.app` to `/Applications`:

```sh
xattr -dr com.apple.quarantine /Applications/Breakpoint.app
```

No `sudo`, once per install. The GUI alternative is **System Settings → Privacy & Security
→ Open Anyway**, which only appears for about an hour after the app is blocked. Right-click
→ Open no longer works — Apple removed that bypass in macOS 15.

One universal build covers Apple silicon and Intel, which is why it is ~217MB.

## Platforms

| Platform | Status |
| --- | --- |
| macOS 13+ | Supported |
| Windows | Builds and runs; untested in anger |
| Linux (AppImage, deb) | Builds and runs; untested in anger |

Known defects on Windows and Linux:

- The window shows a native title bar **and** Breakpoint's own toolbar, with an empty gap
  where the macOS traffic lights would be.
- There is no `breakpoint` launcher on Windows. On Linux, adapt the one in the README.

## Getting the CLI

The CLI ships inside the app; the README has the five-line launcher that puts `breakpoint`
on your `PATH`.

**[README](https://github.com/jim-at-jibba/breakpoint#readme)** ·
**[Docs](https://breakpoint-app.netlify.app/docs/)** ·
**[Report a bug](https://github.com/jim-at-jibba/breakpoint/issues)**
