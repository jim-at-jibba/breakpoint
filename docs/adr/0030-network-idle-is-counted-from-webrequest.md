# Network idle is counted from webRequest, not CDP

`settle` needs to know when a pane has no request in flight. CDP's `Network` domain would
say, but ADR-0019 keeps it off until Phase 7 for the volume §12 item 8 warns of: a spike
(#84) measured about seven events per request, so a dev server serving a few hundred
modules is thousands of events per pane per load. Electron's `session.webRequest` counts
the same requests without CDP: `onSendHeaders` adds, `onCompleted` and `onErrorOccurred`
remove, keyed by the request's `webContentsId`, which tells panes on a shared session apart.

## Consequences

Electron allows one listener per event per session, so the counter has a single owner in
the main process, and nothing else may register a `webRequest` listener on a pane session.
When Phase 7 brings separate sessions, the owner registers once per session.

An open websocket is not in flight once it has upgraded, so a dev server's HMR socket does
not stop a pane settling. Requests a service worker makes are not verified to carry the
pane's `webContentsId`; until they are, a page served by a service worker may settle early.
