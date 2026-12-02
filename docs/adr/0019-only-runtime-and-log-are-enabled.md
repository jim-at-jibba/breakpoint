# Only Runtime and Log are enabled

§8.6 item 1 says the attachment enables `Runtime`, `Log`, `Network` and `Page`. Two of those
are unnecessary and one is the risk §12 item 8 already names — CDP event volume with six or
more panes, whose own mitigation is "enable `Network` lazily".

C3 asks for browser-generated entries: network failures, CORS, mixed content, CSP,
deprecations. Every one of them arrives as `Log.entryAdded` carrying a `source`. None needs
the `Network` domain, which exists to describe requests rather than to report their failure.
`Page` would be a second source of a truth the pane host already holds: `did-navigate` is
already the navigation signal and already drives the emulation reapply.

So the attachment enables `Runtime` and `Log`, and nothing else. `Network` arrives with
Phase 7's network panel, the first consumer that needs request objects. `Page` is enabled if
and when something needs a frame event Electron does not expose, and not before.

## Consequences

This amends §8.6. A network failure in Phase 2 carries no request id anything can correlate,
because nothing is listening for requests — the entry says what failed, not which request it
was. That is the whole of C3 and none of R1 and R2, which is the split the phases assume.

`Runtime.enable` replaying buffered messages is what satisfies C1's "including before app
scripts run", and it is the only thing that does. The replay is therefore load-bearing on the
attach path, including the retry after `did-stop-loading`.

The message listener is registered before the emulation calls, not after. Issue #4 recorded
one rejected `Emulation` call costing a pane the rest of its attach; the same ordering hazard
would cost it the console, which is worse — a degraded pane that renders is visible, and a
pane that silently reports nothing is not.

## Amendment: `Page` is enabled for scroll sync (#84, #96)

Scroll sync is the "something" the last paragraph above waited for. Its reporter is a
script installed with `Page.addScriptToEvaluateOnNewDocument` in an isolated world, which
reports through a binding added with `Runtime.addBinding`. The spike on #84 found that
without `Page.enable` every one of those commands succeeds and the script never runs, in
the main world and in an isolated one alike. So the attachment now enables `Runtime`,
`Log` and `Page` on every pane, whether scroll sync is on or off, because a toggle that had
to reattach to take effect would be a toggle that sometimes did not.

Because that failure is silent, the attachment does not trust the command results. It
waits for the script's own install report, and a pane whose page loads without one is
degraded with cause `scroll` rather than silently left out of sync.

`Network` stays off until Phase 7. `Page`'s own frame and lifecycle events are not
listened to: navigation is still Electron's `did-navigate`, as above. Their volume with
six panes is §12 item 8's risk, measured by `e2e/scroll-sync.spec.ts`: six panes through
three loads of a static page heard 120 `Page` events, about 7 per pane per load
(`frameStartedNavigating`, `frameStartedLoading`, `frameNavigated`, `domContentEventFired`,
`loadEventFired` and `frameStoppedLoading` once each, and `frameResized` twice per pane
overall). That is per document, not per request, so unlike `Network` it does not grow with
a dev server's module count.
