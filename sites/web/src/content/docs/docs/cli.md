---
title: CLI reference
description: The Breakpoint commands, flags, exit codes and routes that exist today.
---

The CLI is not a wrapper around the app — it is the same service layer the window calls,
reached through a local socket. Anything the UI can do, a command can do, and both see
the same state.

:::note[Only what exists]
Every command, flag, exit code, error code and route on this page is one the binary
accepts today. Commands from later phases — `nav` and the rest — are
deliberately absent until they ship, and this page grows in the same change that ships
them.
:::

## Commands

### `breakpoint .` and `breakpoint <path>`

Opens the project for that repo, creating it the first time and reusing it every time
after. If the app is not running it is started first; if it is, the running window
switches to the project.

```sh
breakpoint .                 # the repo you are in
breakpoint ../store          # a sibling repo
breakpoint . --json          # print the project as JSON
breakpoint . --wait --json   # and not until the panes are showing it
breakpoint . --background    # without taking focus from what you were typing
```

A path is `.`, `..`, or anything containing a slash. A bare word is always read as a
command, so a typo is a usage error rather than a project called `stat`. Relative paths
resolve against the terminal's working directory, and every route to the same directory
— a symlink, a trailing slash, a `..` in the middle — is the same project.

A new project is named after its directory, starts on `http://localhost:3000`, allows
that origin, and has three panes: Mobile 390×844 @3x, Tablet 820×1180 @2x and Desktop
1440×900 @1x. The window shows them side by side on a canvas that scrolls sideways, each
loading the start URL at its declared size.

Opening a project brings the window forward, because you ran the command to look at
something. `--background` is how an agent opens one without interrupting your typing;
see [Taking focus](#taking-focus).

The path has to be a directory that exists, or the command fails with `INVALID_PARAMS`.
A project whose stored file this build will not read — one written by a newer
Breakpoint, or one that is corrupt — fails with `PROJECT_UNREADABLE`, and the file is
left exactly as it was.

### `breakpoint state`

Prints the open project: name, repo path, the URL its panes are on, the panes, and the
event log cursor the snapshot was taken at. With `--json` this is the snapshot the window itself renders from.

```sh
breakpoint state
breakpoint state --json | jq .project.panes
breakpoint state --json | jq .cursor        # hand this to `logs --since`
breakpoint state --wait --json              # once every pane is showing the page
```

If nothing is open, `project` is `null` and the text output says so. The JSON payload
carries `cursor` either way.

A pane that has not finished loading says `loading`, and one whose page could not be
loaded says `load failed`. A pane that has arrived says neither, so the ones that have
not are what stands out:

```
Panes:
  Mobile    390×844 @3x
  Tablet    820×1180 @2x  loading
  Desktop   1440×900 @1x  load failed  errors: 1
```

A pane that is rendering but not fully trustworthy is **degraded**, and says why. The
text output puts the reason on the pane's line:

```
Panes:
  Mobile    390×844 @3x
  Tablet    820×1180 @2x  degraded: attachment: Debugger is already attached to the target
```

The causes are these. `attachment`: the app could not make its debugging
connection to the pane, so the pane renders but cannot be observed; the app tries once
more after the page loads, then stops. `geometry`: the pane's element is not drawn at
its declared size times the canvas zoom, measured in the window rather than asked of the
page. A pane with the wrong geometry is never resized to hide it. `scroll`: the script
did not report installing on the page, or could not apply a synchronized scroll.
The pane neither leads nor follows until its script reports installing again.

### `breakpoint open <url>`

Points every pane of the open project at one URL, so an agent can put the window into
the state that reproduces a bug.

```sh
breakpoint open 3000                          # http://localhost:3000/
breakpoint open :5173                         # the same, with the colon you would type
breakpoint open localhost:3000/checkout
breakpoint open https://staging.example.com/cart --json
```

What you type is expanded by one rule, the same rule the address bar in the window uses:

- A bare port — `3000`, or `:3000` — is the dev server on this machine, so it becomes
  `http://localhost:3000/`.
- Anything carrying a scheme keeps it, and has to be `http` or `https`. `file:`, `data:`
  and `javascript:` are `INVALID_PARAMS`, not pages a pane renders.
- Anything else is a host: `http://` when that host is this machine (`localhost`, a
  `.localhost` name, anything in `127.0.0.0/8`, or `::1`) and `https://` when it is not.
  A LAN address on a plain port is the one case to type the scheme for. This is the same
  rule [Certificates](#certificates) uses for what loopback answers for itself, written
  once so the two cannot disagree about what `127.0.0.2` is.

The payload names where the panes were sent and which ones were sent there:

```json
{ "url": "http://localhost:3000/", "panes": ["9f1c…", "ad34…", "b207…"] }
```

The command returns as soon as the panes have been pointed; it does not wait for them to
finish loading unless you pass [`--wait`](#waiting-for-the-panes). Navigating to the URL
the project already holds still moves the panes, because a pane may have followed a link
inside itself since.

Where the project points is kept with the project, so it reopens where you left it.

#### Following

A pane whose page takes itself somewhere — a link, a redirect, a script setting
`location` — leads, and every other pane follows it by loading the URL it landed on, after
any redirect. It is always on. Moves the app makes itself — `open`, `back`, `forward` and
`reload`, and the same controls in the window — are not leads, and neither is a pane
arriving where it followed to, so following never loops. A pane already at the leader's
URL does not follow, which is why a dev server's full reload, with every page reloading
itself, reloads each pane once.

An in-page route change leads too: `pushState`, `replaceState` or a hash change in one
pane, and every other pane loads the URL it changed to. The followers load it rather than
replaying the route change inside their pages, because the Next.js App Router ignores
history state it did not write. A route change that leaves the URL as it was, such as a
router writing its own state over the entry it is on, leads nowhere.

When a page steps through its own history, with `history.back()`, `history.forward()` or
`history.go(n)`, each other pane takes the same step where that step lands on the leader's
URL, and loads the URL where it does not. That way the panes keep alike forward histories,
and a `forward` afterwards moves them all to the same place.

A page never opens a new window. A `target=_blank` link or a `window.open` with a user
gesture, such as a click, opens in the same pane instead, and that pane leads. Without a
gesture nothing opens and no pane moves, and the pane says so in `pane.windowDenied`.

A lead is logged once, as `project.led` naming the leader and the URL, and each pane's
arrival follows as `pane.loaded`. A pane waiting on a certificate decision, or whose page
had failed to load, stays as it is while the others go, and says so in `pane.notFollowed`.
Following never moves where the project points. With the Console's log not preserved, a
lead that loaded a page clears the Console as navigating does, and an in-page route change
never does.

#### Allowed origins

A project stores the origins **automation** may navigate it to. `breakpoint open` is held
to them; nothing else is. A URL outside them fails with `ORIGIN_NOT_ALLOWED` and no pane
moves:

```sh
breakpoint open https://example.com --json
# stderr: {"error":{"code":"ORIGIN_NOT_ALLOWED","message":"https://example.com/ is outside this project's allowed origins","details":{"url":"https://example.com/","allowedOrigins":["http://localhost:3000"]}}}
# exit 1
```

Typing that same URL in the window's address bar is **never** blocked, and neither is
clicking a link inside a pane, or following a redirect out of an allowed origin into one
that is not. This is a dev browser: staging redirects to SSO domains and docs link
outward, and a tool that refuses to follow those is broken. The allow-list exists to
bound what an agent can reach on your behalf, and that is the only thing it does.

A new project allows its start URL's origin. Edit the list in the window, from the
**Origins** button in the toolbar — an entry is expanded and reduced to its origin the
same way an address is, so `localhost:3000` is stored as `http://localhost:3000` — or
over the socket with `project.setAllowedOrigins`. Edits are kept with the project and
survive a restart. An empty list allows automation nothing.

The list is editable over the socket too, which is a real limit on what the refusal is
worth: it bounds an agent following its instructions, not one working around them. The
alternative would be a route the CLI cannot reach, and there are none. Deciding which
surface may do what is the Phase 6 permission tiers' job.

#### Certificates

A pane sent to an `https` origin whose certificate Chromium will not verify is **held**,
not failed: the load waits, and Breakpoint either answers for you or asks.

A dev server on this machine is answered for you. If the host is loopback —
`localhost`, a `.localhost` name, anything in `127.0.0.0/8`, or `::1` — and the only
thing wrong is that no chain of trust reaches the certificate, the pane loads with no
prompt and nothing is stored. That is a rule about loopback, not a decision you made, so
it never appears in settings.

Two things on loopback still ask, because neither of them is what a dev server's
certificate looks like:

- the certificate is **outside its validity dates**
- the certificate **names a different host**

Chromium reports the unreachable authority ahead of both, so Breakpoint reads the
certificate itself rather than trusting the error string it was handed. The question
shows those detected faults alongside Chromium's error, and a stored decision keeps
them so settings can explain what was waived.

Every other host asks once. The window shows the question in a strip under the toolbar —
never over a pane, because the page in that pane is the thing being asked about — with
the host, what is wrong with the certificate, and its SHA-256 fingerprint. Trusting it
releases every pane waiting on it and keeps the decision; refusing it lets the loads
fail and keeps nothing, so going there again asks again.

Navigating away or destroying a pane cancels its unanswered load. The question disappears
when no pane is still waiting on that certificate; canceling one pane leaves the question
in place for any others still waiting.

**Decisions are keyed on the host *and* the fingerprint**, never the host alone. Keyed on
the host alone, trusting a dev certificate today would silently extend that trust to every
future certificate served on that host — which on `localhost` is every project on the
machine, forever. A changed certificate on a host you have already trusted asks again,
which is mildly annoying exactly when it should be.

Decisions are global rather than a project's, kept in `certificates.json` beside
`presets.json` in Breakpoint's data directory, and they survive a restart. They are
listed under **Certificates** in the toolbar, where each one can be forgotten — which
puts that certificate back to asking. Forgetting also closes accepted connections in the
affected sessions before it completes, so the next navigation cannot silently reuse one.
Electron closes connections session-wide: other in-flight requests in those same sessions
may be interrupted too. From a terminal they are in `breakpoint state`:

```sh
breakpoint state --json | jq .certificates
```

```json
{
  "trusted": [
    {
      "host": "staging.example.com",
      "fingerprint": "sha256/Jeg6cLAzUt73wWMjWfZAhmfF9umqjUX7C6cXaiJyxRE=",
      "subject": "staging.example.com",
      "issuer": "Acme Dev CA",
      "error": "net::ERR_CERT_AUTHORITY_INVALID",
      "errors": ["net::ERR_CERT_AUTHORITY_INVALID"],
      "trustedAt": 1763731200000
    }
  ],
  "waiting": []
}
```

`errors` records all known faults; decisions from older builds may have only `error`.
`waiting` carries the same certificate fields, with the `url` whose load is waiting and
the `askedAt` it was raised at instead of `trustedAt`, and the panes behind each one are
**held** — not failed. `breakpoint
state` says so on its last line whenever there is anything to say:

```
Certificates: 1 trusted, 1 waiting
```

Answering one is the `certificates.decide` route over the socket; there is no command for
it yet, because the question is one a human is being asked.

### `breakpoint back`, `breakpoint forward` and `breakpoint reload`

Step every pane of the open project through its own history, or reload each where it is
— what the back, forward and reload buttons beside the address bar do.

```sh
breakpoint back                    # every pane one entry back
breakpoint forward --wait          # one entry forward, and return once they are there
breakpoint reload                  # every pane reloads the page it is on
breakpoint reload --hard --json    # bypassing the cache
```

There is no project history. Each pane takes one step through its own, so a pane with
no entry to step to stays exactly where it is while the others move. Following a link
or changing a route in just one pane can give it a different history from the others.
A reload reloads the page each pane is on, which is not
necessarily where the project points: a pane that followed a link reloads that page.
`--hard` bypasses the cache, as Shift-clicking reload in the window does.

The payload names which panes took the step and which had nowhere to go:

```json
{ "step": "back", "panes": ["9f1c…", "b207…"], "stayed": ["ad34…"] }
```

`step` is `back`, `forward`, `reload` or `hardReload`. Stepping never moves where the
project points — only `open` does — so a project reopens where it was last navigated
to. A step any pane took is logged once, as `project.stepped`, and each pane's own
arrival follows as `pane.loaded`; a step no pane could take writes nothing.

Each command returns as soon as the panes have set off. [`--wait`](#waiting-for-the-panes)
blocks until every pane is ready, exactly as `open --wait` does, and times out with
`TIMEOUT` the same way. With nothing open, each fails with `PROJECT_NOT_OPEN`.

They are held to the project's [allowed origins](#allowed-origins) as `open` is: if the
step would take any pane outside them, it fails with `ORIGIN_NOT_ALLOWED`, `details.url`
names where that pane would have gone, and no pane moves. The buttons in the window are
never held to them.

### `breakpoint logs`

Prints what the event log holds after a cursor position, or within a window of time. The
log is one append-only record of everything Breakpoint observes, and every entry carries a
position on a single monotonic cursor.

```sh
breakpoint logs                      # everything the log still holds
breakpoint logs --since 12           # only what followed position 12
breakpoint logs --since 5m           # only what arrived in the last five minutes
breakpoint logs --since 12 --json | jq .entries
breakpoint logs --errors --json      # only what went wrong, on every pane
breakpoint logs --pane 4f1c --level warn
```

Take the cursor from `breakpoint state`, do some work, and ask from it: an agent reading
this way is told what happened and nothing it has already seen.

Every entry is tagged with the pane it came from, or with `null` when Breakpoint itself
produced it. The app's own failures are in here — a project that refuses to load is an
untagged entry — which is what makes the log the one channel worth polling.

```json
{
  "entries": [
    {
      "cursor": 1,
      "time": 1763731200000,
      "pane": null,
      "type": "project.openFailed",
      "path": "/Users/you/code/shop",
      "code": "PROJECT_UNREADABLE",
      "message": "/Users/you/code/shop: written by a newer Breakpoint"
    }
  ],
  "cursor": 1
}
```

`cursor` at the top level is the position to ask from next, whether or not anything was
read. It is there even when `entries` is empty, so a poll never has to read the last
entry to know where it got to.

`--since` takes a cursor or a duration. A bare whole number is a cursor; a whole number
with a unit — `ms`, `s`, `m` or `h`, as in `30s` or `2h` — is a window of time back from
now, by the app's clock. That is the form for a first command, before there is a cursor to
ask from. Anything else is a usage error that says what was wrong with it.

Three filters narrow what is read. `--pane <pane>` reads one pane, by the id `state --json`
gives it, and leaves out every other pane and the app's own entries. `--level <level>`
reads one level and everything more severe — `debug`, `log`, `info`, `warn`, `error`, least
first — and leaves out every entry that has no level. `--errors` is `--level error`, and
asking for both at once is a usage error. An exception is an error, and so is a page that
did not load and a project that did not open. The filters combine with each other and with
`--since`.

The app does the filtering, not the terminal, and it does it before the read's limits. A
read stops at 1,000 entries and at a byte budget, so filtering what came back would read a
thousand debug entries, keep none of them, and miss the error behind them: an empty answer
that looks like a clean page. Filtered on the route, the error is the first thing read.

Entries are ring-buffered per pane at 10,000, so a busy pane cannot push every other
pane's history out of the log. That means positions are ordered but **not contiguous**,
and a reader that falls far enough behind can be asking from a position whose entries
have been evicted. Then, and only then, the payload carries `droppedBefore`:

```json
{ "entries": [ … ], "cursor": 11481, "droppedBefore": 10482 }
```

From `droppedBefore` on, the read is everything there was. Below it, some entries are
gone and others are still returned — a quiet pane keeps its history while a busy one
evicts — so it marks where the read becomes complete and is never a line to trim the
entries at. No `droppedBefore` at all means the read is complete, which is what makes an
empty read genuinely quiet rather than possibly truncated. A read that is asking from a
position whose own entry was evicted has missed nothing and is not marked: the read
starts *after* that position.

A filtered read is marked the same way, and it can be marked and empty at once: the entry
it would have returned may be the one that was evicted. So an empty filtered read with no
`droppedBefore` is quiet, and one that carries it is not. Reading one pane, only that
pane's evictions count; reading a window of time, only evictions from inside the window do.

One read carries at most 1,000 entries and is also limited by serialized UTF-8 bytes,
leaving room for the response envelope within the socket's 1 MiB frame limit. When
either limit is reached, `cursor` is the last entry returned rather than the head of
the log, so asking again from it continues where the last read stopped. Reading until
`entries` comes back empty is the way to drain it.

Each entry's `path` and `message` is limited to 16 KiB of JSON-encoded UTF-8 on reads.
Longer text is returned as a prefix, with an explicit `truncated` array naming the
shortened fields, such as `"truncated": ["path", "message"]`. Human output includes
`[truncated: path, message]`. The original stored entry is unchanged. This text marker
is separate from `droppedBefore`, which reports evicted entries, and the entry's cursor
still lets a reader continue past it.

What the log carries today is the app's own changes and failures, pane lifecycle, and what
each pane's page says.
The app's own entries carry `"pane": null`:

| `type` | Fields | When |
| --- | --- | --- |
| `project.openFailed` | `path`, `code`, `message` | A project could not be opened |
| `project.navigated` | `url` | Every pane was pointed at `url`, as expanded |
| `project.navigationRefused` | `url` | `breakpoint open`, `back`, `forward` or `reload` would have taken a pane to an origin the project does not allow, and no pane moved |
| `project.stepped` | `step` | Every pane that could took one step through its own history — `back` or `forward` — or reloaded — `reload` or `hardReload` |
| `project.led` | `leader`, `url`, `inPage`, `offset` | The pane `leader` took itself to `url` — a link, a redirect, a script setting `location`, a new window opened in place, an in-page route change, a step through its own history — and every other pane that could followed it there. `inPage` is `true` when it changed its URL without loading a page. `offset` is how many entries it stepped through its own history, negative for back, or `null` when it did not step |
| `project.originsChanged` | `origins` | The allowed origins were replaced, as now stored |
| `project.layoutChanged` | `layout`, `focusedPane` | The panes were rearranged |
| `project.zoomChanged` | `zoom` | The canvas zoom changed; may be `"fit"` |
| `certificate.trusted` | `host`, `fingerprint`, `error`, `reason` | A certificate Chromium would not verify was accepted. `reason` is `loopback`, `stored` or `developer`. Written once per host and fingerprint per run |
| `certificate.prompted` | `host`, `fingerprint`, `error`, `url` | A certificate is waiting on you, and every pane that met it is held |
| `certificate.refused` | `host`, `fingerprint`, `error` | You refused a certificate. Nothing was stored |
| `certificate.forgotten` | `host`, `fingerprint` | A stored decision was dropped, so that certificate asks again |

Pane entries are tagged with the pane's `id`:

| `type` | Fields | When |
| --- | --- | --- |
| `pane.created` | `url` | The pane's page was created, loading `url` |
| `pane.attached` | `attempt` | The app made its debugging connection to the pane |
| `pane.attachFailed` | `attempt`, `retrying`, `message` | It could not. `retrying` says whether one more attempt follows the next load; the second failure is final |
| `pane.detached` | `reason` | A connection that had attached ended while its pane remained. The pane is degraded with cause `attachment` |
| `pane.consoleFailed` | `message` | The pane is attached, but its console could not be captured, so it hears nothing. The pane is degraded with cause `console` |
| `pane.scrollFailed` | `message` | Scroll sync could not be installed, its script never reported in, or applying a scroll failed. The pane is degraded with cause `scroll` |
| `pane.scrollRecovered` | none | Scroll sync's script reported in again on a pane that had been degraded with cause `scroll` |
| `pane.loaded` | `url` | The pane finished loading `url` |
| `pane.loadFailed` | `url`, `code`, `message` | The pane could not load `url`. `code` is Chromium's net error, such as `-102` |
| `pane.notFollowed` | `leader`, `url`, `reason` | The pane stayed where it was when `leader` led to `url`. `reason` is `held` (waiting on a certificate decision) or `failed` (its page had failed to load) |
| `pane.windowDenied` | `url`, `reason` | The pane's page asked for a new window at `url`, and nothing opened and the pane did not move. `reason` is `gesture` (it came without a user gesture), `scheme` (it was not for an `http:` or `https:` page) or `unattached` (the pane has no attachment to tell whether a gesture asked) |
| `pane.geometryMismatch` | `expected`, `measured`, `message` | The pane's element is not drawn at its declared size times the zoom. Both sizes are `{ "width", "height" }` in screen pixels |
| `pane.geometryMatched` | none | A mismatched pane is drawn at its declared size again |
| `pane.destroyed` | none | The pane's page went away: the pane was removed, or another project opened |
| `layout.found` | `id`, `kind`, `locator`, `overflow`, `message`, and `locatorTruncated` when the locator was cut | `breakpoint check` found something in the pane that its previous run there did not. `kind` is `page-overflow` or `element-overflow`, `overflow` is CSS pixels, and `message` is the one-line description |
| `layout.resolved` | `id`, `kind`, `locator`, and `locatorTruncated` when the locator was cut | `breakpoint check` no longer finds something its previous run in the pane did |

`url` is shortened like `path` and `message` when it is long, and named in `truncated`.

Each pane's page is heard too. Its console calls, its uncaught exceptions and unhandled
rejections, and the browser's own messages about it — CORS, CSP, mixed content, failed
requests, deprecations — arrive tagged with the pane, including anything logged before the
page's own scripts ran:

| `type` | Fields | When |
| --- | --- | --- |
| `console.message` | `level`, `source`, `text`, `args`, `objects`, `url`, `location`, `stack` | The page called `console.*`, or the browser said something about the page |
| `console.exception` | `rejection`, `text`, `error`, `objects`, `location`, `stack` | Something was thrown and not caught, or a promise was rejected with no handler (`rejection: true`) |

`level` is one of `debug`, `log`, `info`, `warn` and `error`. `source` is `console` for the
page's own calls; for the browser's messages it says what kind of message it is, such as
`network`, `security`, `javascript` or `deprecation`, and `url` names what the message is
about, such as the request that failed. `text` is the message as a console prints it, and
`args` holds one preview per argument as the page passed them. A preview is text, taken
when the message arrived, so it still reads the same after the page has gone. `error` is a
preview of what was thrown. Anything logged before the app's attachment existed is
replayed when the attachment is made, and a replayed object keeps only its name, such as
`Object` or `Array(2)`, not its properties.

An entry never holds the object itself, because the object lasts only as long as its page
does. `objects` lists the indices of the arguments that were objects, such as `[1]` for
`console.log("order", order)`. An exception's thrown value is argument `0`, so its `objects`
is `[0]` when what was thrown was an object. While the page that logged it lives,
`panes.expand` reads an argument's properties, using the entry's `cursor` and the
argument's index. A property whose value is itself an object says `expandable`, and naming
it in `path` reads its properties in turn. Once that pane has navigated, reloaded or gone,
the same call answers `{ "live": false }` instead of failing. It answers the same for an
argument that was never an object. No command reaches it: the Console draws it.

`location` is where it happened, or `null`, and `stack` is up to 32 frames, innermost
first. Both have `url`, a `line` and `column` counted from 1, `resolution` and `path`, and
each frame also has `function`.

Each one is resolved to a file in your repo before the entry is written, so it stays as
true as it was when it arrived, even after your dev server has rebuilt:

| `resolution` | `path` | `line` and `column` |
| --- | --- | --- |
| `"resolved"` | The file, relative to the repo, such as `src/App.tsx` | In that file. `url` is the script it ran as |
| `"failed"` | `null` | Exactly as the page reported them, in the script at `url` |

A location resolves when its script came from the same origin as the pane's page, and the
script's path names a file in your repo. That is what a dev server does when it serves
`/src/App.tsx`. Where the path names no file, as with a production build's
`/assets/index-4f2a.js`, Breakpoint fetches the script, follows its source map (a
`SourceMap` header, or its `sourceMappingURL` comment) and resolves to the source file and
position the map names, if that file is in your repo. A script with no map, a map that
cannot be fetched or read, a source outside your repo, and every location in a project with
no repo path stay `"failed"`. That is an ordinary outcome, not an error. An entry
never waits more than half a second on resolution, and whatever has not resolved by then
is written as reported. Entries keep the order they were heard in either way, and `time` is
when an entry was written, so it can trail the page by up to that half second.
`breakpoint logs` prints a resolved location as its path.

A pane whose attachment failed hears nothing, and so does one whose console could not be
captured (`pane.consoleFailed`). Both are degraded, so neither reads as a quiet pane.

`text`, `error`, `args`, `objects`, `location` and `stack` are shortened on reads like
`message` and named in `truncated`. Lists keep as many leading items as fit; `objects`
only refers to argument previews included in the read.

Every other producer, such as network, arrives with the feature that observes it, in this
same payload and on this same cursor.

### `breakpoint changes`

Prints what went wrong and where the page went: the event log with the developer's own
actions taken out. It answers the question an agent asks right after it edits a file —
did that fix it, and did the page move?

```sh
breakpoint changes --since 12        # what changed after position 12
breakpoint changes --since 30s       # what changed in the last thirty seconds
breakpoint changes --since 12 --pane 4f1c --json
```

The test for a change is whether an agent that has just edited a file would want to know.
These are changes:

- an exception or an unhandled rejection (`console.exception`)
- a console call or a browser message at `error` level (`console.message`)
- a page that did not load (`pane.loadFailed`) and a project that did not open
  (`project.openFailed`)
- an attachment that failed or ended, or whose console could not be captured
  (`pane.attachFailed`, `pane.detached`, `pane.consoleFailed`)
- a geometry mismatch, and the pane being drawn at its size again
  (`pane.geometryMismatch`, `pane.geometryMatched`)
- scroll sync failing on a pane, and working again (`pane.scrollFailed`,
  `pane.scrollRecovered`)
- an emulation override refused, and working again (`pane.emulationFailed`,
  `pane.emulationRecovered`)
- a navigation, a navigation refused, a step back, forward or reload, a pane leading the
  others somewhere, and every page a pane arrived at, reloads included
  (`project.navigated`, `project.navigationRefused`, `project.stepped`, `project.led`,
  `pane.loaded`)
- a pane left behind when another led (`pane.notFollowed`)
- a page asking for a new window and getting none (`pane.windowDenied`)
- a pane held on a certificate (`certificate.prompted`)
- a layout finding `breakpoint check` found that its previous run in that pane did not,
  and one it no longer finds (`layout.found`, `layout.resolved`)

A recovery is a change because a read that reported the failure and never its end would
describe a page that is no longer there. Everything else is not: routine `log`, `info`,
`debug` and `warn` calls, and every kind that reports the developer acting — a resize,
zoom, a layout change, allowed origins, an emulation change, a pane added or removed, a
certificate decided.

`changes` takes `--since` as `logs` does, a cursor or a duration, and `--pane`. It is the
`log.read` route with `changes: true`, so the filter is the app's rather than the
terminal's: every surface reads one definition of a change, and it is applied before the
read's limits, so a change behind a thousand resizes is still the first thing read. The
payload, `cursor` and `droppedBefore` are exactly those of `logs`, and an empty read with
no `droppedBefore` means nothing changed.

### `breakpoint settle`

Blocks until the project is **settled**, then prints the state snapshot and its cursor.
Settled is stronger than ready: every pane is ready, has no request in flight, and 500ms
have passed with no entry from it and no request of its starting or finishing — every pane
at the same moment.

```sh
breakpoint settle --json                 # wait up to 10s, then print the settled snapshot
breakpoint settle --timeout 30000        # give a slow page longer
```

Run it after anything that moves the page — `open --wait`, an edit your dev server reloads
— and read the log from the cursor it prints. There is no `--settle` flag on other commands
and `--wait` is a usage error here: settle already includes ready.

Activity is what the pane itself does. The app's own entries, such as a navigation or a
layout change, never disturb it, and neither does an open websocket: a dev server's HMR
socket held open for the life of the page is not a request in flight. Requests are counted
from Electron's own request events, so the attachment's `Network` domain stays off.
Requests a service worker makes count against every pane on its origin in the same session, so a page
behind a worker does not settle while its worker is still fetching.

It waits 10 seconds unless `--timeout <ms>` says otherwise. If the panes do not settle in
that time it exits `1` with `TIMEOUT`, naming each unsettled pane and why: not ready, how
many requests it has in flight, or activity within the last 500ms. With `--json`,
`details.panes` carries the same, one `{ "pane", "name", "reason" }` per unsettled pane:

```sh
breakpoint settle --timeout 2000 --json
# stderr: {"error":{"code":"TIMEOUT","message":"the panes did not settle within 2s: Mobile has 2 requests in flight; Desktop was active within 500ms","details":{"panes":[ … ]}}}
# exit 1
```

With nothing open it exits `1` with `PROJECT_NOT_OPEN` at once.

### `breakpoint shot`

Takes a screenshot and prints the path of the PNG it wrote. Without a flag, or with
`--all`, that is the **composite**: every pane side by side, top-aligned, each labelled
with its name, size and DPR in its pane colour and framed in it, scaled down so the
long side is at most 1,280 px. `--pane <pane>` takes one pane, by its id, at its full
CSS size.

```sh
breakpoint shot --all                      # one small picture of every width
breakpoint shot --all --max 2000 --json    # a larger composite, and its path as JSON
breakpoint shot --pane mobile -o mobile.png
```

An image has one px per CSS px, whatever the pane's DPR. A pane emulating @3x on a 2×
display is rastered at 2×, so a 390×844 pane gives a 390×844 image, never a tiled or
upscaled one. A screenshot confirms layout. It does not settle pixel-level questions
about high-DPR images.

`--max <px>` sets the longest side, from `320` to `16384`. On the composite it replaces
the 1,280 default; on a single pane it scales the pane down to fit and leaves it alone
if it already does. Labels, frames and margins keep their size, and only the panes
scale, all by the same factor, so their widths still compare. If the fixed frames,
spacing and a single pixel per pane cannot fit, `shot` exits `2` with `SHOT_FAILED`
and writes no file. Increase `--max` or capture a single pane.

Without `-o` the file goes to `$TMPDIR/breakpoint/<project>/<timestamp>-<pane|all>.png`,
never into your repo, readable only by you. `-o <file.png>` (or `--output`) writes it
where you say instead, relative to your working directory. The path is printed on its own,
so `open "$(breakpoint shot)"` works. With `--json` it is `path`, beside `target`, the
image's `width` and `height`, the `scale` it was drawn at, and the `panes` it shows:

```sh
breakpoint shot --json
# {"path":"/tmp/breakpoint/shop/2026-12-04T10-15-30-123Z-all.png","target":"all","width":1280,"height":322,"scale":0.44,"panes":[ … ]}
```

A pane can only be captured while it is drawn whole in the window. A pane partly off the
window, a window that is hidden, or a pane with no page is `SHOT_FAILED`, naming each pane
and why; nothing is stretched and no pane is left out of a composite. Fit always draws
every pane whole. Nothing open is `PROJECT_NOT_OPEN`.

`shot` exits `0`, `2` or `3`, never `1`: a failure to take the shot exits `2`, and an app
that is not running or does not answer exits `3`. A screenshot is not a change, so
nothing is written to the event log.

The same screenshots can be taken in the app. The camera button in a pane's header
screenshots that pane, and `⌘⇧S` on macOS or `Ctrl+Shift+S` elsewhere (File → Screenshot
All Panes) takes the composite. Either one writes the same temp file `shot` would, puts
the image on the clipboard, and shows **Copied · Reveal** in the toolbar for a few
seconds. Reveal shows the file in your file manager. A screenshot that cannot be taken
says why in the same place. Both go through the `shot.take` route with `clipboard`, and
neither writes anything to the event log.

### `breakpoint check`

Runs the layout checks in every pane and prints what they found. It exits `1` when there
is any finding and `0` when the panes are clean, so it can gate a commit.

```sh
breakpoint check                       # every pane
breakpoint check --pane 4f1c --json    # one pane, as JSON
breakpoint check --verbose             # every finding, past the first 20
```

Two checks run, the same in every pane:

- **Page overflow**: the page scrolls sideways — the document is wider than the viewport.
  One finding per pane, named after the page (`:root`), listing up to three of the widest
  elements causing it.
- **Element overflow**: an element spills out of an ancestor that clips it
  (`overflow: hidden` or `clip`), on either axis that clips, or out of the viewport
  sideways while the page itself does not scroll — content cut off rather than scrollable.

What is deliberately not a finding:

- anything inside a `scroll` or `auto` ancestor. A carousel or a scroll area is meant to
  be wider than its box.
- an element with no part on the page — an off-canvas drawer, for one — and anything
  `display: none`, `visibility: hidden` or of zero size. An element partly on screen and
  partly spilling out is reported. An element wholly past the edge (left on RTL pages) that the page
  scrolls to, neither fixed nor in a clipping or scroll area, is what widens the page: it
  is named among a page overflow's offenders, though never a finding of its own.
- an element inside one that is already reported. One bug, one finding: the outermost.
- overflow of a pixel or less, which is rounding.
- an element with `data-breakpoint-ignore`, or matching a selector in the repo's
  `.breakpoint.json`, and everything inside it:

```json
{ "layout": { "ignore": [".marquee", "#cookie-banner"] } }
```

`.breakpoint.json` is read from the repo's root on every check. A file that is not JSON,
has a key this version does not know, or lists a selector no page can parse fails the
check with `CONFIG_UNREADABLE` and `details.file`, rather than being half-used.

`check` does not settle first and does not wait: it checks what the panes show now, so
run `breakpoint settle` before it after anything that moves the page. A pane that is still
loading, whose page failed or crashed, or that could not be asked within five seconds is
listed as skipped with the reason, and is never a finding. The detectors run in an
isolated world, so the page cannot see them, and they add nothing to it.

A page with so much overflow that the detector reaches its limit of 1,000 overflowing
elements stops there. That pane is listed as incomplete, with how far the check got, and
its findings from the part it reached are still reported. Like a skipped pane, an
incomplete one is never itself a finding and does not by itself change the exit code:
`check` exits `1` only when there are findings.

The output groups findings by kind and locator, with each pane they show in and how many
CSS pixels it overflows there:

```text
page overflow  :root  Mobile 22px
  widest in Mobile: .hero > img 22px
element overflow  .pricing > p  Mobile 40px, Tablet 12px
incomplete Wide: the check stopped at its limit of 1000 overflowing elements, after 4312 elements; the rest of the page was not checked
skipped Desktop: still loading
3 findings in 3 panes.
Cursor 118
```

A locator is the element's `#id` if it is unique, else its `[data-testid="…"]`, else the
shortest CSS path that names only it. The locator comes from the page, so treat it as
text rather than as something to run. A locator longer than 200 characters is shown cut
to 200, ending in `…`; the finding's identity is still the whole locator, so two elements
whose locators differ only past the cut are separate findings with separate IDs.

With `--json` the payload is
`{ "cursor", "findings", "groups": [ … ], "truncated", "panes": [ … ] }`. `findings` is
the count in every pane. Each group is `{ "kind", "locator", "panes": [ … ] }`, `kind`
being `page-overflow` or `element-overflow`. A group, offender or log entry whose
`locator` was cut also carries `"locatorTruncated": true`. Each pane in a group is
`{ "pane", "name", "id", "overflow", "box": { "x", "y", "width", "height" } }`, with
`offenders` — `{ "locator", "overflow" }`, the widest first — on a page overflow. `id` is
that finding's ID: a hash of kind, pane and locator, so the same bug in the same pane
keeps it from run to run. Groups stop at 20, with how many more there were in
`truncated`; `--verbose` lists them all. Each entry in `panes` is
`{ "pane", "name", "outcome": "checked", "findings" }`,
`{ "pane", "name", "outcome": "incomplete", "findings", "reason" }` or
`{ "pane", "name", "outcome": "skipped", "reason" }`. `cursor` is the log's position after
the run's own entries. `--json` prints the result whatever the exit code.

Each run writes what changed since that pane's previous run to the event log: a
`layout.found` entry for a finding that is new and a `layout.resolved` entry for one that
is gone, both carrying its `id`, `kind` and `locator`. `breakpoint changes --since` reports
both. A skipped pane keeps its findings: not being able to look is not the same as
finding nothing. An incomplete pane writes what it found and resolves nothing, for the
same reason.

`check` never starts the app. When Breakpoint is not running it exits `3` with
`APP_NOT_RUNNING` straight away, as every command does under `--no-launch`. With nothing
open it exits `1` with `PROJECT_NOT_OPEN`, and `--pane` naming a pane the project does not
have exits `1` with `PANE_NOT_FOUND`.

A git hook can treat both `APP_NOT_RUNNING` and `PROJECT_NOT_OPEN` as a pass, so a
Breakpoint that is closed, or open on nothing, never blocks a commit. Nothing was checked,
so there is nothing to block on. The hook reads the code from the error line on stderr
and lets the findings on stdout through as they are:

```sh
#!/bin/sh
# .git/hooks/pre-commit
exec 3>&1
error=$(breakpoint check 2>&1 >&3)
status=$?
exec 3>&-
[ -n "$error" ] && printf '%s\n' "$error" >&2
case "$status:$error" in
  3:*) exit 0 ;;                  # Breakpoint is not running
  1:*PROJECT_NOT_OPEN*) exit 0 ;; # it is running with no project open
esac
exit "$status"
```

In the app, the panel's **Layout** tab runs the same check when you press Refresh, and
lists the same groups `check --json` prints, each with a chip per pane in that pane's
colour; the tab's badge is the number of findings. It never checks by itself. Clicking a
finding briefly outlines the element at its current position in each affected pane. If
its locator was cut for display, the outline uses the box recorded at check time.
For a page overflow, the tab looks up the widest offenders whose locators fit; if
none can be named, it outlines the page box recorded by the check.

### `breakpoint assert-clean`

One exit code for "am I done?". It runs a fresh layout check in every pane, then reads the
event log after a cursor for errors and failed requests. It exits `0` only when there is
no finding, no error and no failed request, and `1` naming what failed otherwise.

```sh
breakpoint assert-clean --since 118           # since a cursor you took earlier
breakpoint assert-clean --since 10m --json    # or within a window of time
breakpoint assert-clean --since 118 --verbose # every group, past the caps
```

`--since` is required and takes a cursor or a duration, as `logs` does. It narrows the log
and nothing else. A finding is what the panes show now, so an overflow that was already
there before the cursor still fails; an error logged before the cursor does not.

What fails it:

- **a finding**: anything `breakpoint check` would report, from a check run there and
  then, with the same entries written to the log.
- **an error** since the cursor: an uncaught exception or rejection, a console message at
  `error`, or a project that could not be opened — what `logs --errors` reads, less the
  failed requests.
- **a failed request** since the cursor: the browser's own network message at `error`,
  such as `Failed to load resource`, or a pane whose page did not load.

As with `check`, it does not settle first: run `breakpoint settle` before it. A skipped or
incomplete pane is listed and is not by itself a failure.

The output gives the findings as `check` does, then errors and failed requests grouped by
what was said, with each pane it was said in, how many times when more than once, and the
cursor of the first one. Up to 4 groups of each are shown, with how many more there were;
`--verbose` lists them all and lifts the cap on findings too. Text from the page is cut to
100 characters, its first line only. If details would take the default text output over
2 KB, the totals and cursor are kept; use `--verbose` for the omitted lines.

```text
page overflow  :root  Mobile 22px
Errors since cursor 118:
  Uncaught TypeError: Cannot read properties of undefined (reading 'map')  Mobile ×2, Tablet  [121]
Failed requests since cursor 118:
  Failed to load resource: the server responded with a status of 404 (Not Found)  http://localhost:3000/hero.png  Mobile  [119]
Not clean: 1 finding, 3 errors, 1 failed request.
Cursor 131
```

With `--json` the payload is
`{ "clean", "since", "cursor", "check": { … }, "errors": { … }, "failedRequests": { … } }`.
`check` is the whole `layout.check` result. `errors` and `failedRequests` are each
`{ "count", "groups": [ … ], "truncated" }`, `count` being every one since the cursor;
each group is `{ "text", "url", "count", "cursor", "panes": [{ "pane", "name", "count" }] }`,
with `pane` `null` and `name` `app` for the app's own entries. `since` is the cursor read
after, or `null` for a window of time; `cursor` is the log's position after the check's
own entries, the next `--since`. `droppedBefore` is present when entries after `since` had
already been evicted and could not be counted. Eviction alone does not fail the command:
if the layout check and retained entries are clean, it still exits `0`.
`--json` prints the result on stdout for
both clean and dirty runs; route errors are written to stderr.

`assert-clean` never starts the app. When Breakpoint is not running it exits `3` with
`APP_NOT_RUNNING` straight away. With nothing open it exits `1` with `PROJECT_NOT_OPEN`,
and a `.breakpoint.json` it will not use exits `1` with `CONFIG_UNREADABLE`, as `check`
does. Leaving out `--since` is a usage error, exit `2`.

A pre-commit hook treats `APP_NOT_RUNNING` and `PROJECT_NOT_OPEN` as a pass, as the `check`
hook does, so a Breakpoint that is closed or open on nothing never blocks a commit:

```sh
#!/bin/sh
# .git/hooks/pre-commit
exec 3>&1
error=$(breakpoint assert-clean --since 10m 2>&1 >&3)
status=$?
exec 3>&-
[ -n "$error" ] && printf '%s\n' "$error" >&2
case "$status:$error" in
  3:*) exit 0 ;;                  # Breakpoint is not running
  1:*PROJECT_NOT_OPEN*) exit 0 ;; # it is running with no project open
esac
exit "$status"
```

### `breakpoint quit`

Shuts the app down cleanly, releasing the single-instance lock.

```sh
breakpoint quit
```

If nothing is running, `quit` starts the app and then quits it, because every command
connects first and launches second. Pass `--no-launch` when you want the check rather
than the launch:

```sh
breakpoint quit --no-launch   # exits 3 if the app is not running, and starts nothing
```

### `breakpoint agent-guide`

Prints a short guide to the loop an agent runs against Breakpoint, under 60 lines. It
answers by itself, with no route: it never connects or starts the app, works with
Breakpoint closed, and exits `0`.

```sh
breakpoint agent-guide          # the guide, as text
breakpoint agent-guide --json   # { "guide": "…" }
```

It takes no argument and no command flag. The [agent guide](/docs/agent-guide/) page
shows the same text, and how to gate a commit on `check` in a git hook.

## Waiting for the panes

`breakpoint . --wait --json` is the first command an agent should run. It blocks until
every pane has finished loading where it was sent **and** passed its host-side geometry
check, and only then prints the payload — so the next command is not racing the app.

```sh
breakpoint . --wait --json              # open, wait, then print the ready snapshot
breakpoint open 3000 --wait             # navigate, and return once the panes are there
breakpoint reload --wait                # reload, and return once the panes are back
breakpoint state --wait --json | jq .   # wait for panes something else set loading
```

Nothing weaker counts. A pane that has loaded but is not drawn at the size it claims is
not ready: a pane that fails its geometry check is one our model of it is wrong about,
and reporting it as ready is the thing the check exists to prevent.

Degradation is **not** part of it. A pane whose attachment or an emulation override was
refused still renders the page, so it is ready — and the payload still says it is
degraded and why. Waiting for a capability that is never going to arrive would be
waiting forever.

`--wait` gives the panes 30 seconds. After that it exits `1` with `TIMEOUT` and names
what it was still waiting on, so the failure says which pane never arrived:

```sh
breakpoint . --wait --json
# stderr: {"error":{"code":"TIMEOUT","message":"the panes were not ready after 30s: Mobile could not load its page"}}
# exit 1
```

A page that fails to load is never a ready pane, however quickly it fails: `--wait`
against a dev server that is not running waits out the full timeout and then reports it.

Where the route's payload is the state snapshot — `breakpoint .` and `breakpoint state`
— the printed payload is the snapshot the wait ended on, not the one taken before the
panes had loaded. `breakpoint open --wait` prints what the navigation answered, which is
where the panes were sent, and `back`, `forward` and `reload` print which panes moved.

`--wait` is only a flag of the commands that leave panes loading. On `quit` or `logs` it
is a usage error, and exits `2`.

This is **ready**, and deliberately weaker than `breakpoint settle`, which adds network
idle and log quiet on top of it. They are different words on purpose.

## Taking focus

`breakpoint .` brings the window forward when it opens a project, whether it started the
app or handed the repo to a running one. `--background` skips that:

```sh
breakpoint . --background --wait --json
```

It is best effort on macOS in this phase, and there is one place it leaks: opening a
project whose panes do not exist yet creates them, and creating them raises the window.
That is Chromium's doing rather than the command's, so the first `--background` open of
a session may still come forward. Every open after it does not.

Otherwise: when the command starts the app, the window is drawn without being made key;
when it hands off to a running app, the window is left exactly where it was, minimized
included. Nothing else takes focus — `state`, `logs` and `open` never did — so
`--background` changes nothing for them, though every command accepts it because every
command may be the one that starts the app.

Opening Breakpoint from the Dock or from Finder always activates it. That is a person
asking for it, and `--background` has nothing to say about it.

## Flags

| Flag | What it does |
| --- | --- |
| `--json` | Prints the route's payload object on stdout and nothing else |
| `--since <cursor>`, `--since <duration>` | `logs`, `changes` and `assert-clean` only, and required by `assert-clean`. Reads what followed that cursor position, or with a unit — `30s`, `5m`, `2h`, `250ms` — what arrived within that long of now. `--since=12` is the same flag |
| `--pane <pane>` | `logs`, `changes`, `check` and `shot` only. Reads one pane's entries, checks one pane, or screenshots one pane, by its id |
| `--level <level>` | `logs` only. Reads entries at that level or more severe: `debug`, `log`, `info`, `warn` or `error` |
| `--timeout <ms>` | `settle` only. How long to wait for the panes to settle, in milliseconds: from `1` to `600000`, `10000` if left out |
| `--errors` | `logs` only. Reads only errors: the same as `--level error`, and a usage error beside it |
| `--hard` | `reload` only. Bypasses the cache |
| `--all` | `shot` only. Takes the composite of every pane, which is also what `shot` takes without it. A usage error beside `--pane` |
| `--output <file.png>`, `-o <file.png>` | `shot` only. Writes the PNG there, relative to the working directory, rather than to the temp directory |
| `--max <px>` | `shot` only. The image's longest side, from `320` to `16384`: `1280` for the composite if left out, and the pane's own size for a single pane |
| `--wait` | `breakpoint .`, `open`, `back`, `forward`, `reload` and `state` only. Blocks until every pane has loaded and is drawn at its declared size, for up to 30s. A usage error on any other command |
| `--background` | Starts or hands off without bringing the window forward |
| `--no-launch` | Exits 3 rather than starting the app if it is not running. `check` and `assert-clean` always behave this way |
| `--verbose` | Prints diagnostics on stderr, where they cannot pollute stdout. On `check`, also lists every finding rather than the first 20; on `assert-clean`, every finding, error and failed request |
| `--help`, `-h` | Prints the help and exits 0 |

`--json` has to be passed explicitly today, `state` included. Turning it on automatically
when stdout is not a terminal is a later change.

## Output

One rule, and every command inherits it:

- **stdout carries the payload and nothing else.** With `--json` that is exactly the
  route's payload object, so `jq` never has to skip a line.
- **stderr carries everything else** — diagnostics, progress, and the message that goes
  with a non-zero exit.

Failures include a stable error code. With `--json`, the error diagnostic on stderr is
`{ "error": { "code": "APP_NOT_RUNNING", "message": "the app is not running" } }`;
stdout stays empty. `--verbose` adds separate diagnostic lines on stderr.

Which means a verbose run still pipes cleanly:

```sh
breakpoint quit --json --verbose | jq .quitting
# stderr: breakpoint: socket /Users/you/Library/Application Support/Breakpoint/breakpoint.sock
# stderr: breakpoint: connected, calling app.quit
# stdout: true
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The command succeeded |
| `1` | An unexpected error, `breakpoint check` found something, or `breakpoint assert-clean` did not pass |
| `2` | The arguments could not be parsed, or `shot` could not take what they asked for |
| `3` | The app is not running or is unreachable |
| `4` | Reserved. Denied by a permission tier, from Phase 6 |
| `5` | Reserved. Paused by the user, from Phase 6 |

## Error codes

Stable strings, so a script can branch on the failure rather than on its wording. The
first fifteen come back from the app; the rest are raised by the command itself.
`TIMEOUT` is both: the app raises it when `settle` gives up, and the command when the
app does not answer or `--wait` gives up.

The exit column gives the default for each code. `shot` exits `3` for `APP_NOT_RUNNING`,
`LAUNCH_FAILED`, `TRANSPORT_ERROR` and `TIMEOUT`, and `2` for every other error.

| Code | Exit | Meaning |
| --- | --- | --- |
| `UNKNOWN_ROUTE` | `1` | There is no route by that name |
| `INVALID_REQUEST` | `1` | The request was not a route envelope |
| `INVALID_PARAMS` | `1` | The params were not what the route takes |
| `INTERNAL_ERROR` | `1` | The route failed |
| `PROJECT_UNREADABLE` | `1` | The project's file is on disk but this build will not load it. `details.reason` is `newer` or `corrupt`, and `details.file` is the path |
| `PANE_NOT_FOUND` | `1` | The open project has no pane with that id, or nothing is open |
| `PRESETS_UNREADABLE` | `1` | The global presets file is on disk but this build will not read it. `details.reason` is `newer` or `corrupt`, and `details.file` is the path. The file is left exactly as it was |
| `PRESET_NOT_FOUND` | `1` | `panes.add` named a preset the presets file does not have |
| `PROJECT_NOT_OPEN` | `1` | The route changes the open project and nothing is open |
| `ORIGIN_NOT_ALLOWED` | `1` | `breakpoint open` named an origin the project does not allow, or `back`, `forward` or `reload` would have taken a pane to one. `details.url` is the expanded URL and `details.allowedOrigins` is the list it was checked against. Nothing moved |
| `CERTIFICATES_UNREADABLE` | `1` | The stored certificate decisions are on disk but this build will not read them. `details.file` is the path. The file is left exactly as it was, so nothing is trusted and nothing new can be stored until it is fixed or deleted |
| `CERTIFICATE_NOT_FOUND` | `1` | No certificate is waiting on that host and fingerprint, and none is stored for it. `details.host` and `details.fingerprint` are what was named |
| `SETTINGS_UNREADABLE` | `1` | The app's settings file is on disk but this build will not read it. `details.file` is the path. `app.setTheme`, `app.setPanel`, `app.setPreserveLog` and `app.setScrollSync` refuse rather than overwrite it |
| `CONFIG_UNREADABLE` | `1` | The repo's `.breakpoint.json` is there but this version will not use it: it is not JSON, has a key it does not know, a value of the wrong shape, or a `layout.ignore` selector no page can parse (`details.selectors`). `details.file` is the path when the file itself is at fault |
| `TIMEOUT` | `1` | What was waited for did not happen in time: `settle` gave up before every pane was settled, and `details.panes` names each unsettled pane and why; the app accepted the connection but did not answer in time; or `--wait` gave up before the panes were ready. The message names what it was still waiting on |
| `SHOT_FAILED` | `2` | The screenshot could not be captured, written, or copied to the clipboard. `details.panes` names each pane that could not be captured and why, or `details.path` names the file. If only the clipboard write failed, the PNG is still at that path |
| `INVALID_USAGE` | `2` | The arguments could not be parsed |
| `APP_NOT_RUNNING` | `3` | Nothing is listening, and `--no-launch` was passed |
| `LAUNCH_FAILED` | `1` | The app could not be started, or never opened its socket |
| `TRANSPORT_ERROR` | `1` | The connection failed, or the reply could not be read |

## Routes

Commands are a surface over the route table, and so are the window and — later — MCP.
Every route is reachable from every surface; there is no window-only behaviour.

| Route | Params | Payload | Reached by |
| --- | --- | --- | --- |
| `app.clearConsole` | none | `{ "floor": n, "preserveLog": true }`: the window's Console shows nothing at or below `floor`, the log's last position when it was cleared. The log is untouched, so `breakpoint logs --since 0` returns what it did before, and no pane's `errors` moves | the window, the socket |
| `app.focus` | none | `{ "focused": true }`; creates a window first if the app is alive without one | `breakpoint .`, unless `--background` |
| `app.quit` | none | `{ "quitting": true }` | `breakpoint quit` |
| `app.setPanel` | `{ "side": "right", "visible": true, "size": 460 }`, any of them and at least one: `side` is `bottom` or `right`, `size` is CSS pixels on the side it ends up docked to, and is never smaller than the tab bar | `{ "side", "visible", "sizes": { "bottom", "right" } }`: the arrangement as it now stands | the window, the socket |
| `app.setPreserveLog` | `{ "preserveLog": false }` | `{ "floor": n, "preserveLog": false }`, as it now stands. Off moves the Console's floor to each navigation of the project and changes nothing else; on, the default, keeps entries across navigation | the window, the socket |
| `app.setScrollSync` | `{ "enabled": false }` | `{ "enabled": false }`, as it now stands. On, the default, scrolling one pane scrolls every other to the same share of its scrollable height; off, the others stay put. An app setting, never a project's | the window, the socket |
| `app.setSwitcher` | `{ "open": true }` | `{ "open": true }`, as it now stands | the window, the socket |
| `app.setTheme` | `{ "preference": "dark" }`: `system`, `light` or `dark` | `{ "preference", "system", "active" }`: the preference and the theme it resolves to | the window, the socket |
| `certificates.decide` | `{ "host": "staging.example.com", "fingerprint": "sha256/…", "trusted": true }` | `{ "trusted": [ … ], "waiting": [ … ] }` | the window, the socket |
| `certificates.forget` | `{ "host": "staging.example.com", "fingerprint": "sha256/…" }` | the same | the window, the socket |
| `certificates.list` | none | the same | the socket |
| `layout.check` | `{ "pane": id, "all": true }`, each optional: `pane` checks that pane alone, `all` lifts the cap of 20 groups | `{ "cursor", "findings", "groups": [ … ], "truncated", "panes": [ … ] }`, as `breakpoint check` describes. Writes `layout.found` and `layout.resolved` entries; nothing open is `PROJECT_NOT_OPEN`, a pane the project does not have is `PANE_NOT_FOUND`, and a `.breakpoint.json` it will not use is `CONFIG_UNREADABLE` | `breakpoint check` |
| `layout.locate` | `{ "pane": id, "locator": "#banner" }`: a locator a finding named | `{ "box": { "x", "y", "width", "height" } }`: where that element is now in the pane's viewport, in CSS pixels. `box` is `null` when the locator names nothing, more than one element or one with no size, or when the pane could not be asked; none of those fails the call. Asked in an isolated world, adds nothing to the page and writes nothing to the log. It is where the Layout tab draws its highlight when you click a finding. No command reaches it | the window, the socket |
| `log.read` | `{ "since": 12, "within": 300000, "pane": id, "level": "warn", "errors": true, "changes": true }`, each optional; none for the whole log. `within` is milliseconds; `errors` refuses `level` beside it; `changes` reads only changes, and narrows the others rather than replacing them | `{ "entries": [], "cursor": n, "droppedBefore"? }` | `breakpoint logs`, `breakpoint changes` |
| `panes.add` | `{ "preset": "mobile" }`, or `{ "width": 390, "height": 844 }` | `{ "pane": { … }, "index": n }`: the pane with its `status`, and where it was put | the window, the socket |
| `panes.evaluate` | `{ "expression": "innerWidth", "pane": id }`; `pane` is optional, and without it every pane is asked. Top-level `await` resolves | `{ "results": [{ "pane", "outcome", "text" }] }`: one per pane asked, in the project's order. `outcome` is `value`, `thrown` when the expression threw, or `failed` when the pane could not be asked, such as with no attachment or no answer within 10 seconds; none of them fails the call. `text` is the answer as the console prints it. Nothing is written to the log. No command reaches it yet: `breakpoint eval` arrives with the Evaluate tier | the window, the socket |
| `panes.expand` | `{ "cursor": 12, "arg": 1, "path": ["customer"] }`: an entry's cursor, which of its arguments, and the property names to follow down from it; `arg` is `0` and `path` is empty if left out, and `path` reaches at most 32 deep | `{ "live": true, "properties": [{ "name", "value", "expandable" }], "truncated": false }`, or `{ "live": false }` once the page that logged it has gone, or when `path` names no object | the window, the socket |
| `panes.list` | none | `{ "panes": [ … ] }`: each pane with its `status` | the socket |
| `panes.openDevTools` | `{ "pane": id }` | `{ "opened": true }`; `false` when the pane has no page to open it on yet. Opens real Chromium DevTools on the pane's page, in a window of its own. It sits beside Breakpoint's attachment rather than replacing it: the pane's console still reaches the log while it is open, and closing it changes nothing. No command reaches it | the window, the socket |
| `panes.remove` | `{ "pane": id }` | `{ "pane": { … } }`: the pane that was removed | the window, the socket |
| `panes.reportGeometry` | `{ "pane": id, "expected": { "width", "height" }, "measured": { "width", "height" } }` | `{ "status": … }` | the window |
| `panes.resize` | `{ "pane": id, "width": 390 }`, with `width`, `height` or both | `{ "pane": { … } }`, with its `status` | the window, the socket |
| `panes.rotate` | `{ "pane": id }` | the same | the window, the socket |
| `panes.setEmulation` | `{ "pane": id, "dpr": 2, "mobile": true, "touch": true, "colorScheme": "dark" }`, any of them | the same | the window, the socket |
| `presets.list` | none | `{ "presets": [ … ] }`, read from the presets file per call | the window, the socket |
| `project.assertClean` | `{ "since": 12, "within": 600000, "all": true }`, each optional; none reads the whole log. `since` and `within` narrow the log as `log.read`'s do, and never the check; `all` lifts the caps | `{ "clean", "since", "cursor", "check": { … }, "errors": { … }, "failedRequests": { … }, "droppedBefore"? }`, as `breakpoint assert-clean` describes. Runs `layout.check` in every pane, writing its entries; nothing open is `PROJECT_NOT_OPEN`, and a `.breakpoint.json` it will not use is `CONFIG_UNREADABLE` | `breakpoint assert-clean` |
| `project.back` | none | `{ "step": "back", "panes": [ … ], "stayed": [ … ] }`: the panes that stepped back one entry through their own history, and the ones with nothing behind them, which stayed where they were | `breakpoint back`, the back button |
| `project.forward` | none | the same, one entry forward | `breakpoint forward`, the forward button |
| `project.list` | none | `{ "projects": [ … ] }`: every stored project, the unopenable ones with the reason | the window, the socket |
| `project.navigate` | `{ "url": "3000" }`, as typed | `{ "url": "http://localhost:3000/", "panes": [ … ] }` | `breakpoint open`, the address bar |
| `project.open` | `{ "path": "/abs/repo" }` | the state snapshot | `breakpoint .`, `breakpoint <path>` |
| `project.reload` | `{ "hard": true }`, optional; none is a soft reload | the same, with `step` `reload` or `hardReload`. A hard reload bypasses the cache | `breakpoint reload`, the reload button |
| `project.setAllowedOrigins` | `{ "origins": ["http://localhost:3000"] }` | `{ "origins": [ … ] }`, as stored | the window, the socket |
| `project.setLayout` | `{ "layout": "focus", "focusedPane": id }`; `focusedPane` is optional | `{ "layout", "focusedPane" }` | the window, the socket |
| `project.setZoom` | `{ "zoom": 50 }`, or `"fit"` | `{ "zoom": 50 }` | the window, the socket |
| `project.settle` | `{ "timeout": 10000 }`, optional: milliseconds, from `1` to `600000` | the state snapshot, once every pane is settled. Blocks until then; giving up is `TIMEOUT` with `details.panes`, and nothing open is `PROJECT_NOT_OPEN` | `breakpoint settle` |
| `project.state` | none | the state snapshot | `breakpoint state` |
| `shot.reveal` | none | `{ "revealed": true, "path": "/tmp/breakpoint/…/….png" }`. Shows the last screenshot copied in the app in your file manager. It takes no path, so it only shows a file the app itself wrote. `revealed` is `false` when nothing has been copied since the app started, the last in-app screenshot failed, or the file is gone. `path` is `null` in the first two cases. No command reaches it | the window, the socket |
| `shot.take` | `{ "pane": id, "path": "/abs/out.png", "max": 1280, "clipboard": true }`, each optional. No `pane` is the composite of every pane; `path` is absolute; `max` is from `320` to `16384`; `clipboard` also puts the image on the clipboard and sets the snapshot's `shot` notice, whether it was copied or failed | `{ "path", "target", "width", "height", "scale", "panes": [{ "pane", "name", "width", "height", "dpr" }] }`. `target` is `all` or the pane's id. Nothing is written to the log. The window takes one for Copy as Markdown on a console row, a finding or a pane header, whose packet names the file's path | `breakpoint shot`, the pane header's screenshot button and `⌘⇧S` with `clipboard`, Copy as Markdown |
| `sources.open` | `{ "cursor": 12 }`: the entry whose location to open | `{ "opened": true, "path": "src/App.tsx" }`. Opens the file the entry's resolved `location` names, in the open project's repo, at its line: in your editor if one can be found, otherwise with the system's default app for the file. It finds your editor from `LAUNCH_EDITOR`, then from the editors already running, then from `VISUAL` and `EDITOR`. `opened` is `false` when there is nothing to open: the entry is gone, its location did not resolve, the project has no repo, or the file is no longer there, in which case `path` still names it. No command reaches it | the window, the socket |

The state snapshot is
`{ "revision": n, "cursor": n, "project": …, "panes": { … }, "certificates": { … }, "theme": { … }, "switcher": { … }, "panel": { … }, "console": { … }, "scrollSync": { … }, "shot": … }`,
where `project` is `null` until one is opened, and otherwise carries `name`, `repoPath`,
`startUrl` — where the panes are pointed now, which a navigation moves — `allowedOrigins`,
`panes`, `layout`, `zoom` and `sessions`. Each pane has an
`id`, `name`, `width`, `height`, `dpr`, `mobile` flag, `colorScheme`, `session` and the
`preset` it was made from. `revision` counts the changes the app has announced to its
window; a script can ignore it. `cursor` is the event log position the snapshot was
taken at.
`theme` is what `app.setTheme` answers, `switcher` is what `app.setSwitcher` answers,
`panel` is what `app.setPanel` answers and `console` is what `app.clearConsole` and
`app.setPreserveLog` answer, and `scrollSync` is what `app.setScrollSync` answers; all five
are the window's, and a script can ignore them. `shot` is the last screenshot taken in
the app, or `null` before the first: `{ "id", "outcome": "copied", "path", "target" }` or
`{ "id", "outcome": "failed", "target", "message" }`. It is what the toolbar's **Copied ·
Reveal** is drawn from. It is never stored, and a script can ignore it too. The panel's arrangement, preserve-log and
scroll sync are kept with the app's settings rather than with
any project, so opening another repo never moves them. The Console's floor is held while
the app runs and never stored. No read consults it: a script's equivalent is the
`--since` it passes.

The top-level `panes` is what is observed of each pane while the app runs, keyed by pane
`id`, and empty when nothing is open. It is never stored:

```json
{
  "attachment": "attached",
  "load": "loaded",
  "geometry": "ok",
  "emulation": {
    "viewport": "applied",
    "userAgent": "applied",
    "touch": "applied",
    "colorScheme": "applied"
  },
  "degraded": [],
  "errors": 0,
  "history": { "back": true, "forward": false }
}
```

`attachment` is `pending`, `attached` or `failed`. `load` is where the pane's page got to
on the load it is on now: `pending`, `loaded` or `failed` — a navigation puts every pane
back to `pending`, because what a pane finished loading before it was pointed somewhere
else is not where it is now. `geometry` is the last check of the pane's drawn size:
`unchecked`, `ok` or `mismatch`. `emulation` is what is **actually** in force on the
page, capability by capability — `viewport`, `userAgent`, `touch` and `colorScheme`, each
`pending`, `applied` or `failed` — as opposed to what the pane declares. `degraded` holds
one `{ "cause", "message" }` per reason the pane is degraded, with `cause` `attachment`,
`console`, `geometry`, `scroll`, or the name of an emulation capability, and is empty for a healthy pane.
`errors` counts what has gone wrong with the page in this pane: uncaught exceptions,
unhandled rejections, and anything the page or the browser logged at `error` level. A
warning does not count. A page that could not be loaded counts as one error. The count
starts again when the pane's page is replaced by another — the pane was sent somewhere,
followed a link or reloaded — and on nothing else. A route change inside a single-page
app, a link that answered with no content, resizing and zooming all leave it alone.
`history` says whether the pane's own history has an entry behind it and ahead of it,
which is what `back` and `forward` step to. `panes.list` returns the same statuses joined to the
stored panes, as `{ "panes": [ { "id": …, "name": …, …, "status": { … } } ] }`.

`--wait` resolves on `load` and `geometry` alone: a pane can be `loaded`, `ok` and
degraded at the same time, and that pane is ready and says why it is degraded.

`panes.reportGeometry` is how the window reports what it measured; it answers
`PANE_NOT_FOUND` for a pane the open project does not have. It is a route like any
other, so it is reachable over the socket, but it exists for the window.

`since` must be an integer of 0 or more; anything else is `INVALID_PARAMS` from the
route and a usage error from the command, which never sends it.

`certificates` is the certificate decisions this machine holds and the certificates
waiting on you, as [Certificates](#certificates) describes. It is not a project's: a
certificate belongs to a host, so the lists are there whether or not anything is open, and
two projects on one staging server are one decision. `certificates.decide` answers a
waiting certificate and `certificates.forget` drops a stored one; both answer
`CERTIFICATE_NOT_FOUND` for a host and fingerprint they do not hold, and both return both
lists as they now stand.

`project.navigate` expands `url` itself, so every surface means the same thing by `3000`,
and answers `INVALID_PARAMS` for anything that does not expand to an `http` or `https`
URL. `ORIGIN_NOT_ALLOWED` is raised only for a call arriving over the socket; the same
call from the window is never checked against the allow-list. `project.back`,
`project.forward` and `project.reload` are held to it the same way, checked against
where each pane would land, and answer `PROJECT_NOT_OPEN` with nothing open.
`project.setAllowedOrigins` replaces the whole list, and answers `INVALID_PARAMS` if any
entry is not an `http` or `https` URL.

On the socket the exchange is one line of JSON each way. Each request or response line
is limited to 1 MiB of UTF-8, excluding the terminating newline. An oversized request
closes its connection; an oversized response causes the CLI to report `TRANSPORT_ERROR`.
Request ids are limited to 1 KiB of JSON-encoded UTF-8, including quotes and escapes,
so log responses can reserve enough space for the envelope. A larger id is rejected
with `INVALID_REQUEST` and the unaddressed response id `"0"`.

For example:

```json
{ "id": "1", "route": "project.open", "params": { "path": "/Users/you/code/shop" } }
{ "id": "1", "ok": true, "data": { "revision": 1, "cursor": 0, "project": { "name": "shop", … } } }
```

and a failure carries the code instead:

```json
{ "id": "1", "ok": false, "error": { "code": "UNKNOWN_ROUTE", "message": "no route named nope.nope" } }
```

`--json` prints the `data` object alone — never the envelope around it.

## Using it from an agent

The socket lives in Breakpoint's own data directory with owner-only permissions, and it
is on by default — there is no configuration step and no first command that fails.

`breakpoint agent-guide` prints this loop for an agent to read; the
[agent guide](/docs/agent-guide/) page shows the same text. The shape a harness wants is already here: `breakpoint . --wait --json` to know the app
is ready and see what the developer is looking at, take `cursor` from that payload, do
the work, `breakpoint settle --json` to let the page stop moving, then
`breakpoint changes --since <cursor> --json` to learn whether it fixed
anything and where the page went, or `breakpoint logs --since <cursor> --json` for
everything. `breakpoint check --json` answers whether the layout is broken at any width,
and exits `1` until it is not. `breakpoint assert-clean --since <cursor>` is the single
"done?" gate: `0` only with no finding, and no error or failed request since the cursor. What the log carries grows with
each phase — the console, network and layout producers arrive with the features that
observe them — and the cursor it is read by does not change.
