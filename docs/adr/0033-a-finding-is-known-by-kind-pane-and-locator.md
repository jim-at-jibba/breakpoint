# A Finding is known by its kind, its pane and its locator

[ADR-0032] logs a finding as found or resolved by comparing two runs, and §7.6 promises each
finding a stable ID. Both need an answer to "is this the same finding as last time?", and the
answer has to survive the things that change between runs without the bug changing: the
element moving a few pixels, the overflow growing from 12 px to 14 px, the run's order, the
cursor.

**A finding's identity is its kind, its pane and its element's locator** (#110 decision 12).
Its ID is a hash of those three, so the same bug in the same pane keeps its ID across runs and
across restarts. The box, the overflow in px and the description are what the finding *says*,
not what it *is*: they are reported and may change from run to run without making it a new
finding.

The locator is the first selector that matches only that element in the pane's document:
its `#id`, then its `[data-testid=…]`, then the shortest unique CSS path. An id or test id is the author
naming the element, and survives markup changes around it; a structural path is the fallback,
and the shortest one moves the least when unrelated markup does.

## Consequences

The pane is part of the identity, so one overflowing element seen at three widths is three
findings with three IDs. That is what lets one pane's finding resolve while the others remain.
Output still reads as one bug: human and `--json` output group by kind and locator, list the
panes affected with each one's overflow, and carry each pane's ID (decision 15).

A pane is identified as everywhere else, by its pane id, so removing a pane and adding one with
the same preset makes new findings.

Anything that changes the locator changes the identity. Adding an `id` to an offending element,
or markup that shifts a structural path, resolves the old finding and finds a new one in the
same run. That is honest, if noisy, and the remedy is the one the locator order already
rewards: name the element.

A locator is built from the page's own ids, test ids and classes, so it is page-controlled text
and is labelled as untrusted data wherever it is returned (§7.8). The hash makes the ID safe
to use as a key; it does not make the locator safe to read as an instruction.

[ADR-0032]: 0032-checks-run-on-demand-and-resolved-is-worked-out-between-runs.md
