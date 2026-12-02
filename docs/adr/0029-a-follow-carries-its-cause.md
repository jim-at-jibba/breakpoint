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

## Consequences

A lead is its own kind of Change: `project.led` names the leader and the URL, and
`pane.notFollowed` is written for each pane that stayed (held on a certificate, or failed).
With the log not preserved, a lead moves the Console's display floor as navigation does
(ADR-0022). A follow never changes the project's stored URL; only navigation does.

A dev server's full reload makes every pane lead at once, each to the URL every other pane
is already on. Nobody follows, and each lead is still recorded.
