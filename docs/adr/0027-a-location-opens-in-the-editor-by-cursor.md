# A location opens in the developer's editor, named by the entry's cursor

Status: proposed. #78 left this open ("the system's default handler, a configured editor
command, a URL scheme, something else") and was dispatched to an agent before it was
decided. This is the agent's answer, chosen to be cheap to change; confirm or replace it.

User story 11 wants a location that "gets to the file rather than to a string about the
file". Reaching a file means reaching a line in it, and only an editor knows how to be at a
line. The candidates:

- **The system's default handler** (`shell.openPath`). Opens the file, never at the line,
  and for a `.ts` file on many machines opens something that is not the developer's editor.
- **A URL scheme** (`vscode://file/…:12:5`). At the line, but one editor's scheme. Each
  editor has its own or none, so this is an editor table under another name.
- **A configured command.** Exact, and a setting every developer has to fill in before the
  feature does anything.
- **`launch-editor`**, the package behind Vite's error overlay and Vue's devtools. It takes
  `LAUNCH_EDITOR` when it is set, otherwise finds the known editor that is already running,
  otherwise `VISUAL` and `EDITOR`, and knows each editor's line-and-column arguments.

`launch-editor`, falling back to the system's default handler when it finds no editor or
the one it starts fails. It works with no setup for the common case, where the developer's
editor is open on the repo they are debugging, and `LAUNCH_EDITOR` is already the knob
Vite users know. The fallback means a click always does something: the right file at the
wrong line is still the file.

The route is `sources.open { cursor }`, not `{ path, line }`. It opens only what the log
says happened — a location resolved into the open project's repo ([ADR-0020]) — so a socket
caller cannot use it to open arbitrary files, and the path never round-trips through a
surface. An unresolved location, a repo-less project ([ADR-0015]) or a file since deleted
answers `opened: false` rather than an error, the same way `panes.expand` answers "no
longer live".

## Consequences

A configured editor command, if wanted later, is the `specifiedEditor` argument
`launch-editor` already takes, and an app setting beside the theme. Nothing about the route
changes.

Finding a running editor reads the process list, which blocks the main process for the
length of one `ps`. That is once per click, not per entry.

A terminal editor named only by `EDITOR` has no terminal to draw in from a GUI app. That
case falls back to the default handler when the editor exits, and `LAUNCH_EDITOR` is the
fix.

Like `panes.expand` and `panes.openDevTools`, `sources.open` has no CLI command
([ADR-0025]); an agent has the path from `breakpoint logs` and an editor of its own.
