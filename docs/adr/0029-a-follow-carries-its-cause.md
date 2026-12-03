# A follow carries its cause

Following (#92) moves every other pane when one pane's page takes itself somewhere. Allowed
origins (ADR-0013) hold automation to the project's origins and never hold the developer.
A follow is neither a navigation the developer typed nor one an agent asked for, so it needs
a rule of its own for whether it is held.

A follow carries the cause of the move it copies. A page moving itself, or the developer
clicking in it, is the developer's, so its followers are never refused. In Phase 3 nothing an
agent does makes a pane lead, so no follow is ever held. Phase 6, which lets an agent act in
a page, inherits the rule: the followers of an agent-caused lead are held to the allowed
origins like any other automation.

How a lead is told from the app's own moves: a move is the page's when a frame started it
(`did-start-navigation`'s `initiator`). Navigation, back, forward, reload and a follow are
started by no frame, so none of them leads and following cannot loop. The lead is taken
when the leader commits, at the URL it landed on, so a redirect is followed once, to where
it ended. Followers load that URL (`loadURL`); a pane already there, or already on its way,
does not follow.

A client-side redirect leads twice in quick succession: the full load, then the router's
`replaceState`. A follower still loading the first runs the same router and lands on the
second by itself, so a follow is checked against where the pane is when it is carried out,
not only where it was heading when the lead arrived (#105). A follow decided while a load of
ours is still on its way waits for that load to finish, and is dropped if the pane got there
by itself; one already sent is stopped if the pane gets there by itself before it commits.

An in-page route change (`pushState`, `replaceState`, a hash change) is started by no frame,
as Chromium reports it, so for those the rule runs the other way (#93): a same-document commit
is the page's unless the app sent the pane there, as a follow or a step, or the URL did not
change. A page's own history step is told by its effect on the pane's history: the active
entry moved and no entry was added or dropped. A new window asked for with a user gesture
opens in the same pane, loaded by the app but counted as the page's move, so it leads.
Whether there was a gesture comes from CDP's `Page.windowOpen`, because Electron's window
open handler does not say.

## Consequences

A lead is its own kind of Change: `project.led` names the leader and the URL, and
`pane.notFollowed` is written for each pane that stayed (held on a certificate, or failed).
With the log not preserved, a lead moves the Console's display floor as navigation does
(ADR-0022). A follow never changes the project's stored URL; only navigation does.

A dev server's full reload makes every pane lead at once, each to the URL every other pane
is already on. Nobody follows, and each lead is still recorded.

The alternative, in which a follow is always the developer's, was rejected. It would let an agent's click in one pane carry every other pane past the allow-list.

Followers load the leader's URL rather than replaying the route change inside the page. Replaying `pushState` and dispatching `popstate` is quicker and keeps the app's state. It only works with routers that accept history state they did not write, and the Next.js App Router does not. When the page takes a back or forward step itself (#93), it is followed as the same step where that step lands on the leader's URL, and as a load where it does not, so the panes' forward histories stay alike.
