# A revoked rejection leaves the count, not the log

V8 reports a promise rejection with no handler as `Runtime.exceptionThrown`, `Uncaught (in
promise)`, and counts it against the pane. If the page attaches a handler later, typically a
task later, since V8 decides at the end of a microtask checkpoint, it sends
`Runtime.exceptionRevoked` with the original `exceptionId`. DevTools removes the message.
Breakpoint kept both the entry and the count, so the header said something was wrong when
the page disagreed (#65).

The log cannot drop the entry (ADR-0006), and it should not: the rejection happened, and an
agent reading by cursor is owed that history. No revocation entry is written either, so the
log does not gain a kind that only re-describes an earlier one.

The count is status, not history (ADR-0022), so it gives the error back. `PaneService` keeps
the `exceptionId` of each counted rejection per pane, beside the expansion handles and for the
same reason (ADR-0021): an id means something only to the page that threw it. The ids are let
go of when the page is replaced, so a revocation can only take back a rejection the current
count holds, and only once.

## Consequences

A pane's count can now go down without its page being replaced. That is still the only reset
(ADR-0022). This is one error leaving, said by the page itself, and no view action can cause it.

An uncaught exception is never revocable. Only an entry with `rejection: true` registers its
id.
