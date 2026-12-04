# Checks run on demand, and "resolved" is worked out between runs

§7.6 has layout checks report findings with stable IDs "so `get_changes` can report it as
resolved", and §7.1 puts layout findings on the cursor. Neither says when a check runs. The
obvious answer, on every load and every HMR update, has two costs. A detector walks every box
in the page, in every pane, and an HMR save can arrive several times a second. And a page
mid-update is half laid out, so a check run on its own schedule reports overflow that exists
for one frame and then appears to resolve, which is noise in exactly the log an agent reads
after an edit.

**Checks run only when asked** (#110 decision 13): from `check`, from `assert-clean`, and from
the Layout tab's refresh. Nothing runs on load or HMR. `check` does not settle first either
(decision 14); the agent loop already runs `settle` before it, and a check that settled on its
own would make `check` block for as long as a busy page stays busy.

**Each run is compared with the previous run, and the difference is what is logged.** A
finding present now and absent last time is written as `layout.found`; one present last time
and absent now is written as `layout.resolved`. A finding present in both writes nothing. So
`changes --since C` reports both directions without any reader having to diff two answers, and
an unchanged page run ten times adds nothing to the log.

## Consequences

"Resolved" means "absent from the latest run", not "fixed at some moment". A finding fixed and
broken again between two runs is never logged; that is the price of not running continuously,
and it is the right one, because between runs nobody asked.

The previous run is per pane, so `check --pane M` compares only that pane's findings and
leaves every other pane's previous run alone. A pane that is crashed or still loading is
`skipped` with a reason (decision 14): it has no run, so its previous findings are neither
confirmed nor resolved by it.

The previous run lives in memory beside the log, not in it ([ADR-0021]): it is a working set
for computing the next difference. The entries are what stays true, that a finding appeared or
went at a given cursor. After a restart the first run has nothing to compare with, and every
finding it sees is `layout.found` again.

`assert-clean --since C` runs a fresh check rather than reading findings out of the log since
`C` (decision 17). "Since" narrows the log, errors and failed requests, and never the findings:
an overflow found before `C` and still there is still a finding, and a gate that passed on it
would be wrong.

[ADR-0021]: 0021-the-log-stores-only-what-stays-true.md
