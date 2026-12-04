import type { CertificateTrustReason } from './certificates'
import type { EmulationCapability, EmulationChanges } from './emulation'
import type { FollowRefusal, WindowRefusal } from './following'
import type { FindingKind } from './layout-check'
import type { Size, Step } from './panes'
import type { Layout, Zoom } from './project'
import {
  jsonByteLength,
  MAX_FRAME_BYTES,
  MAX_REQUEST_ID_BYTES,
  type WireErrorCode
} from './protocol'

/**
 * The event log: one append-only record of everything Breakpoint observes, with one
 * monotonic cursor ([ADR-0006]).
 *
 * Entries are ring-buffered per pane, so a noisy pane cannot push every other pane's
 * history out of the log. That evicts positions out of the middle of a globally ordered
 * sequence, which is the tension the ADR settles: cursor positions are ordered but not
 * contiguous, and a read whose start was evicted says so rather than coming back short
 * and letting the reader conclude the app was quiet.
 *
 * No I/O or Electron; the clock can be supplied by the caller. The main
 * process owns the one instance; the CLI and the renderer import the types.
 */

/** PRD 8.6. The app's own entries are a ring of the same size, keyed by no pane. */
export const ENTRIES_PER_PANE = 10_000

export const ENTRIES_PER_READ = 1_000
// Reserve the largest accepted id plus the success envelope around the payload.
export const MAX_LOG_READ_BYTES = MAX_FRAME_BYTES - MAX_REQUEST_ID_BYTES - 64
export const MAX_ENTRY_TEXT_BYTES = 16 * 1024

/**
 * What an entry says. One kind per producer, and a kind arrives with the ticket that
 * produces it — navigation and emulation are the next ones, and the console's kinds are
 * Phase 2.
 */
export type EntryBody = ProjectEntryBody | PaneEntryBody

/** The app's own: untagged, because no one pane produced them. */
export type ProjectEntryBody =
  | {
      readonly type: 'project.openFailed'
      /** As the caller asked for it: canonicalising the path is one of the things that fails. */
      readonly path: string
      /** The same stable code the route call failed with, so both surfaces branch alike. */
      readonly code: WireErrorCode
      readonly message: string
    }
  /** How the panes are arranged, and which one Focus now draws at 100%. */
  | {
      readonly type: 'project.layoutChanged'
      readonly layout: Layout
      readonly focusedPane: string | null
    }
  /** The zoom control's value, which may be Fit ([ADR-0009]). */
  | { readonly type: 'project.zoomChanged'; readonly zoom: Zoom }
  /**
   * Every pane was pointed at one URL, as expanded. Untagged: no one pane produced it,
   * and each pane's own load follows as `pane.loaded` or `pane.loadFailed`.
   */
  | { readonly type: 'project.navigated'; readonly url: string }
  /**
   * Navigation from the CLI was refused: the target is outside the project's allowed
   * origins and no pane moved ([ADR-0013]).
   */
  | { readonly type: 'project.navigationRefused'; readonly url: string }
  /**
   * Every pane that could took one step through its own history, or reloaded. Untagged
   * like a navigation; each pane's own load follows as `pane.loaded` or `pane.loadFailed`,
   * and a pane with nowhere to step writes nothing.
   */
  | { readonly type: 'project.stepped'; readonly step: Step }
  /**
   * A pane took itself somewhere — a link, a redirect, a script setting `location`, a new
   * window opened in place, an in-page route change, a step through its own history — and
   * every other pane that could was sent after it (following, [ADR-0029]). Untagged like a
   * navigation, naming the pane that led; each pane's own load follows as `pane.loaded` or
   * `pane.loadFailed`, and a pane that did not follow says so in `pane.notFollowed`.
   * `inPage` is true when the leader changed its URL without loading a document, and
   * `offset` is how far it stepped through its own history, or null when it did not.
   */
  | {
      readonly type: 'project.led'
      readonly leader: string
      readonly url: string
      readonly inPage: boolean
      readonly offset: number | null
    }
  /** The origins automation may navigate to were replaced, as now stored. */
  | { readonly type: 'project.originsChanged'; readonly origins: readonly string[] }
  /**
   * A certificate Chromium would not verify was accepted, and `reason` says what
   * accepted it ([ADR-0012]). Written once per host and fingerprint per run: the same
   * page reloaded meets the same certificate again, and saying so every time would bury
   * the decision that mattered.
   */
  | {
      readonly type: 'certificate.trusted'
      readonly host: string
      readonly fingerprint: string
      readonly error: string
      readonly reason: CertificateTrustReason
    }
  /**
   * A certificate is waiting on the developer, and every pane that met it is held until
   * they answer. Untagged: the question is about a host, not about a pane, however many
   * panes are waiting on it.
   */
  | {
      readonly type: 'certificate.prompted'
      readonly host: string
      readonly fingerprint: string
      readonly error: string
      /** The URL whose load is waiting. */
      readonly url: string
    }
  /** The developer refused a certificate. Nothing is stored, so the next one asks again. */
  | {
      readonly type: 'certificate.refused'
      readonly host: string
      readonly fingerprint: string
      readonly error: string
    }
  /** A stored decision was dropped from settings, so that certificate prompts again. */
  | {
      readonly type: 'certificate.forgotten'
      readonly host: string
      readonly fingerprint: string
    }

/**
 * A pane's lifecycle, tagged with the pane. The log's first pane-tagged producer: a
 * guest created for the pane, its attachment made or refused, its page loaded or not,
 * its host-side geometry check failing and recovering, and the guest going away.
 */
export type PaneEntryBody =
  /** The pane was declared: added to the project, from a preset or at a size given. */
  | {
      readonly type: 'pane.added'
      readonly width: number
      readonly height: number
      /** The preset it was resolved from, or `null` for a size the developer typed. */
      readonly preset: string | null
    }
  /** The pane was taken out of the project. Its guest going is `pane.destroyed`. */
  | { readonly type: 'pane.removed' }
  /** The pane's declared size changed, by exact dimensions or by rotation. */
  | { readonly type: 'pane.resized'; readonly width: number; readonly height: number }
  | { readonly type: 'pane.created'; readonly url: string }
  | { readonly type: 'pane.attached'; readonly attempt: number }
  | {
      readonly type: 'pane.attachFailed'
      readonly attempt: number
      /** Whether one more attempt follows the next load. The second failure is final. */
      readonly retrying: boolean
      readonly message: string
    }
  /** A live attachment ended while its pane remained. */
  | { readonly type: 'pane.detached'; readonly reason: string }
  /**
   * The attachment was made but console capture could not be enabled on it, so the pane
   * hears nothing. Degraded rather than quiet: a pane that silently reports nothing is the
   * one outcome worse than a visible failure ([ADR-0019]).
   */
  | { readonly type: 'pane.consoleFailed'; readonly message: string }
  /**
   * Scroll sync's script could not be installed, or never reported installing on the page,
   * so the pane neither leads nor follows a scroll (#96). Degraded rather than silently
   * unsynced. Written when it starts failing or fails differently.
   */
  | { readonly type: 'pane.scrollFailed'; readonly message: string }
  /** The scroll script reported installing on a pane degraded for want of it. */
  | { readonly type: 'pane.scrollRecovered' }
  | { readonly type: 'pane.loaded'; readonly url: string }
  /**
   * The pane stayed where it was when `leader` led to `url`: it was held on a certificate
   * decision, or its page had failed to load ([ADR-0029]).
   */
  | {
      readonly type: 'pane.notFollowed'
      readonly leader: string
      readonly url: string
      readonly reason: FollowRefusal
    }
  /**
   * The pane's page asked for a new window, `target=_blank` or `window.open`, and none
   * opened (N6) and the pane did not move: it had no user gesture, it was not for a web
   * page, or the pane had no attachment to tell.
   */
  | { readonly type: 'pane.windowDenied'; readonly url: string; readonly reason: WindowRefusal }
  | {
      readonly type: 'pane.loadFailed'
      readonly url: string
      /** Chromium's net error code, negative, as `did-fail-load` reports it. */
      readonly code: number
      readonly message: string
    }
  | {
      readonly type: 'pane.geometryMismatch'
      /** Screen pixels: declared size times the canvas zoom. */
      readonly expected: Readonly<Size>
      /** Screen pixels: the rendered box of the frame the pane's guest is drawn into. */
      readonly measured: Readonly<Size>
      readonly message: string
    }
  | { readonly type: 'pane.geometryMatched' }
  /** The pane's declared emulation was changed through `panes.setEmulation`: the new values. */
  | { readonly type: 'pane.emulationChanged'; readonly changes: Readonly<EmulationChanges> }
  /**
   * One override was refused, so that capability is not in force. Written when it starts
   * failing or fails differently, not on every reapply that fails the same way.
   */
  | {
      readonly type: 'pane.emulationFailed'
      readonly capability: EmulationCapability
      readonly message: string
    }
  | { readonly type: 'pane.emulationRecovered'; readonly capability: EmulationCapability }
  | { readonly type: 'pane.destroyed' }
  | LayoutEntryBody
  | ConsoleEntryBody

/**
 * What a layout check run changed in a pane (#111), worked out against that pane's
 * previous run: a finding that is new, and one that is gone. Written by the run, never by
 * a page loading, so `changes --since` reports what the last check saw. `locator` is built
 * from the page's own ids and classes, so it is untrusted text.
 */
export type LayoutEntryBody =
  | {
      readonly type: 'layout.found'
      readonly id: string
      readonly kind: FindingKind
      readonly locator: string
      /** Present, and true, when `locator` was cut for display and ends in `…`. */
      readonly locatorTruncated?: true
      /** CSS px, rounded. */
      readonly overflow: number
      readonly message: string
    }
  | {
      readonly type: 'layout.resolved'
      readonly id: string
      readonly kind: FindingKind
      readonly locator: string
      readonly locatorTruncated?: true
    }

/**
 * What a pane's page said, or what the browser said about it, over the attachment
 * ([ADR-0019]). Two kinds because an exception has a stack and a thrown value where a
 * message has arguments. Both carry only what stays true ([ADR-0021]): text, a preview
 * per argument, a location and a trimmed stack, never a handle.
 */
export type ConsoleEntryBody =
  | {
      readonly type: 'console.message'
      readonly level: ConsoleLevel
      /** `console` for the page's own calls; otherwise the kind of browser message it is. */
      readonly source: ConsoleSource
      /** The message as a person reads it, format specifiers applied. */
      readonly text: string
      /** One static preview per argument, in order. Empty for a browser message. */
      readonly args: readonly string[]
      /**
       * The indices of the arguments that were objects, in order: the ones `panes.expand`
       * can be asked about while the page that logged them lives. True for good, which is
       * why it is kept where the object itself is not ([ADR-0021]).
       */
      readonly objects: readonly number[]
      /** What a browser message is about, such as the resource that failed; else `null`. */
      readonly url: string | null
      readonly location: SourceLocation | null
      readonly stack: readonly StackFrame[]
    }
  | {
      readonly type: 'console.exception'
      /** An unhandled promise rejection, rather than an exception thrown and not caught. */
      readonly rejection: boolean
      /** The headline, as DevTools prints it: `Uncaught TypeError: …`. */
      readonly text: string
      /** A preview of the value thrown, without its stack; `null` when there was none. */
      readonly error: string | null
      /** `[0]` when what was thrown was an object `panes.expand` can be asked about, else `[]`. */
      readonly objects: readonly number[]
      readonly location: SourceLocation | null
      readonly stack: readonly StackFrame[]
    }

/**
 * Console calls by method name; the browser's own levels map onto the same five. In
 * order of severity, least first, which is what a read asking for a level counts along.
 */
export const CONSOLE_LEVELS = ['debug', 'log', 'info', 'warn', 'error'] as const

export type ConsoleLevel = (typeof CONSOLE_LEVELS)[number]

export function isConsoleLevel(value: unknown): value is ConsoleLevel {
  return CONSOLE_LEVELS.includes(value as ConsoleLevel)
}

/**
 * How severe an entry is, or `null` for one that reports something other than a fault.
 * A console message has the level it was said at and an exception is an error. So is a
 * page that did not load, which a pane's error count already counts, and a project that
 * did not open: both are something going wrong that the reader did not do.
 */
export function levelOf(body: EntryBody): ConsoleLevel | null {
  switch (body.type) {
    case 'console.message':
      return body.level
    case 'console.exception':
    case 'pane.loadFailed':
    case 'project.openFailed':
      return 'error'
    default:
      return null
  }
}

/**
 * Whether each kind of entry is a change: something going wrong, or the page going
 * somewhere. The test is whether an agent that has just edited a file would want to know,
 * so everything that reports the developer acting — a resize, zoom, layout, origins,
 * emulation, a certificate decided — is not. A recovery is, because a change read that
 * reported a failure and never its end would describe a page that no longer exists.
 *
 * A record rather than a switch, so a new kind does not compile until it is decided.
 */
const CHANGE_KINDS: Readonly<Record<EntryBody['type'], boolean>> = {
  'project.openFailed': true,
  'project.layoutChanged': false,
  'project.zoomChanged': false,
  'project.navigated': true,
  'project.navigationRefused': true,
  'project.stepped': true,
  'project.led': true,
  'project.originsChanged': false,
  'certificate.trusted': false,
  // A pane held on a certificate did not arrive where it was sent.
  'certificate.prompted': true,
  'certificate.refused': false,
  'certificate.forgotten': false,
  'pane.added': false,
  'pane.removed': false,
  'pane.resized': false,
  'pane.created': false,
  'pane.attached': false,
  'pane.attachFailed': true,
  'pane.detached': true,
  'pane.consoleFailed': true,
  'pane.scrollFailed': true,
  'pane.scrollRecovered': true,
  // Where each pane's page went: a navigation, a link followed, a reload, or a new pane's
  // first load, which is the page arriving somewhere the agent has not seen it yet.
  'pane.loaded': true,
  'pane.loadFailed': true,
  // A pane left behind is a pane not showing what the others are.
  'pane.notFollowed': true,
  // A page that asked for a window and got nothing: its link or button did not do what it says.
  'pane.windowDenied': true,
  'pane.geometryMismatch': true,
  'pane.geometryMatched': true,
  'pane.emulationChanged': false,
  'pane.emulationFailed': true,
  'pane.emulationRecovered': true,
  'pane.destroyed': false,
  // What a check found, and what it no longer finds: an agent fixing layout reads both.
  'layout.found': true,
  'layout.resolved': true,
  // Decided by level in `isChange`: only error is a change, and warn, info, log and debug
  // are not.
  'console.message': true,
  'console.exception': true
}

/** Whether an entry is a change, as `changes: true` reads them. */
export function isChange(body: EntryBody): boolean {
  if (body.type === 'console.message') return body.level === 'error'
  return CHANGE_KINDS[body.type]
}

/** What kind of browser message CDP's `Log` domain says one is. */
export const LOG_SOURCES = [
  'xml',
  'javascript',
  'network',
  'storage',
  'appcache',
  'rendering',
  'security',
  'deprecation',
  'worker',
  'violation',
  'intervention',
  'recommendation',
  'other'
] as const

/** `console` for the page's own calls, or the kind of browser message it is. */
export type ConsoleSource = 'console' | (typeof LOG_SOURCES)[number]

/**
 * Where in a script something happened: one-based, the way an editor counts. `resolution`
 * says whether it was turned into a path inside the repo before the entry was appended
 * ([ADR-0020]), so a reader tells unresolved from "resolved to here" from the entry alone.
 *
 * Resolved, `path` is repo-relative and `line` and `column` are in that file; `url` is the
 * script it ran as. Failed, `path` is `null` and the rest is exactly as the page reported
 * it. Failing is an ordinary outcome rather than an error — a repo-less project never
 * resolves anything.
 */
export type SourceLocation =
  | {
      readonly url: string
      readonly line: number
      readonly column: number
      readonly resolution: 'resolved'
      readonly path: string
    }
  | {
      readonly url: string
      readonly line: number
      readonly column: number
      readonly resolution: 'failed'
      readonly path: null
    }

export type StackFrame = SourceLocation & {
  /** Empty for top-level code, as CDP reports it. */
  readonly function: string
}

type TruncatedField =
  'path' | 'message' | 'url' | 'text' | 'error' | 'args' | 'objects' | 'location' | 'stack'

const TEXT_FIELDS = ['path', 'url', 'message', 'text', 'error'] as const

/**
 * One record in the log. `pane` is the pane it came from, or `null` when the app itself
 * produced it — a required field, because "which pane" is never a question an entry
 * leaves open.
 */
export type EntryMeta = {
  readonly cursor: number
  /** Milliseconds since the epoch, taken when the entry was appended. */
  readonly time: number
  readonly pane: string | null
  readonly truncated?: readonly TruncatedField[]
}

export type Entry = EntryMeta & EntryBody

/** An entry of one kind, for a reader that has already checked `type`. */
export type EntryOf<T extends EntryBody['type']> = EntryMeta & Extract<EntryBody, { type: T }>

export interface LogRead {
  readonly entries: readonly Entry[]
  /**
   * The position to ask from next, whether or not anything was read: the log's head,
   * or the last entry returned when there was more than one read could carry. A reader
   * that asks again from here and gets nothing has caught up.
   */
  readonly cursor: number
  /**
   * Present only when entries after the position asked from had already been evicted.
   * From this position on the read is everything there was; below it, entries may be
   * missing. Absent means the read is complete, so an empty read with no marker is a
   * quiet log rather than a reader that fell behind.
   */
  readonly droppedBefore?: number
}

/**
 * Whether a value is a position on the cursor. Both surfaces ask this rather than
 * each writing the rule out: the route checks what JSON carried, and the command checks
 * what was typed, and they must agree about what they are refusing.
 */
export function isCursorPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * What a read asks for. Every filter is applied before the read's entry limit and byte
 * budget, never after: a read filtered by its caller would carry a thousand irrelevant
 * entries, drop them, and miss every error past the cap — an empty answer that looks
 * like a clean page.
 */
export interface ReadParams {
  /** Everything strictly after this position. Zero, the default, is the whole log. */
  since?: number
  /**
   * Only what was appended within this many milliseconds of now, by the app's clock. A
   * reader that has never had a cursor asks this way; given with `since`, both hold. It
   * is the wall clock entries are stamped with, so a clock stepped back moves the window;
   * the cursor is what a reader that cannot afford that asks by.
   */
  within?: number
  /** Only what this pane said. The app's own entries belong to no pane and are left out. */
  pane?: string
  /** Only entries at this level or more severe, which leaves out every entry with none. */
  level?: ConsoleLevel
  /** Only errors: exactly `level: 'error'`, spelled the way an agent asks for it. */
  errors?: true
  /**
   * Only changes: what went wrong and where the page went, as `isChange` names them. A
   * named filter on the read rather than one each surface writes, so every surface reads
   * the one definition.
   */
  changes?: true
}

/**
 * One append, as a listener hears it: the entry, and the entry its ring evicted to make
 * room, if it evicted one. The window mirrors what the log retains from these alone, so an
 * eviction is told rather than left for a reader to infer from a ring size it cannot see.
 */
export interface Appended {
  readonly entry: Entry
  readonly evicted: Entry | null
}

export interface EventLogOptions {
  /** Entries per pane before the oldest is evicted. Lowered in tests. */
  limit?: number
  now?: () => number
}

/**
 * One pane's ring, or the app's. A pane's entries outlive the pane: the log is a record
 * of what happened, and removing a pane does not unhappen what it said.
 */
interface Ring {
  entries: Entry[]
  /** The highest position evicted from this ring; 0 while it has lost nothing. */
  evictedThrough: number
  /**
   * The latest time any entry this ring evicted was appended. A read of a window of time
   * lost something only if this falls inside the window. The latest rather than the
   * newest eviction's, because a wall clock can step back and order them the other way.
   */
  evictedAt: number
}

export class EventLog {
  private position = 0
  /** One ring per pane, plus one keyed by `null` for the app's own entries. */
  private readonly rings = new Map<string | null, Ring>()
  private readonly limit: number
  private readonly now: () => number
  private readonly listeners = new Set<(appended: Appended) => void>()

  constructor({ limit = ENTRIES_PER_PANE, now = () => Date.now() }: EventLogOptions = {}) {
    this.limit = limit
    this.now = now
  }

  /** The position of the last entry appended; what a snapshot taken now carries. */
  get cursor(): number {
    return this.position
  }

  /** `pane` is positional and required: an untagged entry is a decision, not an omission. */
  append<B extends EntryBody>(pane: string | null, body: B): EntryOf<B['type']> {
    this.position += 1
    const entry = Object.freeze({
      cursor: this.position,
      time: this.now(),
      pane,
      ...copyBody(body)
    }) as EntryOf<B['type']>

    const ring = this.ringFor(pane)
    ring.entries.push(entry)
    let evicted: Entry | null = null
    if (ring.entries.length > this.limit) {
      ;[evicted] = ring.entries.splice(0, 1)
      ring.evictedThrough = evicted.cursor
      ring.evictedAt = Math.max(ring.evictedAt, evicted.time)
    }

    for (const listener of this.listeners) listener({ entry, evicted })
    return entry
  }

  /**
   * Hears every append as it happens, with what it evicted. The console's push channel
   * listens here rather than on the state feed: one patch per entry would spin the
   * snapshot's revision at the rate a page logs. Returns the unsubscribe.
   */
  subscribe(listener: (appended: Appended) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  matchingEntries({ since = 0, within, pane, level, errors, changes }: ReadParams = {}): LogRead {
    const from = within === undefined ? -Infinity : this.now() - within
    const minSeverity = CONSOLE_LEVELS.indexOf(errors ? 'error' : (level ?? 'debug'))
    const matches = (entry: Entry): boolean => {
      if (entry.cursor <= since || entry.time < from) return false
      if (changes && !isChange(entry)) return false
      if (errors === undefined && level === undefined) return true
      const severity = levelOf(entry)
      return severity !== null && CONSOLE_LEVELS.indexOf(severity) >= minSeverity
    }

    const entries: Entry[] = []
    let evictedThrough = 0
    // Reading one pane, only that pane's ring can have lost anything it would return. A
    // level cannot narrow it the same way: what was evicted is gone, level and all.
    const rings = pane === undefined ? [...this.rings.values()] : [this.rings.get(pane)]
    for (const ring of rings) {
      if (!ring) continue
      if (ring.evictedAt >= from) evictedThrough = Math.max(evictedThrough, ring.evictedThrough)
      for (const entry of ring.entries) {
        if (matches(entry)) entries.push(entry)
      }
    }
    entries.sort((left, right) => left.cursor - right.cursor)

    const dropped = since < evictedThrough ? { droppedBefore: evictedThrough + 1 } : {}
    return { entries, cursor: this.position, ...dropped }
  }

  read(params: ReadParams = {}): LogRead {
    const { entries, cursor: head, ...dropped } = this.matchingEntries(params)
    const carried: Entry[] = []
    let bytes = jsonByteLength({ entries: [], cursor: head, ...dropped })
    for (const entry of entries) {
      if (carried.length === ENTRIES_PER_READ) break
      const readable = entryForRead(entry)
      const addedBytes = jsonByteLength(readable) + (carried.length > 0 ? 1 : 0)
      if (carried.length === 0 && bytes + addedBytes > MAX_LOG_READ_BYTES) {
        throw new RangeError('entry metadata exceeds the log read byte limit')
      }
      if (bytes + addedBytes > MAX_LOG_READ_BYTES) break
      carried.push(readable)
      bytes += addedBytes
    }
    const last = carried.at(-1)
    const cursor = carried.length < entries.length && last ? last.cursor : head

    return Object.freeze({ entries: Object.freeze(carried), cursor, ...dropped })
  }

  /**
   * The entry at one position, as stored, or `undefined` once it has been evicted or was
   * never there. A ring is in cursor order, so each is searched by halving.
   */
  at(cursor: number): Entry | undefined {
    for (const { entries } of this.rings.values()) {
      let low = 0
      let high = entries.length - 1
      while (low <= high) {
        const middle = (low + high) >> 1
        const found = entries[middle].cursor
        if (found === cursor) return entries[middle]
        if (found < cursor) low = middle + 1
        else high = middle - 1
      }
    }
    return undefined
  }

  private ringFor(pane: string | null): Ring {
    const existing = this.rings.get(pane)
    if (existing) return existing
    const ring: Ring = { entries: [], evictedThrough: 0, evictedAt: -Infinity }
    this.rings.set(pane, ring)
    return ring
  }
}

/**
 * The body's own fields and nothing else, frozen. `append` is handed entries as bodies
 * too, and their cursor, time and truncation marker must not ride along.
 */
function copyBody(body: EntryBody): EntryBody {
  switch (body.type) {
    case 'project.openFailed':
      return { type: body.type, path: body.path, code: body.code, message: body.message }
    case 'pane.added':
      return { type: body.type, width: body.width, height: body.height, preset: body.preset }
    case 'pane.resized':
      return { type: body.type, width: body.width, height: body.height }
    case 'project.layoutChanged':
      return { type: body.type, layout: body.layout, focusedPane: body.focusedPane }
    case 'project.zoomChanged':
      return { type: body.type, zoom: body.zoom }
    case 'project.navigated':
    case 'project.navigationRefused':
      return { type: body.type, url: body.url }
    case 'project.stepped':
      return { type: body.type, step: body.step }
    case 'project.led':
      return {
        type: body.type,
        leader: body.leader,
        url: body.url,
        inPage: body.inPage,
        offset: body.offset
      }
    case 'project.originsChanged':
      return { type: body.type, origins: Object.freeze([...body.origins]) }
    case 'certificate.trusted':
      return {
        type: body.type,
        host: body.host,
        fingerprint: body.fingerprint,
        error: body.error,
        reason: body.reason
      }
    case 'certificate.prompted':
      return {
        type: body.type,
        host: body.host,
        fingerprint: body.fingerprint,
        error: body.error,
        url: body.url
      }
    case 'certificate.refused':
      return {
        type: body.type,
        host: body.host,
        fingerprint: body.fingerprint,
        error: body.error
      }
    case 'certificate.forgotten':
      return { type: body.type, host: body.host, fingerprint: body.fingerprint }
    case 'pane.created':
    case 'pane.loaded':
      return { type: body.type, url: body.url }
    case 'pane.attached':
      return { type: body.type, attempt: body.attempt }
    case 'pane.attachFailed':
      return {
        type: body.type,
        attempt: body.attempt,
        retrying: body.retrying,
        message: body.message
      }
    case 'pane.detached':
      return { type: body.type, reason: body.reason }
    case 'pane.consoleFailed':
    case 'pane.scrollFailed':
      return { type: body.type, message: body.message }
    case 'pane.loadFailed':
      return { type: body.type, url: body.url, code: body.code, message: body.message }
    case 'pane.notFollowed':
      return { type: body.type, leader: body.leader, url: body.url, reason: body.reason }
    case 'pane.windowDenied':
      return { type: body.type, url: body.url, reason: body.reason }
    case 'pane.geometryMismatch':
      return {
        type: body.type,
        expected: Object.freeze({ width: body.expected.width, height: body.expected.height }),
        measured: Object.freeze({ width: body.measured.width, height: body.measured.height }),
        message: body.message
      }
    case 'pane.emulationChanged':
      return { type: body.type, changes: Object.freeze({ ...body.changes }) }
    case 'pane.emulationFailed':
      return { type: body.type, capability: body.capability, message: body.message }
    case 'pane.emulationRecovered':
      return { type: body.type, capability: body.capability }
    case 'pane.geometryMatched':
    case 'pane.scrollRecovered':
    case 'pane.removed':
    case 'pane.destroyed':
      return { type: body.type }
    case 'layout.found':
      return {
        type: body.type,
        id: body.id,
        kind: body.kind,
        locator: body.locator,
        ...(body.locatorTruncated ? { locatorTruncated: true as const } : {}),
        overflow: body.overflow,
        message: body.message
      }
    case 'layout.resolved':
      return {
        type: body.type,
        id: body.id,
        kind: body.kind,
        locator: body.locator,
        ...(body.locatorTruncated ? { locatorTruncated: true as const } : {})
      }
    case 'console.message':
      return {
        type: body.type,
        level: body.level,
        source: body.source,
        text: body.text,
        args: Object.freeze([...body.args]),
        objects: Object.freeze([...body.objects]),
        url: body.url,
        location: copyLocation(body.location),
        stack: copyStack(body.stack)
      }
    case 'console.exception':
      return {
        type: body.type,
        rejection: body.rejection,
        text: body.text,
        error: body.error,
        objects: Object.freeze([...body.objects]),
        location: copyLocation(body.location),
        stack: copyStack(body.stack)
      }
  }
}

function copyLocation(location: SourceLocation | null): SourceLocation | null {
  return location ? Object.freeze(locationFields(location)) : null
}

function copyStack(stack: readonly StackFrame[]): readonly StackFrame[] {
  return Object.freeze(
    stack.map((frame) => Object.freeze({ function: frame.function, ...locationFields(frame) }))
  )
}

function locationFields(location: SourceLocation): SourceLocation {
  const { url, line, column } = location
  return location.resolution === 'resolved'
    ? { url, line, column, resolution: 'resolved', path: location.path }
    : { url, line, column, resolution: 'failed', path: null }
}

/**
 * The entry as a read carries it: every text field, and each of a console entry's
 * structured fields as a whole, within `MAX_ENTRY_TEXT_BYTES`. A list is one field with
 * one budget, so a page logging a thousand arguments is bounded like one logging a
 * megabyte in one.
 */
export function entryForRead(entry: Entry): Entry {
  const shortened: Partial<Record<TruncatedField, unknown>> = {}
  const truncated: TruncatedField[] = []
  const fields = entry as Partial<Record<TruncatedField, unknown>>
  const shorten = <T>(field: TruncatedField, value: T, short: T): void => {
    if (short === value) return
    shortened[field] = short
    truncated.push(field)
  }
  for (const field of TEXT_FIELDS) {
    const text = fields[field]
    if (typeof text === 'string') shorten(field, text, truncateText(text))
  }
  if (entry.type === 'console.message') {
    const args = truncateArgs(entry.args)
    shorten('args', entry.args, args)
    let bytes = 2
    for (const [index, arg] of entry.objects.entries()) {
      bytes += String(arg).length + (index === 0 ? 0 : 1)
      if (arg >= args.length || bytes > MAX_ENTRY_TEXT_BYTES) {
        shorten('objects', entry.objects, Object.freeze(entry.objects.slice(0, index)))
        break
      }
    }
  }
  if (entry.type === 'console.message' || entry.type === 'console.exception') {
    shorten('location', entry.location, truncateLocation(entry.location))
    shorten('stack', entry.stack, truncateStack(entry.stack))
  }
  if (truncated.length === 0) return entry
  // Each shortened value has its field's own type; the record indexing them cannot say so.
  return Object.freeze({ ...entry, ...shortened, truncated: Object.freeze(truncated) }) as Entry
}

function truncateArgs(args: readonly string[]): readonly string[] {
  if (jsonByteLength(args) <= MAX_ENTRY_TEXT_BYTES) return args
  const kept: string[] = []
  // `[]`, then each preview and the comma before it.
  let bytes = 2
  for (const preview of args) {
    const separator = kept.length > 0 ? 1 : 0
    const budget = MAX_ENTRY_TEXT_BYTES - bytes - separator
    if (budget < jsonByteLength('')) break
    const short = truncateText(preview, budget)
    kept.push(short)
    bytes += separator + jsonByteLength(short)
    if (short !== preview) break
  }
  return Object.freeze(kept)
}

/** Its line, column and resolution always survive; only its URL and path are shortened. */
function truncateLocation(location: SourceLocation | null): SourceLocation | null {
  if (!location || jsonByteLength(location) <= MAX_ENTRY_TEXT_BYTES) return location
  return Object.freeze(shortenTextFields(location, MAX_ENTRY_TEXT_BYTES))
}

/**
 * A location or frame within `limit`, its text fields sharing what is left once the rest
 * of it is counted. The field names fix the order they are cut in, not a priority.
 */
function shortenTextFields<T extends SourceLocation & { function?: string }>(
  value: T,
  limit: number
): T {
  const names = (['function', 'url', 'path'] as const).filter(
    (name) => typeof value[name] === 'string'
  )
  const rest = jsonByteLength({ ...value, ...Object.fromEntries(names.map((name) => [name, ''])) })
  const budget = Math.floor((limit - rest) / names.length)
  const short = Object.fromEntries(
    names.map((name) => [name, truncateText(value[name] as string, budget)])
  )
  return { ...value, ...short }
}

/**
 * The innermost frames that fit, in order. The first is never dropped — it is where the
 * thing happened — so one with an enormous URL is shortened instead.
 */
function truncateStack(stack: readonly StackFrame[]): readonly StackFrame[] {
  if (jsonByteLength(stack) <= MAX_ENTRY_TEXT_BYTES) return stack
  const kept: StackFrame[] = []
  let bytes = 2
  for (const frame of stack) {
    const separator = kept.length > 0 ? 1 : 0
    const frameBytes = jsonByteLength(frame)
    if (bytes + separator + frameBytes <= MAX_ENTRY_TEXT_BYTES) {
      kept.push(frame)
      bytes += separator + frameBytes
      continue
    }
    if (kept.length === 0)
      kept.push(Object.freeze(shortenTextFields(frame, MAX_ENTRY_TEXT_BYTES - bytes)))
    break
  }
  return Object.freeze(kept)
}

/** `text` cut to at most `limit` bytes of JSON-encoded UTF-8, never inside a character. */
export function truncateText(text: string, limit = MAX_ENTRY_TEXT_BYTES): string {
  if (jsonByteLength(text) <= limit) return text
  let start = 0
  let end = Math.min(text.length, limit)
  while (start < end) {
    const middle = Math.ceil((start + end) / 2)
    if (jsonByteLength(text.slice(0, middle)) <= limit) start = middle
    else end = middle - 1
  }
  // Do not split a supplementary Unicode character at the truncation boundary.
  const last = text.charCodeAt(start - 1)
  if (last >= 0xd800 && last <= 0xdbff) start -= 1
  return text.slice(0, start)
}
