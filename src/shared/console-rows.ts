import { indexAtOrAfter, type ConsoleEntry } from './console-feed'
import { MAX_EXPANSION_DEPTH, type ObjectProperty } from './console'
import type { ConsoleLevel, SourceLocation } from './event-log'
import type { Pane } from './project'

/**
 * What one console row shows, worked out from an entry ([ADR-0024]): level, pane, time,
 * message and location as columns, the message one line. Pure, so the mapping is tested
 * without a window, and cheap, because the view maps only the rows it draws.
 */

/**
 * The height of every row, in CSS pixels: the prototype's `--bp-row-sm`, "console row".
 * A number here because the virtualiser places rows by arithmetic before any stylesheet
 * is read; `console-rows.test.ts` holds it to both stylesheets.
 */
export const CONSOLE_ROW_HEIGHT = 22

/**
 * The height a row is drawn at. The same for every row, whatever its message says or how
 * long it is: the message is clamped to one line, so no row is ever measured, and placing
 * the ten-thousandth row costs a multiplication ([ADR-0024]).
 */
export function consoleRowHeight(): number {
  return CONSOLE_ROW_HEIGHT
}

/**
 * The pane a row came from, as its badge draws it. `color` is the pane's position in the
 * palette — the same one its header's tab uses — or `null` for a pane no longer in the
 * project: its entries outlive it, but a colour now belongs to whichever pane holds it.
 */
export interface ConsolePaneBadge {
  id: string
  label: string
  color: number | null
}

export interface ConsoleRow {
  /** The entry's cursor: unique, and stable while the row is retained. */
  key: number
  level: ConsoleLevel
  pane: ConsolePaneBadge
  /** Local wall-clock time, to the millisecond: `14:02:11.004`. */
  time: string
  /** One line's worth: what the entry says, with its line breaks folded to spaces. */
  message: string
  /** Where it happened, as `file:line:column`, or `null` when nothing says. */
  location: string | null
  /** The full location, for a tooltip: the repo path or the script's URL. */
  locationTitle: string | null
}

/** The panes of the open project, by id, as a row needs them. */
export type ConsolePanes = ReadonlyMap<string, { name: string; index: number }>

export function consolePanes(panes: readonly Pane[]): ConsolePanes {
  return new Map(panes.map((pane, index) => [pane.id, { name: pane.name, index }]))
}

export function consoleRow(entry: ConsoleEntry, panes: ConsolePanes): ConsoleRow {
  const id = entry.pane ?? ''
  const known = panes.get(id)
  const location = entry.location
  return {
    key: entry.cursor,
    level: entryLevel(entry),
    pane: known ? { id, label: known.name, color: known.index } : { id, label: id, color: null },
    time: formatTime(entry.time),
    message: oneLine(entry.text),
    location: rowLocation(entry),
    locationTitle: location
      ? (location.path ?? location.url)
      : entry.type === 'console.message'
        ? entry.url
        : null
  }
}

/**
 * Resolved, the repo-relative path, which is the file a developer would open ([ADR-0020]).
 * Not resolved, the last segment of the script's URL, which is as much as fits.
 */
function formatLocation(location: SourceLocation): string {
  const file = location.path ?? lastSegment(location.url)
  return `${file}:${location.line}:${location.column}`
}

function lastSegment(url: string): string {
  let path = url
  try {
    path = new URL(url).pathname
  } catch {
    // Not a URL a browser would parse; the text itself is the best there is.
  }
  const segment = path.split('/').filter(Boolean).at(-1)
  return segment ?? url
}

/**
 * Line breaks as spaces, so a clamped message shows its first words rather than its first
 * line alone, and an empty first line never draws an empty row.
 */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim()
}

export function formatTime(time: number): string {
  const date = new Date(time)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(
    date.getMilliseconds()
  ).padStart(3, '0')}`
}

/**
 * Collapsing ([ADR-0023]): the same message from several panes is one row carrying each of
 * their pane badges. A property of this view and never of the log — the window collapses
 * continuously over the entries it retains, while `log.read` collapses within one response
 * only — so the two may disagree about how many rows there are while agreeing exactly about
 * what happened.
 */

/**
 * What makes two entries the same message: everything an entry says except when, where in
 * the log, and which pane. Location is in it, so one row is one line of code; the stack is
 * not, because expanding the row is how a reader checks the copies really are identical.
 */
export function collapseKey(entry: ConsoleEntry): string {
  const location = entry.location
  const at = location ? [location.path ?? location.url, location.line, location.column] : null
  return entry.type === 'console.message'
    ? JSON.stringify([entry.type, entry.level, entry.source, entry.text, entry.args, entry.url, at])
    : JSON.stringify([entry.type, entry.rejection, entry.text, entry.error, at])
}

/**
 * Entries that collapse into one row, in cursor order, at most one from each pane: a pane
 * saying something twice said it twice, and the second time is a row of its own. The row
 * sits where its first entry arrived.
 */
export interface ConsoleGroup {
  /** The first entry's cursor, which places the row. */
  readonly cursor: number
  readonly entries: readonly ConsoleEntry[]
}

/**
 * The retained entries, collapsed. A pane's `n`th entry with a key joins the `n`th row with
 * that key, so a matching entry arriving later joins the row that is waiting for its pane
 * rather than starting another, and three panes reloading into the same error twice read
 * as two rows of three, however their entries interleave. Linear in the entries.
 */
export function collapseConsole(entries: readonly ConsoleEntry[]): ConsoleGroup[] {
  const groups: { cursor: number; entries: ConsoleEntry[] }[] = []
  /** Per key, its rows in order, and per pane how many of them that pane is already in. */
  const byKey = new Map<string, { rows: ConsoleEntry[][]; seen: Map<string | null, number> }>()
  for (const entry of entries) {
    const key = collapseKey(entry)
    let known = byKey.get(key)
    if (!known) {
      known = { rows: [], seen: new Map() }
      byKey.set(key, known)
    }
    const n = known.seen.get(entry.pane) ?? 0
    known.seen.set(entry.pane, n + 1)
    const row = known.rows[n]
    if (row) {
      row.push(entry)
    } else {
      const fresh = [entry]
      known.rows.push(fresh)
      groups.push({ cursor: entry.cursor, entries: fresh })
    }
  }
  return groups
}

/**
 * Filters ([#76]): by pane, level and text, so a failure that happens at one width can be
 * isolated. A filter is a property of this window's view and nothing else: it changes no
 * entry, no count and nothing another surface reads.
 *
 * Applied to the entries before they collapse, so a collapsed row carries only the badges
 * of panes still in view and is placed where its first entry in view arrived.
 */
export interface ConsoleFilter {
  /** The panes in view, by id, or `null` for every pane, including ones since removed. */
  readonly panes: ReadonlySet<string> | null
  /** The levels in view, or `null` for every level. */
  readonly levels: ReadonlySet<ConsoleLevel> | null
  /** Text the message must contain, ignoring case; empty matches everything. */
  readonly text: string
}

export const NO_CONSOLE_FILTER: ConsoleFilter = Object.freeze({
  panes: null,
  levels: null,
  text: ''
})

/** Whether a filter narrows anything, which is when clearing it has something to do. */
export function isFiltering(filter: ConsoleFilter): boolean {
  return filter.panes !== null || filter.levels !== null || filter.text.trim() !== ''
}

/** The level an entry is drawn at: an uncaught exception is an error. */
export function entryLevel(entry: ConsoleEntry): ConsoleLevel {
  return entry.type === 'console.message' ? entry.level : 'error'
}

export function matchesPane(entry: ConsoleEntry, panes: ConsoleFilter['panes']): boolean {
  return panes === null || panes.has(entry.pane ?? '')
}

export function matchesLevel(entry: ConsoleEntry, levels: ConsoleFilter['levels']): boolean {
  return levels === null || levels.has(entryLevel(entry))
}

/**
 * Whether the message contains the text, ignoring case and surrounding space. Matched
 * against the message as a person reads it, all of it, not the one line a row clamps it to.
 */
export function matchesText(entry: ConsoleEntry, text: string): boolean {
  const needle = text.trim().toLowerCase()
  return needle === '' || entry.text.toLowerCase().includes(needle)
}

export function matchesFilter(entry: ConsoleEntry, filter: ConsoleFilter): boolean {
  return (
    matchesPane(entry, filter.panes) &&
    matchesLevel(entry, filter.levels) &&
    matchesText(entry, filter.text)
  )
}

/** The entries in view, in cursor order. The same array when nothing is filtered. */
export function filterConsole(
  entries: readonly ConsoleEntry[],
  filter: ConsoleFilter
): readonly ConsoleEntry[] {
  if (!isFiltering(filter)) return entries
  return entries.filter((entry) => matchesFilter(entry, filter))
}

/**
 * A set with one value added or taken away, where `null` means everything: taking one
 * value from everything leaves the rest of `all`, and a set back to everything is `null`
 * again, so the filter that shows all is always the same filter.
 */
export function toggleInSet<T>(
  current: ReadonlySet<T> | null,
  value: T,
  all: readonly T[]
): ReadonlySet<T> | null {
  const next = new Set(current ?? all)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return all.every((item) => next.has(item)) && next.size === all.length ? null : next
}

/** A collapsed row: its first entry's columns, and every pane it carries. */
export interface ConsoleGroupRow extends ConsoleRow {
  /** One per entry, in the panes' project order; a pane no longer in it goes last. */
  badges: ConsolePaneBadge[]
}

export function consoleGroupRow(group: ConsoleGroup, panes: ConsolePanes): ConsoleGroupRow {
  const row = consoleRow(group.entries[0], panes)
  const badges = group.entries
    .map((entry) => consoleRow(entry, panes).pane)
    .sort((a, b) => (a.color ?? Infinity) - (b.color ?? Infinity))
  return { ...row, badges }
}

/**
 * Badges a row draws before the rest become a count, as the prototype draws them: two fit
 * the column at any pane name, and a third would be clipped into a lie about which panes.
 */
export const CONSOLE_BADGES_SHOWN = 2

export function shownBadges(badges: readonly ConsolePaneBadge[]): {
  shown: readonly ConsolePaneBadge[]
  more: readonly ConsolePaneBadge[]
} {
  if (badges.length <= CONSOLE_BADGES_SHOWN) return { shown: badges, more: [] }
  return { shown: badges.slice(0, CONSOLE_BADGES_SHOWN), more: badges.slice(CONSOLE_BADGES_SHOWN) }
}

/**
 * Opening a row ([#78]): what a row clamps, laid out as more lines beneath it, every one
 * of them the row's height, so opening a row adds lines rather than measuring one
 * ([ADR-0024]). An opened row shows, in order: the rest of its message, wrapped; the
 * objects it logged, each expandable into its properties and those into theirs. A row
 * carrying several panes lists each entry followed by its own objects.
 *
 * ASCII uses the monospaced character width; fallback glyphs use font advances.
 * Neither requires measuring rows in the DOM.
 */

/** What the view measured, once per resize, that wrapping needs. All CSS pixels. */
export interface ConsoleMetrics {
  /** The width of one character of the message's monospaced font. */
  readonly char: number
  readonly measure: (text: string) => number
  /** The message column's width on a line with no location: every line beneath a row. */
  readonly message: number
  /** The widest a location may be drawn, which is a share of the row. */
  readonly locationMax: number
  /** The gap between a row's columns. */
  readonly gap: number
}

export function rowMessageWidth(location: string | null, metrics: ConsoleMetrics): number {
  if (location === null) return metrics.message
  const taken = Math.min(metrics.measure(location), metrics.locationMax) + metrics.gap
  return Math.max(0, metrics.message - taken)
}

/** A tab as the console draws one, so a column count is a character count. */
const TAB = '  '
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const printableAscii = /^[ -~]*$/

interface WrapOptions {
  text: string
  first: number
  rest?: number
  char: number
  measure: ConsoleMetrics['measure']
}

export function wrapText({ text, first, rest = first, char, measure }: WrapOptions): string[] {
  const lines: string[] = []
  for (const paragraph of text.replace(/\t/g, TAB).split(/\r\n|\r|\n/)) {
    if (!printableAscii.test(paragraph)) {
      const units = Array.from(graphemes.segment(paragraph), ({ segment }) => ({
        segment,
        width: printableAscii.test(segment) ? char : measure(segment)
      }))
      for (let start = 0; start < units.length;) {
        const width = lines.length === 0 ? first : rest
        let used = 0
        let end = start
        let space = -1
        while (end < units.length) {
          const unit = units[end]
          if (unit.segment === ' ' && end > start) space = end
          if (end > start && used + unit.width > width) break
          used += unit.width
          end++
        }
        const trimSpace = end < units.length && space > start
        const cut = trimSpace ? space : end
        lines.push(
          units
            .slice(start, cut)
            .map((unit) => unit.segment)
            .join('')
        )
        start = trimSpace ? cut + 1 : cut
      }
      continue
    }
    let remaining = paragraph
    do {
      const width = Math.max(1, Math.floor((lines.length === 0 ? first : rest) / char))
      if (remaining.length <= width) {
        lines.push(remaining)
        break
      }
      const space = remaining.lastIndexOf(' ', width)
      const cut = space > 0 ? space : width
      lines.push(remaining.slice(0, cut))
      remaining = remaining.slice(space > 0 ? cut + 1 : cut)
    } while (remaining.length > 0)
  }
  return lines
}

/**
 * An entry's message laid out as an opened row draws it: the first line in the row, the
 * rest beneath it. Cached per entry and widths, since an entry never changes and the list
 * is laid out again with every batch that arrives.
 */
function messageLines({
  entry,
  location,
  metrics
}: {
  entry: ConsoleEntry
  location: string | null
  metrics: ConsoleMetrics | null
}): readonly string[] {
  const cached = wrapped.get(entry)
  if (cached && cached.metrics === metrics && cached.location === location) return cached.lines
  const lines = metrics
    ? wrapText({
        text: entry.text,
        first: rowMessageWidth(location, metrics),
        rest: metrics.message,
        char: metrics.char,
        measure: metrics.measure
      })
    : entry.text.replace(/\t/g, TAB).split(/\r\n|\r|\n/)
  wrapped.set(entry, { metrics, location, lines })
  return lines
}

const wrapped = new WeakMap<
  ConsoleEntry,
  { metrics: ConsoleMetrics | null; location: string | null; lines: readonly string[] }
>()

/**
 * An object an opened row can read: one of an entry's arguments, or a property
 * reached from one by `path`. Expanding it asks `panes.expand` while the page that logged
 * it lives, and says so once it has gone ([ADR-0021]).
 */
export interface ObjectNode {
  /** The cursor of the entry that logged it. */
  readonly entry: number
  readonly arg: number
  readonly path: readonly string[]
}

/** One key per node, so the reader's open nodes and their answers can be looked up. */
export function objectKey(node: ObjectNode): string {
  return JSON.stringify([node.entry, node.arg, ...node.path])
}

/** What expanding an object has answered so far. */
export type ObjectState =
  | { readonly status: 'loading' }
  | { readonly status: 'gone' }
  | { readonly status: 'failed'; readonly message: string }
  | {
      readonly status: 'live'
      readonly properties: readonly ObjectProperty[]
      readonly truncated: boolean
    }

/** The objects the reader has opened, and what each answered, by `objectKey`. */
export interface ObjectTree {
  readonly open: ReadonlySet<string>
  readonly states: ReadonlyMap<string, ObjectState>
}

export const NO_OBJECTS: ObjectTree = Object.freeze({
  open: new Set<string>(),
  states: new Map<string, ObjectState>()
})

/** How the list is laid out beyond which rows are open. */
export interface ConsoleLayout {
  /** Every row shows its whole message, wrapped, without being opened. */
  readonly wrap: boolean
  readonly metrics: ConsoleMetrics | null
  readonly objects: ObjectTree
}

export const CLAMPED_LAYOUT: ConsoleLayout = Object.freeze({
  wrap: false,
  metrics: null,
  objects: NO_OBJECTS
})

/** Why an object line beneath a row is a note rather than a value. */
export type ObjectNote = 'loading' | 'gone' | 'failed' | 'empty' | 'truncated'

/**
 * One line of the list, which the virtualiser places at a fixed height: a row, or one of
 * an opened row's lines beneath it. `cursor` is the row's, for every line of it, so
 * lines are in cursor order whatever an opened row carries.
 */
export type ConsoleLine =
  | {
      readonly kind: 'group'
      readonly key: string
      readonly cursor: number
      readonly group: ConsoleGroup
      /**
       * The first line of the whole message when the row shows all of it, wrapped, with
       * the rest beneath it; `null` when the row is clamped to one line.
       */
      readonly head: string | null
    }
  | {
      readonly kind: 'entry'
      readonly key: string
      readonly cursor: number
      readonly entry: ConsoleEntry
    }
  | {
      /** One line of a wrapped message, after its first. */
      readonly kind: 'text'
      readonly key: string
      readonly cursor: number
      readonly level: ConsoleLevel
      readonly text: string
    }
  | {
      /** A logged object, or one of its properties, which may be opened in turn. */
      readonly kind: 'object'
      readonly key: string
      readonly cursor: number
      readonly node: ObjectNode
      readonly depth: number
      /** The property's name; `null` for an argument itself. */
      readonly name: string | null
      readonly value: string
      readonly expandable: boolean
      readonly open: boolean
    }
  | {
      readonly kind: 'note'
      readonly key: string
      readonly cursor: number
      readonly depth: number
      readonly note: ObjectNote
      /** What failed, for a `failed` note. */
      readonly text: string | null
    }

/** The objects an entry logged, as an opened row lists them: each argument that was one. */
export function loggedObjects(entry: ConsoleEntry): { node: ObjectNode; value: string }[] {
  return entry.objects.map((arg) => ({
    node: { entry: entry.cursor, arg, path: [] },
    value: entry.type === 'console.message' ? (entry.args[arg] ?? '') : (entry.error ?? 'thrown')
  }))
}

/** Whether a row has anything more to show, opened, than it shows clamped. */
export function isOpenable(group: ConsoleGroup, layout: ConsoleLayout = CLAMPED_LAYOUT): boolean {
  const [entry] = group.entries
  return (
    group.entries.length > 1 ||
    entry.objects.length > 0 ||
    messageLines({ entry, location: rowLocation(entry), metrics: layout.metrics }).length > 1
  )
}

/**
 * Whether a row is open, given the cursors the reader opened. Any of its entries counts,
 * so a row whose first entry was evicted stays open.
 */
export function isExpanded(group: ConsoleGroup, expanded: ReadonlySet<number>): boolean {
  return group.entries.some((entry) => expanded.has(entry.cursor))
}

/** The location a row draws, which is what its message column gives up width to. */
function rowLocation(entry: ConsoleEntry): string | null {
  const location = entry.location
  if (location) return formatLocation(location)
  return entry.type === 'console.message' && entry.url ? lastSegment(entry.url) : null
}

export function consoleLines({
  groups,
  expanded,
  layout = CLAMPED_LAYOUT
}: {
  groups: readonly ConsoleGroup[]
  expanded: ReadonlySet<number>
  layout?: ConsoleLayout
}): ConsoleLine[] {
  const lines: ConsoleLine[] = []
  for (const group of groups) {
    const open = expanded.size > 0 && isExpanded(group, expanded)
    const [entry] = group.entries
    const message =
      open || layout.wrap
        ? messageLines({ entry, location: rowLocation(entry), metrics: layout.metrics })
        : null
    const full = message !== null && message.length > 1
    lines.push({
      kind: 'group',
      key: `g${group.cursor}`,
      cursor: group.cursor,
      group,
      head: full ? message[0] : null
    })
    if (full) {
      const level = entryLevel(entry)
      for (let index = 1; index < message.length; index++) {
        lines.push({
          kind: 'text',
          key: `t${group.cursor}:${index}`,
          cursor: group.cursor,
          level,
          text: message[index]
        })
      }
    }
    if (!open) continue
    for (const each of group.entries) {
      if (group.entries.length > 1) {
        lines.push({ kind: 'entry', key: `e${each.cursor}`, cursor: group.cursor, entry: each })
      }
      for (const { node, value } of loggedObjects(each)) {
        objectLines({
          lines,
          cursor: group.cursor,
          node,
          value,
          expandable: true,
          objects: layout.objects
        })
      }
    }
  }
  return lines
}

/** An object's line, and while it is open, what expanding it has answered beneath it. */
function objectLines({
  lines,
  cursor,
  node,
  value,
  expandable: hasChildren,
  objects,
  occurrence = 0
}: {
  lines: ConsoleLine[]
  cursor: number
  node: ObjectNode
  value: string
  expandable: boolean
  objects: ObjectTree
  occurrence?: number
}): void {
  const key = objectKey(node)
  const depth = node.path.length
  const name = node.path.at(-1) ?? null
  const lineKey = hasChildren ? `o${key}` : `l${key}:${occurrence}`
  const expandable = hasChildren && depth <= MAX_EXPANSION_DEPTH
  const open = expandable && objects.open.has(key)
  lines.push({ kind: 'object', key: lineKey, cursor, node, depth, name, value, expandable, open })
  if (!open) return
  const state = objects.states.get(key) ?? { status: 'loading' }
  const note = (kind: ObjectNote, text: string | null = null): void => {
    lines.push({ kind: 'note', key: `n${kind}${key}`, cursor, depth: depth + 1, note: kind, text })
  }
  switch (state.status) {
    case 'loading':
    case 'gone':
      note(state.status)
      return
    case 'failed':
      note('failed', state.message)
      return
    case 'live': {
      if (state.properties.length === 0) note('empty')
      // Distinct symbol keys can have the same display name. They are leaves, not addressable paths.
      const leaves = new Map<string, number>()
      for (const property of state.properties) {
        const occurrence = leaves.get(property.name) ?? 0
        if (!property.expandable) leaves.set(property.name, occurrence + 1)
        objectLines({
          lines,
          cursor,
          node: { ...node, path: [...node.path, property.name] },
          value: property.value,
          expandable: property.expandable,
          objects,
          occurrence
        })
      }
      if (state.truncated) note('truncated')
    }
  }
}

/**
 * What the list needs of any line it places, whatever drew it: a key that is stable while
 * the line is retained, and the log position that orders it among the others.
 */
export interface PlacedLine {
  readonly key: string
  readonly cursor: number
}

/**
 * Where a reader scrolled up is reading: the line at the top of the viewport, and how far
 * into it. Held by key and its row's cursor rather than by index, because evictions move
 * every index under it.
 */
export interface ConsoleAnchor {
  key: string
  cursor: number
  offset: number
}

/** The anchor at a scroll position, or `null` with nothing to anchor to. */
export function anchorAt(lines: readonly PlacedLine[], scrollTop: number): ConsoleAnchor | null {
  if (lines.length === 0) return null
  const index = Math.min(lines.length - 1, Math.max(0, Math.floor(scrollTop / CONSOLE_ROW_HEIGHT)))
  const line = lines[index]
  return { key: line.key, cursor: line.cursor, offset: scrollTop - index * CONSOLE_ROW_HEIGHT }
}

/**
 * Whether a scroll position is at the bottom, which is where the list follows new entries.
 * Within half a row, so a fractional scroll position from a zoomed window still counts.
 */
export function isAtBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollTop >= scrollHeight - clientHeight - CONSOLE_ROW_HEIGHT / 2
}

/**
 * Where the list should be scrolled to once its lines change. Pinned, or with nothing to
 * hold, the bottom. Otherwise wherever the anchored line now is, so entries arriving below
 * move nothing and entries evicted above move the scroll position by exactly their lines.
 * A line that is gone holds the first row after where it was.
 */
export function scrollTarget(
  lines: readonly PlacedLine[],
  anchor: ConsoleAnchor | null,
  viewport: number
): number {
  if (!anchor) return Math.max(0, lines.length * CONSOLE_ROW_HEIGHT - viewport)
  const first = indexAtOrAfter(lines, anchor.cursor)
  for (let index = first; index < lines.length && lines[index].cursor === anchor.cursor; index++) {
    if (lines[index].key === anchor.key) return index * CONSOLE_ROW_HEIGHT + anchor.offset
  }
  return first * CONSOLE_ROW_HEIGHT
}
