# Breakpoint

A desktop dev browser that renders one URL at several viewport sizes at once, keeps them in
sync, and exposes everything it can see to a coding agent through a CLI. This glossary is the
project's vocabulary; use these words in code, issues, commits and docs.

## Language

### Panes and emulation

**Pane**:
One viewport rendering the project's URL at a declared size. The unit a developer thinks in,
and the unit almost everything else is keyed by.
_Avoid_: viewport, frame, window, device

**Preset**:
A named set of viewport properties — size, DPR, user agent, mobile flag, touch — used to
create a pane. A template consulted at creation time, not a thing a pane belongs to.
Global and user-editable JSON, shared by every project.
_Avoid_: device, profile, template

**Attachment**:
The debugging connection between the app and one pane, over which all observation and
emulation travel. A pane with a broken attachment still renders.
_Avoid_: session, CDP session, debugger session, connection

**Emulation**:
The overrides that make a pane behave as its preset describes — viewport, DPR, user agent,
touch, colour scheme — rather than as the window it is drawn in.
_Avoid_: device mode, simulation, spoofing

**Pane colour scheme**:
Whether one pane renders the page as light or dark. A property of that pane, independent of
every other pane and of the app's own appearance.
_Avoid_: theme, dark mode

**App theme**:
Whether Breakpoint's own chrome is light or dark. Never affects page content, and shares no
mechanism with pane colour scheme.
_Avoid_: theme (unqualified), appearance

**Degraded**:
A pane that is rendering but whose attachment is missing or incomplete, so some observation
or emulation is unavailable. Distinct from a pane that failed to load.
_Avoid_: broken, errored, disconnected

### Canvas

**Canvas**:
The scrolling surface the panes are arranged on.
_Avoid_: stage, workspace, grid

**Zoom**:
How large the panes are drawn on the canvas. Changes rendered size only — a pane's viewport
stays at its declared size, which is the whole point.
_Avoid_: scale, page zoom

**Layout**:
How panes are arranged on the canvas: Horizontal or Focus. Fit is a zoom value, not a layout.
_Avoid_: mode, view, arrangement

**Panel**:
The docked region beside or below the canvas that holds the Console and, later, the other
tabs. Where it sits and how large it is are the app's, not a project's — they are how a
developer likes to work rather than a property of a repo.
_Avoid_: drawer, dock, tray, bottom bar

**Console**:
The panel tab that shows a developer the event log's console entries. A view onto the log and
never a synonym for it: clearing the console changes what one window draws and nothing else.
_Avoid_: log, output, terminal

### Projects and storage

**Project**:
Everything Breakpoint remembers about working on something — URL, panes, layout, allowed
origins, dev command. Identified by its absolute repo path when it has one. A project opened
by typing a URL has no repo path, and so no identity: it is never stored and lasts as long as
the window ([ADR-0015](docs/adr/0015-repo-less-projects-are-ephemeral.md)). A URL is never a
project's identity, because a port is a lease rather than a name.
_Avoid_: workspace, site, app, canvas (for the repo-less case — it is a project too)

**Project switcher**:
Every project Breakpoint has stored, and the way to move between them without restarting.
Read from the project directory rather than from an index, so it cannot fall out of step
with what is on disk; a project whose file will not load is listed as **unopenable** and
says why when it is chosen, rather than being dropped. Whether it is showing is the app's
state and not the window's, because its shortcut is a menu accelerator that fires in the
main process ([ADR-0016](docs/adr/0016-app-wide-shortcuts-are-menu-accelerators.md)).
_Avoid_: project list, recent projects, palette (the command palette is a different thing)

**Session**:
An isolated store of cookies, cache and local storage that panes can share or be assigned
individually, so one pane can be an admin and another a customer.
_Avoid_: partition, profile, login, context

**Navigation**:
Pointing every pane of a project at one URL, from the one address bar or from a terminal.
Always every pane: a page that moves itself is that pane following a link, not navigation.
_Avoid_: go, load, visit, redirect

**Following**:
A pane whose page takes itself somewhere — a link, a redirect, a script setting `location`,
an in-page route change, a new window it opened in place — **leads**, and every other pane
**follows** by loading the URL it landed on. A page stepping through its own history is
followed by the same step where that lands on the leader's URL. Always on. Moves
the app makes itself (navigation, back, forward, reload, a follow) never lead, and a pane
already at the leader's URL does not follow — checked again when the follow is carried out,
so a pane that got there by itself meanwhile, as a client-side redirect takes it, is not
loaded twice. A held or failed pane stays where it is. A
follow carries the cause of the move it copies, and never moves the project's stored URL
([ADR-0029](docs/adr/0029-a-follow-carries-its-cause.md)).
_Avoid_: sync (that is scroll's too), mirror, propagate

**Allowed origins**:
The origins a project's panes may be sent to programmatically. Constrains automation; never
constrains the developer.
_Avoid_: allowlist, whitelist, scope

**Certificate trust**:
The decisions about certificates Chromium will not verify. Each is one host and one
certificate fingerprint ([ADR-0012](docs/adr/0012-certificate-trust-is-keyed-on-fingerprint.md)),
never a host on its own. The app's and not a project's: a certificate belongs to a host and
this machine, so two projects on one staging server are one decision.
_Avoid_: certificate exception, SSL override, allowed certificate

**Held**:
A pane whose load is waiting on a certificate decision. Not a failure and not a
degradation — nothing has gone wrong yet and the pane's attachment is untouched; the
answer simply has not been given. The certificates themselves are **waiting**, and that is
what the snapshot's list of them is called; the panes behind them are held.
_Avoid_: blocked, pending, stalled

### Observation

**Event log**:
The single append-only record of everything Breakpoint has observed — console output,
exceptions, network activity, navigation, pane lifecycle, and the app's own failures.
_Avoid_: history, buffer, stream, console

**Entry**:
One record in the event log, tagged with the pane it came from, or with nothing if the app
itself produced it.
_Avoid_: event, message, line, row

**Ready**:
A pane that has finished loading where it was sent and is drawn at the size it claims. What
`--wait` resolves on, and all it resolves on: a degraded pane still renders the page, so it
is ready. Weaker than settled, which adds network idle and log quiet on top of it.
_Avoid_: settled (that is stronger), loaded (that is half of it), idle

**Settled**:
A pane that is ready, has no request in flight, and has gone 500 ms with no entry from it and
no request of its starting or finishing. The project is settled when every pane is, at the
same moment. The app's own entries never disturb it, and an upgraded websocket is not in
flight. A service worker's requests count against every pane on the worker's origin in its
session. What `breakpoint settle` blocks on (ADR-0030).
_Avoid_: idle, quiet (that is one of its three parts), ready (that is weaker), stable

**Finding**:
One layout bug in one pane, reported by a check as data: its kind, the element's locator,
its box and how many pixels it overflows by. Its identity is kind + pane + locator, hashed
into an ID that survives runs, so the same bug keeps its name until it is fixed. Never a
judgement of severity, and never made of a pane that could not be checked.
_Avoid_: issue, violation, error, warning

**Cursor**:
A monotonic position in the event log. A reader asks for everything after its cursor and is
told if anything was evicted before it arrived.
_Avoid_: offset, sequence, checkpoint, watermark

**Resolution**:
Turning a stack frame's URL, line and column into a path inside the project's repo. Happens
before an entry is appended, so a location is as true later as it was on arrival; where it
fails, the entry says so and keeps the location it came with.
_Avoid_: source-mapping, symbolication, mapping

**Virtual module**:
A module a bundler names after a file it is not: `Page.astro?astro&type=script&index=0&lang.ts`
is the script extracted from the page, and its lines are the script's. Any query but a dev
server's cache-busting makes one, and resolution never takes one for the file it is named after.
_Avoid_: sub-module, fragment, part

**Change**:
An entry reporting that something went wrong or that the page moved — the subset an agent asks
for after an edit. Never the developer's own actions: a resize is not a change.
_Avoid_: event, diff, delta, update

**Handle**:
A live reference to an object inside a pane, valid only while the execution context that made
it lives. Never stored in the log, because an entry holds only what stays true.
_Avoid_: remote object, object id, reference

**Collapsing**:
Showing identical entries from several panes as one row carrying their pane badges. A property
of one response or one view and never of the log, so two surfaces may honestly disagree about
how many rows there are while agreeing about what happened.
_Avoid_: dedupe, grouping, merging

**Display floor**:
The position below which one window shows nothing. What Clear sets. It belongs to that window,
no read consults it, and the log is untouched by it.
_Avoid_: clear, truncate, filter

### Capture and checks

**Finding**:
One layout problem one check saw in one pane at its last run: an element overflowing the
viewport horizontally or overflowing an ancestor that clips. Known by its kind, its pane and
its element's locator, and its stable ID is a hash of the three, so the same bug in the same
pane keeps its ID across runs ([ADR-0033](docs/adr/0033-a-finding-is-known-by-kind-pane-and-locator.md)).
Its box and overflow are what it says, not what it is. Exists only because a check ran; found
and resolved are worked out between runs ([ADR-0032](docs/adr/0032-checks-run-on-demand-and-resolved-is-worked-out-between-runs.md)).
An element off-screen, inside another offender, in a scroll area or ignored is never one
([ADR-0034](docs/adr/0034-off-screen-and-descendants-are-not-findings.md)), though one wholly
past the edge that widens the page is named among a page overflow's offenders. The same element
overflowing at three widths is three findings, shown together as one bug.
_Avoid_: issue, error, violation, warning, problem

**Composite**:
One image of every pane side by side, top-aligned, each labelled with its name, size and DPR
in its pane colour, and downscaled to 1,280 px on the long side by default. The agent's
cheapest picture of all widths at once, and confirmation rather than diagnosis: findings come
first. Every pane in it is in CSS pixels ([ADR-0031](docs/adr/0031-a-pane-is-captured-from-its-own-surface.md)).
Taking one is not a change.
_Avoid_: montage, contact sheet, grid, collage, screenshot (unqualified — that may be one pane)

**Packet**:
A bug report built from something on screen — a console entry, a finding or a pane header — for
pasting into an agent: what happened; where, as the URL and the panes affected and not, with
size, DPR and scheme; a pane screenshot's path; and for a finding, each pane's box. Copied as
Markdown. Delivery to a terminal or a queue is a later way of sending the same thing.
_Avoid_: context, report, bundle, prompt, snippet

### State

**Snapshot**:
Everything a surface renders from, at one moment: the open project and the revision it is
current to. Returned by one route to every surface; the window fetches it and then keeps it
current with patches. `project.state` is the route that returns one.
_Avoid_: store, model, projection

**Patch**:
One typed change to the snapshot, from a fixed set of kinds. Numbered by revision and pushed
to the window in batches, one batch per frame. Never a path-and-value edit.
_Avoid_: event, delta, update, diff

**Revision**:
The count of patches the app has announced. A snapshot carries the revision it reflects, and
a window that sees a gap in the sequence fetches a fresh snapshot rather than guessing.
_Avoid_: version (that is the stored file's), sequence number, generation

### Surfaces

**Surface**:
A way of driving Breakpoint: the UI, the CLI, and later MCP. Each surface can do everything
the others can.
_Avoid_: client, interface, frontend

**Adapter**:
The code that translates one surface's calls into routes. Holds no behaviour of its own.
_Avoid_: handler, controller, transport

**Route**:
One named operation in the single table every surface calls through. If a surface can cause
it, it is a route.
_Avoid_: command, endpoint, IPC channel, tool

### Distribution

**Release**:
One published, versioned set of artifacts, and the only way Breakpoint reaches anyone who is
not building it from source. Named by its version alone. A release carries the state of the
product honestly, including what is not built yet, because the version number is the only
promise it makes.
_Avoid_: build (that is the act), drop, version (that is the number, not the thing), ship

**Artifact**:
One installable file in a release, for one platform. The thing a person downloads, never the
thing they run — an artifact becomes an installed app, and the two are not the same and do
not share a name.
_Avoid_: binary, package, installer (that is one kind of artifact), download, asset

**Supported**:
A platform whose artifact has been run by a person. Distinct from one that merely builds:
Breakpoint publishes artifacts it has never run, and says so. A platform with known defects
is **degraded**, which is the same word a pane earns for the same reason — something works,
and less of it works than you would assume.
_Avoid_: stable, tested (that is the suite, not the platform), official

**Launcher**:
Whatever puts `breakpoint` on a PATH, so the CLI can be reached without knowing where the
app lives. The development launcher resolves the repo it sits in; the packaged launcher
resolves the installed app. One term, two resolutions — never two names.
_Avoid_: shim, wrapper, alias, CLI (the CLI is the surface; the launcher is only how it is
reached)

### The site

**Site**:
Breakpoint's public web presence: the landing page and the Docs, built and deployed as one
thing. Never a synonym for Project — a Project is a repo someone is working on, the Site is
the page that advertises Breakpoint.
_Avoid_: website, marketing site, docs site

**Docs**:
The public user documentation published under `/docs` on the Site.
_Avoid_: handbook, guide, user docs, public docs

**Internal docs**:
Everything under the repository's `docs/` directory — the PRD, ADRs, handoffs, agent
instructions and design prototypes. None of it is published.
_Avoid_: docs (unqualified — that always means the public ones)

**Design prototype**:
A `.dc.html` file under `docs/design/`, and the source of truth for the layout, tokens and
design decisions it covers.
_Avoid_: mockup, design file, comp

**Demo**:
The mock of the Breakpoint app window shown on the Site. A depiction of the product, never
the product itself.
_Avoid_: preview, playground, sandbox
