import { CopyAsMarkdown } from '@renderer/components/copy-as-markdown'
import { Button } from '@renderer/components/ui/button'
import { useConsole } from '@renderer/hooks/use-console'
import { useObjects } from '@renderer/hooks/use-objects'
import { useRepl } from '@renderer/hooks/use-repl'
import { useVirtualizer } from '@tanstack/react-virtual'
import { BanIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { aboveFloor, type ConsoleDisplay } from '../../../shared/console-floor'
import {
  anchorAt,
  collapseConsole,
  consoleGroupRow,
  consoleLines,
  consolePanes,
  consoleRow,
  consoleRowHeight,
  filterConsole,
  formatTime,
  isAtBottom,
  isFiltering,
  NO_CONSOLE_FILTER,
  toggleInSet,
  isExpanded,
  isOpenable,
  scrollTarget,
  shownBadges,
  type ConsoleAnchor,
  type ConsoleFilter,
  type ConsoleGroup,
  type ConsoleLayout,
  type ConsoleLine,
  type ConsoleMetrics,
  type ConsolePaneBadge,
  type ConsolePanes,
  type ConsoleRow,
  type ObjectNode,
  type ObjectNote
} from '../../../shared/console-rows'
import type { ConsoleEntry } from '../../../shared/console-feed'
import { CONSOLE_LEVELS, type ConsoleLevel } from '../../../shared/event-log'
import {
  evaluationLevel,
  mergeLines,
  replLines,
  stepHistory,
  type ReplLine
} from '../../../shared/repl'
import { describeOutcome, type PacketOutcome, type PacketSource } from '../../../shared/packet'
import { paneColorVar } from '../../../shared/pane-palette'
import type { Pane } from '../../../shared/project'
import type { RouteParams } from '../../../shared/routes'

/** Rows drawn beyond each edge of the viewport, so a fast scroll is never blank. */
const OVERSCAN = 20

/**
 * The Console tab: every console entry the log retains, collapsed ([ADR-0023]) so the same
 * message from several panes is one row carrying their badges, one fixed-height line per
 * row ([ADR-0024]), virtualised so only what is on screen is drawn.
 *
 * Clicking a row opens it ([#78]) into more lines of the same height beneath it: the rest
 * of its message, wrapped; each object it logged, expandable into its properties while the
 * page that logged it lives; and, when it carries several panes, one line per entry, each
 * with its own time and location, so the copies can be checked for really being identical.
 * Wrapping on shows every message whole without opening anything. Either way a line is a
 * row high, and wrapping is a character count over a width measured once per resize.
 * Clicking a resolved location opens the file at its line ([ADR-0027]).
 *
 * A row's context menu copies it as Markdown (#117): a **Packet** of what it says, with its
 * stack, the panes it came from and the panes it did not, and a screenshot's path.
 *
 * At the bottom it follows new entries. Scrolled up, it holds the line at the top of the
 * viewport where it is while entries arrive below and old ones are evicted above: the
 * scroll position is recomputed from that line's index before the frame is painted, so
 * nothing jumps. Lines have one height, so that position is arithmetic.
 *
 * Filtered by pane, level and text, before collapsing, so a row carries only the badges
 * of panes still in view. A filter changes what this window draws and nothing else.
 *
 * Clear sets the display floor ([ADR-0022]): entries at or below it are not drawn, and the
 * log, every other reader of it and every pane's error count are untouched. The floor is
 * the snapshot's, so a reloaded window draws from where it was cleared.
 */
export function ConsoleView({
  panes,
  display
}: {
  panes: readonly Pane[]
  /** The display floor and preserve-log, as the snapshot carries them. */
  display: ConsoleDisplay
}): React.JSX.Element {
  const { history, ...state } = useConsole()
  const entries = useMemo(
    () => aboveFloor(history.entries, display.floor),
    [history.entries, display.floor]
  )
  const lookup = useMemo(() => consolePanes(panes), [panes])
  /** This window's filter: what it shows, and nothing else ([#76]). */
  const [filter, setFilter] = useState<ConsoleFilter>(NO_CONSOLE_FILTER)
  /** Why the last Clear or preserve-log change was refused, if it was. */
  const [refused, setRefused] = useState<string | null>(null)
  /** What the last Copy as Markdown came to, when it copied. */
  const [copied, setCopied] = useState<string | null>(null)
  const inView = useMemo(() => filterConsole(entries, filter), [entries, filter])
  const groups = useMemo(() => collapseConsole(inView), [inView])
  /** The cursors of the rows the reader opened; a row is open while any entry of it is. */
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set())
  /** Every message whole, wrapped, without opening its row. This window's, like a filter. */
  const [wrap, setWrap] = useState(false)
  const { objects, toggle: toggleObject, closeEntries } = useObjects(entries)
  const probe = useRef<HTMLDivElement>(null)
  const metrics = useConsoleMetrics(probe)
  const layout = useMemo<ConsoleLayout>(
    () => ({ wrap, metrics, objects }),
    [wrap, metrics, objects]
  )
  const repl = useRepl()
  const followFloor = repl.followFloor
  useEffect(() => followFloor(display.floor), [followFloor, display.floor])
  const asked = useMemo(() => replLines(repl.exchanges, filter), [repl.exchanges, filter])
  const lines = useMemo(
    () => mergeLines<ConsoleLine, ReplLine>(consoleLines({ groups, expanded, layout }), asked),
    [groups, expanded, layout, asked]
  )
  const scroller = useRef<HTMLDivElement>(null)
  /** `null` is pinned to the bottom; otherwise the line the reader is holding. */
  const anchor = useRef<ConsoleAnchor | null>(null)
  const latest = useRef(lines)

  // The compiler skips this component rather than memoise the virtualiser's functions,
  // which is what the virtualiser needs: it re-renders on every scroll by design.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroller.current,
    // Exact rather than estimated: no line is ever measured.
    estimateSize: () => consoleRowHeight(),
    getItemKey: (index) => lines[index].key,
    overscan: OVERSCAN
  })

  useLayoutEffect(() => {
    latest.current = lines
    const element = scroller.current
    if (!element) return
    const target = scrollTarget(lines, anchor.current, element.clientHeight)
    if (Math.round(element.scrollTop) !== Math.round(target)) virtualizer.scrollToOffset(target)
  }, [lines, virtualizer])

  function onScroll(): void {
    const element = scroller.current
    if (!element) return
    anchor.current = isAtBottom(element.scrollTop, element.scrollHeight, element.clientHeight)
      ? null
      : anchorAt(latest.current, element.scrollTop)
  }

  async function call<N extends 'app.clearConsole' | 'app.setPreserveLog'>(
    route: N,
    params: RouteParams<N>
  ): Promise<void> {
    const lastExchange = repl.exchanges.at(-1)?.id ?? 0
    try {
      const response = await window.breakpoint.invoke(route, params)
      if (response.ok && route === 'app.clearConsole') {
        repl.clearThrough(lastExchange, response.data.floor)
      }
      setRefused(response.ok ? null : response.error.message)
    } catch (error) {
      setRefused(error instanceof Error ? error.message : String(error))
    }
  }

  async function openSource(cursor: number): Promise<void> {
    try {
      const response = await window.breakpoint.invoke('sources.open', { cursor })
      if (!response.ok) setRefused(response.error.message)
      else if (!response.data.opened) {
        setRefused(
          response.data.path === null
            ? 'that location is not a file in this repo'
            : `could not open ${response.data.path}: it is no longer there`
        )
      } else setRefused(null)
    } catch (error) {
      setRefused(error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * A row's packet carries every pane that logged it, not only the panes the filter shows,
   * and an opened row's line for one pane is that pane's entry first among the rest: "not
   * affected" has to be true of the page, not of this window's view.
   */
  function packetOf(entries: readonly ConsoleEntry[]): PacketSource {
    const first = entries[0]
    const whole = collapseConsole(aboveFloor(history.entries, display.floor)).find((group) =>
      group.entries.some((entry) => entry.cursor === first.cursor)
    )
    const rest = (whole?.entries ?? entries).filter((entry) => entry.cursor !== first.cursor)
    return { kind: 'console', entries: [first, ...rest] }
  }

  function onCopied(outcome: PacketOutcome): void {
    setRefused(outcome.ok ? null : outcome.message)
    setCopied(outcome.ok ? describeOutcome(outcome) : null)
  }

  function toggle(group: ConsoleGroup): void {
    if (isExpanded(group, expanded)) closeEntries(group.entries)
    setExpanded((current) => {
      const next = new Set(current)
      if (isExpanded(group, current)) for (const entry of group.entries) next.delete(entry.cursor)
      else next.add(group.cursor)
      return next
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="console">
      <div
        ref={scroller}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
        data-testid="console-scroller"
        data-status={state.status}
        role="log"
        aria-label="Console"
      >
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          <MetricsProbe probe={probe} />
          {virtualizer.getVirtualItems().map((item) => (
            <ConsoleLineView
              key={item.key}
              line={lines[item.index]}
              panes={lookup}
              expanded={expanded}
              layout={layout}
              onToggle={toggle}
              onObject={toggleObject}
              onSource={(cursor) => void openSource(cursor)}
              packetOf={packetOf}
              onCopied={onCopied}
              top={item.start}
            />
          ))}
        </div>
      </div>
      <ReplPrompt
        panes={panes}
        repl={repl}
        onEvaluate={(expression, pane) => {
          // Sending is reading: follow the answer down, as the console a developer knows does.
          anchor.current = null
          repl.evaluate(expression, pane, history.cursor)
        }}
      />
      <ConsoleFilterBar
        panes={panes}
        filter={filter}
        onChange={setFilter}
        preserveLog={display.preserveLog}
        wrap={wrap}
        onWrap={setWrap}
        onClear={() => void call('app.clearConsole', undefined)}
        onPreserveLog={(preserveLog) => void call('app.setPreserveLog', { preserveLog })}
      />
      {(state.status === 'error' || refused !== null) && (
        <p
          role="alert"
          data-testid="console-error"
          className="flex-none truncate px-[var(--bp-space-3)] text-[length:var(--bp-text-sm)] text-[color:var(--bp-error)]"
        >
          {refused ?? (state.status === 'error' ? state.message : null)}
        </p>
      )}
      {state.status !== 'error' && refused === null && copied !== null && (
        <p
          role="status"
          data-testid="console-copied"
          className="flex-none truncate px-[var(--bp-space-3)] text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-faint)]"
        >
          {copied}
        </p>
      )}
    </div>
  )
}

const LEVEL_GLYPH: Readonly<Record<ConsoleLevel, string>> = {
  error: '✕',
  warn: '!',
  info: 'i',
  log: '·',
  debug: '·'
}

const LEVEL_INK: Readonly<Record<ConsoleLevel, string>> = {
  error: 'text-[color:var(--bp-error)]',
  warn: 'text-[color:var(--bp-warn)]',
  info: 'text-[color:var(--bp-info)]',
  log: 'text-[color:var(--bp-ink-faint)]',
  debug: 'text-[color:var(--bp-ink-faint)]'
}

const LEVEL_WASH: Readonly<Record<ConsoleLevel, string>> = {
  error: 'bg-[var(--bp-error-wash)]',
  warn: 'bg-[var(--bp-warn-wash)]',
  info: '',
  log: '',
  debug: ''
}

/** A line's shape, wherever it is placed. */
const LINE =
  'flex w-full items-center gap-[var(--bp-space-3)] overflow-hidden px-[var(--bp-space-3)] font-mono text-[length:var(--bp-text-sm)]'

/** A line beneath an opened row: placed like a row, and part of it, so not ruled off. */
const DETAIL = `absolute left-0 ${LINE}`

/** A row, ruled off from the next. */
const ROW = `${DETAIL} border-b border-[var(--bp-border)]`

function ConsoleLineView({
  line,
  panes,
  expanded,
  layout,
  onToggle,
  onObject,
  onSource,
  packetOf,
  onCopied,
  top
}: {
  line: ConsoleLine | ReplLine
  panes: ConsolePanes
  expanded: ReadonlySet<number>
  layout: ConsoleLayout
  onToggle: (group: ConsoleGroup) => void
  onObject: (node: ObjectNode) => void
  onSource: (cursor: number) => void
  /** The packet a row's entries make, for its Copy as Markdown. */
  packetOf: (entries: readonly ConsoleEntry[]) => PacketSource
  onCopied: (outcome: PacketOutcome) => void
  top: number
}): React.JSX.Element {
  if (line.kind === 'input' || line.kind === 'result') {
    return <ReplLineView line={line} panes={panes} top={top} />
  }
  if (line.kind === 'text') {
    return (
      <div
        className={DETAIL}
        style={{ top, height: consoleRowHeight() }}
        data-testid="console-text"
        data-row={line.cursor}
      >
        <DetailIndent />
        <span
          className={`min-w-0 flex-1 overflow-hidden whitespace-pre ${
            line.level === 'error' ? 'text-[color:var(--bp-error)]' : 'text-[color:var(--bp-ink)]'
          }`}
          data-testid="console-message"
        >
          {line.text}
        </span>
      </div>
    )
  }
  if (line.kind === 'object') return <ObjectLineView line={line} top={top} onObject={onObject} />
  if (line.kind === 'note') return <NoteLineView line={line} top={top} />
  if (line.kind === 'entry') {
    const row = consoleRow(line.entry, panes)
    const entry = line.entry
    return (
      <CopyAsMarkdown source={() => packetOf([entry])} onCopied={onCopied}>
        <div
          className={`${ROW} bg-[var(--bp-chrome-sunken)]`}
          style={{ top, height: consoleRowHeight() }}
          data-testid="console-entry"
          data-cursor={row.key}
          data-row={line.cursor}
          data-level={row.level}
        >
          <Columns
            row={row}
            badges={[row.pane]}
            head={null}
            onSource={sourceOf(line.entry, onSource)}
          />
        </div>
      </CopyAsMarkdown>
    )
  }

  const { group } = line
  const row = consoleGroupRow(group, panes)
  const openable = isOpenable(group, layout)
  const open = openable && isExpanded(group, expanded)
  const toggle = (): void => onToggle(group)
  return (
    <CopyAsMarkdown source={() => packetOf(group.entries)} onCopied={onCopied}>
      <div
        className={`${line.head === null ? ROW : DETAIL} ${LEVEL_WASH[row.level]}${
          openable ? ' cursor-pointer' : ''
        }`}
        style={{ top, height: consoleRowHeight() }}
        data-testid="console-row"
        data-cursor={row.key}
        data-level={row.level}
        data-panes={row.badges.map((badge) => badge.id).join(' ')}
        data-wrapped={line.head !== null}
        {...(openable && {
          role: 'button',
          tabIndex: 0,
          'aria-expanded': open,
          onClick: toggle,
          onKeyDown: (event: React.KeyboardEvent) => {
            if (event.target !== event.currentTarget) return
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            toggle()
          }
        })}
      >
        <Columns
          row={row}
          badges={row.badges}
          head={line.head}
          onSource={sourceOf(group.entries[0], onSource)}
        />
      </div>
    </CopyAsMarkdown>
  )
}

/** How a row's location opens its file, when it resolved to one ([ADR-0027]). */
function sourceOf(entry: ConsoleEntry, onSource: (cursor: number) => void): (() => void) | null {
  return entry.location?.resolution === 'resolved' ? () => onSource(entry.cursor) : null
}

/**
 * The fixed columns' width, empty, so a line beneath a row starts where its message does.
 * The same spans as a row's, so the two can never disagree about where that is.
 */
function DetailIndent(): React.JSX.Element {
  return (
    <>
      <span className="w-[var(--bp-console-level-w)] flex-none" aria-hidden />
      <span className="w-[var(--bp-console-pane-w)] flex-none" aria-hidden />
      <span className="w-[var(--bp-console-time-w)] flex-none" aria-hidden />
    </>
  )
}

/** A depth of an object tree, indented one step per level beneath the message's start. */
function depthIndent(depth: number): React.CSSProperties {
  return { paddingLeft: `calc(var(--bp-space-5) * ${depth})` }
}

function ObjectLineView({
  line,
  top,
  onObject
}: {
  line: Extract<ConsoleLine, { kind: 'object' }>
  top: number
  onObject: (node: ObjectNode) => void
}): React.JSX.Element {
  const toggle = (): void => onObject(line.node)
  return (
    <div
      className={`${DETAIL}${line.expandable ? ' cursor-pointer' : ''}`}
      style={{ top, height: consoleRowHeight() }}
      data-testid="console-object"
      data-row={line.cursor}
      data-depth={line.depth}
      data-name={line.name ?? ''}
      {...(line.expandable && {
        role: 'button',
        tabIndex: 0,
        'aria-expanded': line.open,
        onClick: toggle,
        onKeyDown: (event: React.KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          toggle()
        }
      })}
    >
      <DetailIndent />
      <span
        className="flex min-w-0 flex-1 items-center gap-[var(--bp-space-2)] overflow-hidden whitespace-nowrap"
        style={depthIndent(line.depth)}
      >
        <span
          className="w-[var(--bp-console-level-w)] flex-none text-center text-[length:var(--bp-text-micro)] text-[color:var(--bp-ink-faint)]"
          aria-hidden
        >
          {line.expandable ? (line.open ? '▾' : '▸') : ''}
        </span>
        {line.name !== null && (
          <span className="flex-none text-[color:var(--bp-accent-ink)]">{line.name}:</span>
        )}
        <span
          className="min-w-0 flex-1 truncate text-[color:var(--bp-ink)]"
          title={line.value}
          data-testid="console-object-value"
        >
          {line.value}
        </span>
      </span>
    </div>
  )
}

const NOTE_TEXT: Readonly<Record<Exclude<ObjectNote, 'failed'>, string>> = {
  loading: 'reading…',
  gone: 'no longer live: the page that logged this has gone',
  empty: 'no properties',
  truncated: 'more properties than are shown'
}

function NoteLineView({
  line,
  top
}: {
  line: Extract<ConsoleLine, { kind: 'note' }>
  top: number
}): React.JSX.Element {
  const text =
    line.note === 'failed' ? `could not read this: ${line.text ?? ''}` : NOTE_TEXT[line.note]
  return (
    <div
      className={DETAIL}
      style={{ top, height: consoleRowHeight() }}
      data-testid="console-object-note"
      data-row={line.cursor}
      data-note={line.note}
    >
      <DetailIndent />
      <span
        className={`min-w-0 flex-1 truncate italic ${
          line.note === 'failed'
            ? 'text-[color:var(--bp-error)]'
            : 'text-[color:var(--bp-ink-faint)]'
        }`}
        style={depthIndent(line.depth + 1)}
        title={text}
      >
        {text}
      </span>
    </div>
  )
}

function Columns({
  row,
  badges,
  head,
  onSource
}: {
  row: ConsoleRow
  badges: readonly ConsolePaneBadge[]
  /** The first line of the whole message, when the row shows all of it; else clamped. */
  head: string | null
  /** Opens the location's file, when it resolved to one. */
  onSource: (() => void) | null
}): React.JSX.Element {
  const { shown, more } = shownBadges(badges)
  return (
    <>
      <span
        className={`w-[var(--bp-console-level-w)] flex-none text-center text-[length:var(--bp-text-micro)] ${LEVEL_INK[row.level]}`}
        aria-label={row.level}
      >
        {LEVEL_GLYPH[row.level]}
      </span>
      <span className="flex w-[var(--bp-console-pane-w)] flex-none gap-[var(--bp-space-1)] overflow-hidden">
        {shown.map((badge) => (
          <Badge
            key={badge.id}
            label={badge.label}
            title={badge.label}
            background={
              badge.color === null ? 'var(--bp-border-strong)' : paneColorVar(badge.color)
            }
            testId="console-pane-badge"
            pane={badge.id}
          />
        ))}
        {more.length > 0 && (
          <Badge
            label={`+${more.length}`}
            title={more.map((badge) => badge.label).join(', ')}
            background="var(--bp-border-strong)"
            testId="console-more-badge"
          />
        )}
      </span>
      <span className="w-[var(--bp-console-time-w)] flex-none text-[color:var(--bp-ink-faint)]">
        {row.time}
      </span>
      <span
        className={`min-w-0 flex-1 ${
          head === null ? 'truncate whitespace-nowrap' : 'overflow-hidden whitespace-pre'
        } ${row.level === 'error' ? 'text-[color:var(--bp-error)]' : 'text-[color:var(--bp-ink)]'}`}
        title={head === null ? row.message : undefined}
        data-testid="console-message"
      >
        {head ?? row.message}
      </span>
      {row.location !== null &&
        (onSource ? (
          <button
            type="button"
            className="max-w-[40%] flex-none cursor-pointer truncate text-[color:var(--bp-ink-faint)] underline-offset-2 hover:text-[color:var(--bp-accent-ink)] hover:underline focus-visible:text-[color:var(--bp-accent-ink)] focus-visible:underline focus-visible:outline-none"
            title={row.locationTitle ?? undefined}
            aria-label={`Open ${row.location}`}
            data-testid="console-location"
            data-opens="true"
            onClick={(event) => {
              // The location opens its file; it does not open the row as well.
              event.stopPropagation()
              onSource()
            }}
          >
            {row.location}
          </button>
        ) : (
          <span
            className="max-w-[40%] flex-none truncate text-[color:var(--bp-ink-faint)]"
            title={row.locationTitle ?? undefined}
            data-testid="console-location"
            data-opens="false"
          >
            {row.location}
          </span>
        ))}
    </>
  )
}

/**
 * Lines of the list's own shape, never drawn, measured once per resize: how wide one
 * character of the message is, how wide the message column is on a line with no
 * location, and the widest a location may be. That is everything wrapping needs, so no
 * row is ever measured ([ADR-0024]).
 */
function MetricsProbe({
  probe
}: {
  probe: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  return (
    <div
      ref={probe}
      className="invisible absolute top-0 left-0 h-0 w-full overflow-hidden"
      aria-hidden
    >
      <div className={LINE} data-probe="message">
        <DetailIndent />
        <span className="min-w-0 flex-1" data-probe-cell />
      </div>
      <div className={LINE} data-probe="location">
        <DetailIndent />
        <span className="min-w-0 flex-1" />
        <span className="max-w-[40%] flex-none overflow-hidden whitespace-nowrap" data-probe-cell>
          {PROBE_TEXT}
        </span>
      </div>
      <span className="font-mono text-[length:var(--bp-text-sm)] whitespace-pre" data-probe="char">
        {PROBE_TEXT.slice(0, PROBE_CHARS)}
      </span>
    </div>
  )
}

/** Characters measured for one character's width: enough to average out rounding. */
const PROBE_CHARS = 100
/** Long enough to fill any location's share of any row. */
const PROBE_TEXT = '0'.repeat(2_000)

/** What the probe measures, kept current as the list's width changes. */
function useConsoleMetrics(probe: React.RefObject<HTMLDivElement | null>): ConsoleMetrics | null {
  const [metrics, setMetrics] = useState<ConsoleMetrics | null>(null)
  useLayoutEffect(() => {
    const element = probe.current
    if (!element) return
    const canvas = document.createElement('canvas').getContext('2d')
    const sample = element.querySelector<HTMLElement>('[data-probe="char"]')
    if (!canvas || !sample) return
    const measure = (): void => {
      const width = (selector: string): number =>
        element.querySelector<HTMLElement>(selector)?.getBoundingClientRect().width ?? 0
      const row = element.querySelector<HTMLElement>('[data-probe="message"]')
      const style = getComputedStyle(sample)
      canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
      const next: ConsoleMetrics = {
        char: width('[data-probe="char"]') / PROBE_CHARS,
        measure: (text: string): number => canvas.measureText(text).width,
        message: width('[data-probe="message"] [data-probe-cell]'),
        locationMax: width('[data-probe="location"] [data-probe-cell]'),
        gap: row ? Number.parseFloat(getComputedStyle(row).columnGap) || 0 : 0
      }
      setMetrics((current) =>
        current &&
        current.char === next.char &&
        current.message === next.message &&
        current.locationMax === next.locationMax &&
        current.gap === next.gap
          ? current
          : next.char > 0
            ? next
            : null
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [probe])
  return metrics
}

function Badge({
  label,
  title,
  background,
  testId,
  pane
}: {
  label: string
  title: string
  background: string
  testId: string
  pane?: string
}): React.JSX.Element {
  return (
    <span
      className="inline-flex h-[var(--bp-badge-h)] max-w-full min-w-0 items-center truncate rounded-[var(--bp-radius-xs)] px-[var(--bp-space-2)] text-[length:var(--bp-text-micro)] font-medium text-[color:var(--bp-pane-ink)]"
      style={{ background }}
      title={title}
      data-testid={testId}
      data-pane={pane}
    >
      {label}
    </span>
  )
}

/** Levels as the filter offers them, most severe first, which is the order a reader narrows in. */
const FILTER_LEVELS: readonly ConsoleLevel[] = [...CONSOLE_LEVELS].reverse()

const CHIP =
  'inline-flex h-[var(--bp-chip-h)] flex-none items-center gap-[var(--bp-space-2)] rounded-[var(--bp-radius-xs)] border px-[var(--bp-space-2)] font-mono text-[length:var(--bp-text-micro)] cursor-pointer'
const CHIP_ON =
  'border-[var(--bp-accent)] bg-[var(--bp-accent-wash)] text-[color:var(--bp-accent-ink)]'
const CHIP_OFF = 'border-[var(--bp-border)] bg-transparent text-[color:var(--bp-ink-muted)]'

/**
 * The filter strip beneath the list, as the prototype places it: a text field, then a chip
 * per level and per pane, each on until turned off. With everything on a dimension does not
 * filter at all, so an entry from a pane since removed still shows until panes are narrowed.
 */
function ConsoleFilterBar({
  panes,
  filter,
  onChange,
  preserveLog,
  wrap,
  onWrap,
  onClear,
  onPreserveLog
}: {
  panes: readonly Pane[]
  filter: ConsoleFilter
  onChange: (filter: ConsoleFilter) => void
  preserveLog: boolean
  wrap: boolean
  onWrap: (wrap: boolean) => void
  onClear: () => void
  onPreserveLog: (preserveLog: boolean) => void
}): React.JSX.Element {
  const paneIds = panes.map((pane) => pane.id)
  return (
    <div
      className="flex h-[var(--bp-row)] flex-none items-center gap-[var(--bp-space-2)] overflow-hidden border-t border-[var(--bp-border)] px-[var(--bp-space-3)] font-mono text-[length:var(--bp-text-sm)]"
      data-testid="console-filters"
      data-filtering={isFiltering(filter)}
    >
      <Button
        size="icon-xs"
        variant="ghost"
        title="Clear console"
        aria-label="Clear console"
        data-testid="console-clear"
        onClick={onClear}
      >
        <BanIcon />
      </Button>
      <span className="flex-none text-[color:var(--bp-accent)]" aria-hidden>
        ›
      </span>
      <input
        type="search"
        value={filter.text}
        onChange={(event) => onChange({ ...filter, text: event.target.value })}
        placeholder="filter…"
        aria-label="Filter messages"
        data-testid="console-filter-text"
        className="h-full min-w-0 flex-1 bg-transparent text-[color:var(--bp-ink)] outline-none placeholder:text-[color:var(--bp-ink-faint)]"
      />
      <span role="group" aria-label="Levels" className="flex flex-none gap-[var(--bp-space-1)]">
        {FILTER_LEVELS.map((level) => {
          const on = filter.levels === null || filter.levels.has(level)
          return (
            <button
              key={level}
              type="button"
              aria-pressed={on}
              className={`${CHIP} ${on ? CHIP_ON : CHIP_OFF}`}
              onClick={() =>
                onChange({ ...filter, levels: toggleInSet(filter.levels, level, FILTER_LEVELS) })
              }
              data-testid="console-filter-level"
              data-level={level}
            >
              {level}
            </button>
          )
        })}
      </span>
      <span
        className="h-[var(--bp-badge-h)] w-[var(--bp-stroke)] flex-none bg-[var(--bp-border)]"
        aria-hidden
      />
      <span
        role="group"
        aria-label="Panes"
        className="flex min-w-0 flex-none gap-[var(--bp-space-1)] overflow-hidden"
      >
        {panes.map((pane, index) => {
          const on = filter.panes === null || filter.panes.has(pane.id)
          return (
            <button
              key={pane.id}
              type="button"
              aria-pressed={on}
              title={pane.name}
              className={`${CHIP} ${on ? CHIP_ON : CHIP_OFF}`}
              onClick={() =>
                onChange({ ...filter, panes: toggleInSet(filter.panes, pane.id, paneIds) })
              }
              data-testid="console-filter-pane"
              data-pane={pane.id}
            >
              <span
                className="h-[var(--bp-pane-tab-h)] w-[var(--bp-pane-tab-w)] flex-none rounded-[var(--bp-radius-xs)]"
                style={{ background: paneColorVar(index) }}
                aria-hidden
              />
              {pane.name}
            </button>
          )
        })}
      </span>
      {isFiltering(filter) && (
        <button
          type="button"
          className={`${CHIP} ${CHIP_OFF}`}
          onClick={() => onChange(NO_CONSOLE_FILTER)}
          title="Clear filters"
          data-testid="console-filter-clear"
        >
          clear
        </button>
      )}
      <span
        className="h-[var(--bp-badge-h)] w-[var(--bp-stroke)] flex-none bg-[var(--bp-border)]"
        aria-hidden
      />
      <button
        type="button"
        aria-pressed={wrap}
        className={`${CHIP} ${wrap ? CHIP_ON : CHIP_OFF}`}
        onClick={() => onWrap(!wrap)}
        title="Show every message whole, wrapped, without opening its row"
        data-testid="console-wrap"
      >
        wrap
      </button>
      <button
        type="button"
        aria-pressed={preserveLog}
        className={`${CHIP} ${preserveLog ? CHIP_ON : CHIP_OFF}`}
        onClick={() => onPreserveLog(!preserveLog)}
        title="Keep entries when the project navigates"
        data-testid="console-preserve-log"
      >
        preserve log
      </button>
    </div>
  )
}

/** The badge for a pane an answer came from, or that an expression was sent to. */
function paneBadge(pane: string, panes: ConsolePanes): ConsolePaneBadge {
  const known = panes.get(pane)
  return known
    ? { id: pane, label: known.name, color: known.index }
    : { id: pane, label: pane, color: null }
}

/**
 * A REPL line in the console's own columns, so an answer reads like a row: the expression
 * as sent, marked `›` and badged with where it went, then one answer per pane beneath it,
 * marked `‹` and badged with its pane, so answers from several widths line up to compare.
 */
function ReplLineView({
  line,
  panes,
  top
}: {
  line: ReplLine
  panes: ConsolePanes
  top: number
}): React.JSX.Element {
  const { exchange } = line
  if (line.kind === 'input') {
    const badges =
      exchange.pane === null
        ? [{ id: '', label: 'all', color: null }]
        : [paneBadge(exchange.pane, panes)]
    return (
      <div
        className={ROW}
        style={{ top, height: consoleRowHeight() }}
        data-testid="console-repl-input"
        data-pane={exchange.pane ?? ''}
        data-pending={exchange.results === null}
      >
        <span
          className="w-[var(--bp-console-level-w)] flex-none text-center text-[color:var(--bp-accent)]"
          aria-label="evaluated"
        >
          ›
        </span>
        <ReplBadges badges={badges} />
        <span className="w-[var(--bp-console-time-w)] flex-none text-[color:var(--bp-ink-faint)]">
          {formatTime(exchange.time)}
        </span>
        <span
          className="min-w-0 flex-1 truncate whitespace-nowrap text-[color:var(--bp-ink)]"
          title={exchange.expression}
          data-testid="console-message"
        >
          {exchange.expression}
        </span>
      </div>
    )
  }

  const { evaluation } = line
  const level = evaluationLevel(evaluation)
  return (
    <div
      className={`${ROW} ${LEVEL_WASH[level]}`}
      style={{ top, height: consoleRowHeight() }}
      data-testid="console-repl-result"
      data-pane={evaluation.pane}
      data-outcome={evaluation.outcome}
      data-level={level}
    >
      <span
        className={`w-[var(--bp-console-level-w)] flex-none text-center ${
          level === 'error' ? LEVEL_INK.error : 'text-[color:var(--bp-ink-faint)]'
        }`}
        aria-label={evaluation.outcome}
      >
        {level === 'error' ? LEVEL_GLYPH.error : '‹'}
      </span>
      <ReplBadges badges={[paneBadge(evaluation.pane, panes)]} />
      <span className="w-[var(--bp-console-time-w)] flex-none text-[color:var(--bp-ink-faint)]">
        {exchange.answered === null ? '' : formatTime(exchange.answered)}
      </span>
      <span
        className={`min-w-0 flex-1 truncate whitespace-nowrap ${
          level === 'error' ? 'text-[color:var(--bp-error)]' : 'text-[color:var(--bp-ink)]'
        }`}
        title={evaluation.text}
        data-testid="console-message"
      >
        {evaluation.text}
      </span>
    </div>
  )
}

function ReplBadges({ badges }: { badges: readonly ConsolePaneBadge[] }): React.JSX.Element {
  return (
    <span className="flex w-[var(--bp-console-pane-w)] flex-none gap-[var(--bp-space-1)] overflow-hidden">
      {badges.map((badge) => (
        <Badge
          key={badge.id}
          label={badge.label}
          title={badge.label}
          background={badge.color === null ? 'var(--bp-border-strong)' : paneColorVar(badge.color)}
          testId="console-pane-badge"
          pane={badge.id}
        />
      ))}
    </span>
  )
}

/**
 * Where an expression is typed: a chip per target — every pane, or one — then the prompt.
 * Enter evaluates, Up and Down step through what was evaluated before, and stepping off the
 * newest end gives back what was being typed.
 */
function ReplPrompt({
  panes,
  repl,
  onEvaluate
}: {
  panes: readonly Pane[]
  repl: ReturnType<typeof useRepl>
  onEvaluate: (expression: string, pane: string | null) => void
}): React.JSX.Element {
  const [text, setText] = useState('')
  const [chosen, setChosen] = useState<string | null>(null)
  // A pane removed since it was picked is not somewhere to send anything.
  const target = chosen !== null && panes.some((pane) => pane.id === chosen) ? chosen : null

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      if (text.trim() === '' || panes.length === 0) return
      onEvaluate(text, target)
      setText('')
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const step = stepHistory(repl.history, event.key === 'ArrowUp' ? 'back' : 'forward', text)
    if (!step) return
    event.preventDefault()
    repl.setHistory(step.history)
    setText(step.text)
  }

  const targets: { id: string | null; label: string; color: number | null }[] = [
    { id: null, label: 'all', color: null },
    ...panes.map((pane, index) => ({ id: pane.id, label: pane.name, color: index }))
  ]
  return (
    <div
      className="flex h-[var(--bp-row)] flex-none items-center gap-[var(--bp-space-2)] overflow-hidden border-t border-[var(--bp-border)] px-[var(--bp-space-3)] font-mono text-[length:var(--bp-text-sm)]"
      data-testid="console-repl"
    >
      <span
        role="radiogroup"
        aria-label="Evaluate in"
        className="flex min-w-0 flex-none gap-[var(--bp-space-1)] overflow-hidden"
      >
        {targets.map((each) => {
          const on = each.id === target
          return (
            <button
              key={each.id ?? ''}
              type="button"
              role="radio"
              aria-checked={on}
              title={each.id === null ? 'Evaluate in every pane' : `Evaluate in ${each.label}`}
              className={`${CHIP} ${on ? CHIP_ON : CHIP_OFF}`}
              onClick={() => setChosen(each.id)}
              data-testid="console-repl-target"
              data-pane={each.id ?? ''}
            >
              {each.color !== null && (
                <span
                  className="h-[var(--bp-pane-tab-h)] w-[var(--bp-pane-tab-w)] flex-none rounded-[var(--bp-radius-xs)]"
                  style={{ background: paneColorVar(each.color) }}
                  aria-hidden
                />
              )}
              {each.label}
            </button>
          )
        })}
      </span>
      <span className="flex-none text-[color:var(--bp-accent)]" aria-hidden>
        ›
      </span>
      <input
        type="text"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        disabled={panes.length === 0}
        placeholder={panes.length === 0 ? 'no panes to evaluate in' : 'evaluate…'}
        aria-label="Evaluate an expression"
        spellCheck={false}
        autoComplete="off"
        data-testid="console-repl-input-field"
        className="h-full min-w-0 flex-1 bg-transparent text-[color:var(--bp-ink)] outline-none placeholder:text-[color:var(--bp-ink-faint)]"
      />
    </div>
  )
}
