# Off-screen elements, and descendants of an offender, are not findings

§12 item 6 names the risk: carousels, intentional overflow and off-canvas menus produce
findings that are not bugs, and an agent chases every one it is given. A geometric overflow
check run naively reports all of them, and reports a single real bug many times over, once for
the overflowing element and once more for each of its children, which overflow with it. Both
make the output too long to read and too noisy to gate on.

The two P0 checks of §7.6 (#110 decision 7) therefore skip four things before they report.

**Off-screen is not a finding** (decision 9). An element with no overlap with the viewport,
or `display: none`, `visibility: hidden`, or zero size, is skipped. An off-canvas menu parked
at `translateX(-100%)` is wholly outside, by design, and is never reported. What is reported
is an element partly visible and partly overflowing, which is what a user sees as broken.

**The outermost offender only** (decision 10). Once an element is reported, nothing inside it
is reported separately. One bug is one finding, and the finding names the element whose fix
also fixes its children.

**Deliberate scroll areas never count** (decision 8). Against the viewport only horizontal
overflow counts, because vertical overflow of a page is how pages work. Against an ancestor,
both axes count, but only when the ancestor clips (`overflow: hidden` or `clip`). `scroll` and
`auto` are an author asking for overflow, so a horizontal carousel in an `overflow: auto` strip
is never reported.

**Ignore rules are the author's last word** (decision 11). `data-breakpoint-ignore` on an
element skips it and everything inside it, and `layout.ignore` in `.breakpoint.json` does the
same for a list of selectors, per project.

## Consequences

§12 item 6's fallback is taken in part: the ignore list and the attribute ship, and severity
levels do not. With two checks and these rules, a finding is either a bug or is ignored, and a
level between them would only give a hook something to argue about.

An element entirely outside the viewport because of a real bug, pushed off the right edge by a
miscalculated width, is not reported for itself. A partly visible ancestor can still be
reported if its own box overflows, and the page check can detect excess document width.
If neither condition holds, the checks miss the bug.

Reporting only the outermost offender means fixing it can reveal an inner one that overflows
for its own reasons. That shows up as a new `layout.found` on the next run ([ADR-0032]), which
is the order in which a developer would want to fix them anyway.

A horizontal page overflow names up to three of the widest offenders, chosen after these rules
apply, so none of the three is off-screen, inside another, or ignored.

[ADR-0032]: 0032-checks-run-on-demand-and-resolved-is-worked-out-between-runs.md
