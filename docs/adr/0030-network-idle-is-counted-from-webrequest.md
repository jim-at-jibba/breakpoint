# Network idle is counted from webRequest

`settle` needs to know whether a pane has requests in flight. ADR-0019 keeps CDP `Network` off
until Phase 7's network panel, and enabling it on every pane just to count would bring back
the event volume §12 item 8 warns about.

Electron's `session.webRequest` hears every request a page makes, without touching the
attachment, and tags each with the `webContentsId` that made it. Requests in flight are
counted there: a request is in flight from `onBeforeRequest` until `onCompleted` or
`onErrorOccurred`, keyed by `webContentsId`, and the pane host maps a pane to its current
guest's id. Each start and finish is also activity, which resets the pane's quiet window.

Electron allows one listener per event per session, and a second registration silently
replaces the first. So there is a single owner, `RequestTracker` in the main process, and
nothing else in `src/main` touches `webRequest`; `request-tracker.test.ts` enforces it.

An upgraded websocket is not in flight. Its handshake counts as activity, but it is never
added to the count, so a dev server's HMR socket held open for the life of the page never
stops it settling.

`settle` itself is a route that blocks, `project.settle`, rather than a poll in the CLI as
`--wait` is: settling is judged at one moment across every pane, from state only the main
process holds, and a later MCP tool wants the same blocking answer. Its timeout is finite
and capped, and the CLI waits on the connection for as long as the route may block.

## Consequences

A request with no `webContentsId` is no pane's and is not counted. Requests a service worker
makes on a page's behalf arrive that way, so a page behind a service worker can settle while
its worker is still fetching. This was verified against the built app on #95: with a real
registered worker controlling the pane and holding a 6 s fetch of its own, `settle` returned
in about 41 ms while the server had not yet answered the worker. #97 tracks attributing those
requests to the panes a worker controls.

`TIMEOUT` becomes a code the app can raise, not only the CLI: `project.settle` gives up with
it, and its details name each unsettled pane and why.
