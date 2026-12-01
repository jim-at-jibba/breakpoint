# A follow carries its cause

N3 makes every pane go where one pane took itself. ADR-0013 binds the allowed origins to
automation and never to the developer, so the question is whose move a follow is. A follow
carries the cause of the move it copies: the page's own move, or the developer's click, is
the developer's, and its followers are never refused — the leading pane is already there,
and refusing the rest would only split the panes. A move an agent causes inside a pane
(Phase 6's act tools) is the agent's, and its followers are held to the allowed origins
like any other automation.

## Consequences

In Phase 3 nothing an agent does makes a pane lead, so every follow is the developer's and
nothing is refused. Phase 6 inherits the rule rather than deciding it under pressure.

The alternative — a follow is always the developer's — was rejected because it would let
an agent's click in one pane carry every other pane past the allow-list.

Followers load the leader's URL rather than replaying the route change inside the page.
Replaying `pushState` and dispatching `popstate` is quicker and keeps the app's state, but
only works with routers that accept history state they did not write, which the Next.js App
Router does not. A pane already at the leader's URL does not follow, which is what keeps a
dev server's full reload — every pane reloads itself over its own socket — from reloading
each pane once per pane. A back or forward step the page takes itself is followed as the
same step where that step lands on the leader's URL, and as a load where it does not, so
the panes' forward histories stay alike.
