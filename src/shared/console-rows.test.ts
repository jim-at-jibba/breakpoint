import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MAX_EXPANSION_DEPTH } from './console'
import type { ConsoleEntry } from './console-feed'
import type { ConsoleLevel } from './event-log'
import {
  anchorAt,
  collapseConsole,
  collapseKey,
  CONSOLE_ROW_HEIGHT,
  consoleGroupRow,
  consoleLines,
  consolePanes,
  consoleRow,
  consoleRowHeight,
  filterConsole,
  isAtBottom,
  isFiltering,
  NO_CONSOLE_FILTER,
  isExpanded,
  isOpenable,
  objectKey,
  rowMessageWidth,
  wrapText,
  NO_OBJECTS,
  scrollTarget,
  shownBadges,
  toggleInSet,
  type ConsoleFilter,
  type ConsoleGroup,
  type ConsoleLayout,
  type ConsoleLine,
  type ConsoleMetrics,
  type ObjectNode,
  type ObjectState
} from './console-rows'
import { createProject } from './project'

const project = createProject('/repos/shop')
const panes = consolePanes(project.panes)
const [first, second, third] = project.panes
const at = new Date(2026, 10, 27, 14, 2, 11, 4).getTime()

type MessageEntry = Extract<ConsoleEntry, { type: 'console.message' }>

function message(overrides: Partial<MessageEntry> = {}): MessageEntry {
  return {
    cursor: 7,
    time: at,
    pane: second.id,
    type: 'console.message',
    level: 'warn',
    source: 'console',
    text: 'careful',
    args: ['careful'],
    objects: [],
    url: null,
    location: null,
    stack: [],
    ...overrides
  }
}

describe('mapping an entry to a row', () => {
  it('gives level, pane, time, message and location as columns', () => {
    const row = consoleRow(
      message({
        location: {
          url: 'http://localhost:5173/src/Hero.tsx?t=1',
          line: 31,
          column: 5,
          resolution: 'resolved',
          path: 'src/Hero.tsx'
        }
      }),
      panes
    )

    expect(row).toEqual({
      key: 7,
      level: 'warn',
      pane: { id: second.id, label: second.name, color: 1 },
      time: '14:02:11.004',
      message: 'careful',
      location: 'src/Hero.tsx:31:5',
      locationTitle: 'src/Hero.tsx'
    })
  })

  it('takes the badge colour from the pane’s place in the project, as its header does', () => {
    expect(consoleRow(message({ pane: first.id }), panes).pane.color).toBe(0)
    expect(consoleRow(message({ pane: second.id }), panes).pane.color).toBe(1)
  })

  it('gives a pane no longer in the project no colour, rather than another pane’s', () => {
    expect(consoleRow(message({ pane: 'gone' }), panes).pane).toEqual({
      id: 'gone',
      label: 'gone',
      color: null
    })
  })

  it('draws an exception at error level, with its headline', () => {
    const row = consoleRow(
      {
        cursor: 3,
        time: at,
        pane: first.id,
        type: 'console.exception',
        rejection: false,
        text: 'Uncaught TypeError: nope',
        error: 'TypeError: nope',
        objects: [],
        location: {
          url: 'http://localhost:5173/assets/app-4f1c.js',
          line: 1,
          column: 900,
          resolution: 'failed',
          path: null
        },
        stack: []
      },
      panes
    )

    expect(row).toMatchObject({
      level: 'error',
      message: 'Uncaught TypeError: nope',
      location: 'app-4f1c.js:1:900',
      locationTitle: 'http://localhost:5173/assets/app-4f1c.js'
    })
  })

  it('locates a browser message by the resource it is about', () => {
    const row = consoleRow(
      message({ source: 'network', url: 'http://localhost:5173/api/rates?x=1' }),
      panes
    )

    expect(row.location).toBe('rates')
    expect(row.locationTitle).toBe('http://localhost:5173/api/rates?x=1')
  })

  it('folds a message’s line breaks so one line shows its first words', () => {
    expect(consoleRow(message({ text: '\nfirst\n  second\r\nthird' }), panes).message).toBe(
      'first second third'
    )
  })
})

describe('row height', () => {
  it('is one height for every row, however long its message', () => {
    expect(consoleRowHeight()).toBe(CONSOLE_ROW_HEIGHT)
    expect(consoleRow(message({ text: 'x'.repeat(10_000) }), panes).message).not.toContain('\n')
  })

  /** A number because the virtualiser places rows before any stylesheet is read. */
  it.each([
    ['the design prototype', '../../docs/design/breakpoint-prototype/globals.css'],
    ['the renderer', '../renderer/src/index.css']
  ])('agrees with %s on --bp-row-sm', (_where, path) => {
    const css = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    const declared = /--bp-row-sm:\s*([^;]+);/.exec(css)
    expect(declared![1].trim()).toBe(`${CONSOLE_ROW_HEIGHT}px`)
  })
})

describe('the collapse key', () => {
  const located = {
    url: 'http://localhost:5173/src/Cart.tsx?t=1',
    line: 87,
    column: 22,
    resolution: 'resolved' as const,
    path: 'src/Cart.tsx'
  }

  it('is the same for the same message from different panes, at different times', () => {
    expect(collapseKey(message({ pane: first.id, cursor: 1, time: 1 }))).toBe(
      collapseKey(message({ pane: third.id, cursor: 9, time: 2 }))
    )
  })

  it.each<[string, Partial<MessageEntry>]>([
    ['text', { text: 'other' }],
    ['level', { level: 'error' }],
    ['source', { source: 'network' }],
    ['arguments', { args: ['careful', '{width: 390}'] }],
    ['resource', { url: 'http://localhost:5173/api' }],
    ['whether it was located', { location: null }],
    ['line', { location: { ...located, line: 88 } }]
  ])('tells messages apart by %s', (_what, overrides) => {
    const base = message({ location: located })
    expect(collapseKey({ ...base, ...overrides })).not.toBe(collapseKey(base))
  })

  it('locates by the repo path once resolved, so a cache-busting query does not split a row', () => {
    expect(
      collapseKey(
        message({ location: { ...located, url: 'http://localhost:5173/src/Cart.tsx?t=2' } })
      )
    ).toBe(collapseKey(message({ location: located })))
  })

  it('ignores the stack, which expanding the row is for', () => {
    expect(
      collapseKey(
        message({
          stack: [{ functionName: 'f', url: located.url, line: 1, column: 1 } as never]
        })
      )
    ).toBe(collapseKey(message()))
  })

  it('never takes a message for an exception with the same text', () => {
    expect(
      collapseKey({
        cursor: 1,
        time: at,
        pane: first.id,
        type: 'console.exception',
        rejection: false,
        text: 'careful',
        error: null,
        objects: [],
        location: null,
        stack: []
      })
    ).not.toBe(collapseKey(message({ text: 'careful' })))
  })
})

describe('collapsing in the view', () => {
  const said = (cursor: number, pane: string, text = 'Uncaught TypeError: total'): MessageEntry =>
    message({ cursor, pane, text, time: at + cursor })
  /** What a row carries, by pane id, which is what collapsing is about: never a count. */
  const carried = (groups: ConsoleGroup[]): string[][] =>
    groups.map((group) => group.entries.map((entry) => entry.pane ?? ''))

  it('is one row carrying three badges for the same message from three panes', () => {
    const groups = collapseConsole([said(1, first.id), said(2, second.id), said(3, third.id)])

    expect(carried(groups)).toEqual([[first.id, second.id, third.id]])
    expect(consoleGroupRow(groups[0], panes).badges.map((badge) => badge.id)).toEqual([
      first.id,
      second.id,
      third.id
    ])
  })

  it('joins a matching entry arriving later to the existing row, across other messages', () => {
    const before = collapseConsole([said(1, first.id), said(2, second.id, 'other')])
    const after = collapseConsole([
      said(1, first.id),
      said(2, second.id, 'other'),
      said(3, third.id)
    ])

    expect(carried(before)).toEqual([[first.id], [second.id]])
    expect(carried(after)).toEqual([[first.id, third.id], [second.id]])
    expect(after.map((group) => group.cursor)).toEqual([1, 2])
  })

  it('gives a pane saying the same thing twice a second row', () => {
    expect(carried(collapseConsole([said(1, first.id), said(2, first.id)]))).toEqual([
      [first.id],
      [first.id]
    ])
  })

  it('reads three panes reloading into one error twice as two rows of three, however they interleave', () => {
    const groups = collapseConsole([
      said(1, first.id),
      said(2, second.id),
      said(3, first.id),
      said(4, third.id),
      said(5, second.id),
      said(6, third.id)
    ])

    expect(carried(groups)).toEqual([
      [first.id, second.id, third.id],
      [first.id, second.id, third.id]
    ])
    expect(groups[1].entries.map((entry) => entry.cursor)).toEqual([3, 5, 6])
  })

  it('collapses over what the window retains, so an evicted entry leaves its row', () => {
    const groups = collapseConsole([said(2, second.id), said(3, third.id)])

    expect(carried(groups)).toEqual([[second.id, third.id]])
    expect(groups[0].cursor).toBe(2)
  })

  it('orders a row’s badges by the panes’ place in the project, not by arrival', () => {
    const [group] = collapseConsole([said(1, third.id), said(2, 'gone'), said(3, first.id)])

    expect(consoleGroupRow(group, panes).badges.map((badge) => badge.id)).toEqual([
      first.id,
      third.id,
      'gone'
    ])
  })

  it('draws two badges and counts the rest, as the prototype does', () => {
    const [group] = collapseConsole([said(1, first.id), said(2, second.id), said(3, third.id)])
    const { shown, more } = shownBadges(consoleGroupRow(group, panes).badges)

    expect(shown.map((badge) => badge.id)).toEqual([first.id, second.id])
    expect(more.map((badge) => badge.id)).toEqual([third.id])
  })
})

describe('expanding a row', () => {
  const said = (cursor: number, pane: string, text = 'same'): MessageEntry =>
    message({ cursor, pane, text, time: at + cursor })
  const groups = collapseConsole([
    said(1, first.id),
    said(2, second.id, 'other'),
    said(3, second.id),
    said(4, third.id)
  ])

  it('is one line per row while nothing is expanded', () => {
    expect(consoleLines({ groups, expanded: new Set() }).map((line) => line.key)).toEqual([
      'g1',
      'g2'
    ])
  })

  it('shows each entry beneath its row, each with its own time and location', () => {
    const lines = consoleLines({ groups, expanded: new Set([1]) })

    expect(lines.map((line) => line.key)).toEqual(['g1', 'e1', 'e3', 'e4', 'g2'])
    const shown = lines.flatMap((line) =>
      line.kind === 'entry' ? [consoleRow(line.entry, panes)] : []
    )
    expect(shown.map((row) => [row.pane.id, row.time])).toEqual([
      [first.id, '14:02:11.005'],
      [second.id, '14:02:11.007'],
      [third.id, '14:02:11.008']
    ])
  })

  it('keeps every line of a row at the row’s cursor, so lines stay in cursor order', () => {
    expect(consoleLines({ groups, expanded: new Set([1]) }).map((line) => line.cursor)).toEqual([
      1, 1, 1, 1, 2
    ])
  })

  it('stays open when the entry it was opened by is evicted', () => {
    const [survivor] = collapseConsole([said(3, second.id), said(4, third.id)])

    expect(isExpanded(survivor, new Set([1, 3]))).toBe(true)
    expect(isExpanded(survivor, new Set([1]))).toBe(false)
  })

  it('never expands a row carrying one entry: there is nothing to separate', () => {
    expect(consoleLines({ groups, expanded: new Set([2]) }).map((line) => line.key)).toEqual([
      'g1',
      'g2'
    ])
  })
})

describe('holding the reader’s place', () => {
  const H = CONSOLE_ROW_HEIGHT
  /** One pane saying the same thing again and again: a row per entry. */
  const rows = (...cursors: number[]): ConsoleLine[] =>
    consoleLines({
      groups: collapseConsole(cursors.map((cursor) => message({ cursor }))),
      expanded: new Set()
    })

  it('follows the newest entry while pinned to the bottom', () => {
    expect(scrollTarget(rows(1, 2, 3, 4, 5), null, 2 * H)).toBe(3 * H)
    expect(scrollTarget(rows(1), null, 2 * H)).toBe(0)
  })

  it('does not move while entries arrive below a reader who scrolled up', () => {
    const before = rows(1, 2, 3, 4, 5)
    const anchor = anchorAt(before, H + 5)!

    expect(scrollTarget(before.concat(rows(6, 7, 8)), anchor, 2 * H)).toBe(H + 5)
  })

  it('moves up by exactly the rows evicted above, so the same entry stays in view', () => {
    const anchor = anchorAt(rows(1, 2, 3, 4, 5), 3 * H + 5)!
    expect(anchor).toEqual({ key: 'g4', cursor: 4, offset: 5 })

    expect(scrollTarget(rows(3, 4, 5, 6), anchor, 2 * H)).toBe(H + 5)
  })

  it('holds the first survivor when the entry it held was itself evicted', () => {
    const anchor = anchorAt(rows(1, 2, 3, 4, 5), 5)!

    expect(scrollTarget(rows(3, 4, 5), anchor, 2 * H)).toBe(0)
  })

  it('holds a line inside an expanded row while rows arrive and evict around it', () => {
    const same = (cursor: number, pane: string): MessageEntry =>
      message({ cursor, pane, text: 'same' })
    const lines = (entries: MessageEntry[]): ConsoleLine[] =>
      consoleLines({
        groups: collapseConsole([message({ cursor: 1 }), ...entries]),
        expanded: new Set([2])
      })
    const before = lines([same(2, first.id), same(3, second.id), same(4, third.id)])
    const anchor = anchorAt(before, 3 * H + 5)!
    expect(anchor).toMatchObject({ key: 'e3', cursor: 2 })

    const after = consoleLines({
      groups: collapseConsole([
        same(2, first.id),
        same(3, second.id),
        same(4, third.id),
        message({ cursor: 9 })
      ]),
      expanded: new Set([2])
    })
    expect(scrollTarget(after, anchor, 2 * H)).toBe(2 * H + 5)
  })

  it('counts within half a row of the bottom as the bottom', () => {
    expect(isAtBottom(100, 200, 100)).toBe(true)
    expect(isAtBottom(100 - H / 2, 200, 100)).toBe(true)
    expect(isAtBottom(100 - H, 200, 100)).toBe(false)
  })
})

describe('filtering by pane, level and text', () => {
  const entries: ConsoleEntry[] = [
    message({ cursor: 1, pane: first.id, level: 'error', text: 'Failed to fetch /api/rates' }),
    message({ cursor: 2, pane: second.id, level: 'error', text: 'Failed to fetch /api/rates' }),
    message({ cursor: 3, pane: third.id, level: 'error', text: 'Failed to fetch /api/rates' }),
    message({ cursor: 4, pane: first.id, level: 'log', text: 'ready' }),
    message({ cursor: 5, pane: second.id, level: 'warn', text: 'Slow image' }),
    {
      cursor: 6,
      time: at,
      pane: third.id,
      type: 'console.exception',
      rejection: false,
      text: 'Uncaught TypeError: menu is null',
      error: 'TypeError: menu is null',
      objects: [],
      location: null,
      stack: []
    }
  ]
  const cursors = (filter: Partial<ConsoleFilter>): number[] =>
    filterConsole(entries, { ...NO_CONSOLE_FILTER, ...filter }).map((entry) => entry.cursor)

  it('shows every entry with no filter, as the same array', () => {
    expect(isFiltering(NO_CONSOLE_FILTER)).toBe(false)
    expect(filterConsole(entries, NO_CONSOLE_FILTER)).toBe(entries)
  })

  it('narrows by pane on its own', () => {
    expect(cursors({ panes: new Set([first.id]) })).toEqual([1, 4])
  })

  it('narrows by level on its own, counting an exception as an error', () => {
    expect(cursors({ levels: new Set(['error']) })).toEqual([1, 2, 3, 6])
    expect(cursors({ levels: new Set(['warn', 'log']) })).toEqual([4, 5])
  })

  it('narrows by text on its own, ignoring case and surrounding space', () => {
    expect(cursors({ text: '  FAILED to ' })).toEqual([1, 2, 3])
    expect(cursors({ text: 'menu' })).toEqual([6])
  })

  it('matches text anywhere in the message, not only the line a row shows', () => {
    const long = [message({ cursor: 9, text: 'first line\nsecond line' })]
    expect(filterConsole(long, { ...NO_CONSOLE_FILTER, text: 'second' })).toHaveLength(1)
  })

  it('combines the three, each narrowing what the others leave', () => {
    expect(cursors({ panes: new Set([third.id]), levels: new Set(['error']) })).toEqual([3, 6])
    expect(
      cursors({ panes: new Set([third.id]), levels: new Set(['error']), text: 'fetch' })
    ).toEqual([3])
    expect(cursors({ panes: new Set([first.id]), levels: new Set(['warn']) })).toEqual([])
  })

  it('treats blank text as no filter', () => {
    expect(isFiltering({ ...NO_CONSOLE_FILTER, text: '   ' })).toBe(false)
    expect(cursors({ text: '   ' })).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('lets a pane filter hide a pane no longer in the project, and no filter show it', () => {
    const gone = [message({ cursor: 1, pane: 'gone' })]
    expect(filterConsole(gone, { ...NO_CONSOLE_FILTER, panes: new Set([first.id]) })).toEqual([])
    expect(filterConsole(gone, NO_CONSOLE_FILTER)).toEqual(gone)
  })

  it('gives a collapsed row only the badges of panes still in view', () => {
    const filter = { ...NO_CONSOLE_FILTER, panes: new Set([second.id, third.id]) }
    const [row] = collapseConsole(filterConsole(entries, filter)).map((group) =>
      consoleGroupRow(group, panes)
    )

    expect(row.badges.map((badge) => badge.id)).toEqual([second.id, third.id])
    expect(row.key).toBe(2)
  })

  it('brings back every retained entry, collapsed as before, once cleared', () => {
    const narrowed = {
      panes: new Set([first.id]),
      levels: new Set<ConsoleLevel>(['log']),
      text: 'r'
    }
    expect(cursors(narrowed)).toEqual([4])
    expect(collapseConsole(filterConsole(entries, NO_CONSOLE_FILTER))).toEqual(
      collapseConsole(entries)
    )
  })
})

describe('toggling one value of a filter', () => {
  const all = ['a', 'b', 'c']

  it('takes one value from everything, leaving the rest', () => {
    expect(toggleInSet(null, 'b', all)).toEqual(new Set(['a', 'c']))
  })

  it('adds a value back, and is everything again once all are back', () => {
    expect(toggleInSet(new Set(['a']), 'c', all)).toEqual(new Set(['a', 'c']))
    expect(toggleInSet(new Set(['a', 'c']), 'b', all)).toBeNull()
  })

  it('can take away the last value, which shows nothing rather than everything', () => {
    expect(toggleInSet(new Set(['a']), 'a', all)).toEqual(new Set())
  })
})

describe('wrapping a message', () => {
  const advances = { char: 1, measure: (text: string): number => text.length }
  it('breaks after the last space that fits, keeping every word whole', () => {
    expect(wrapText({ ...advances, text: 'the quick brown fox jumps', first: 10 })).toEqual([
      'the quick',
      'brown fox',
      'jumps'
    ])
  })

  it('breaks mid-word only when a word is longer than a line', () => {
    expect(wrapText({ ...advances, text: 'abcdefghijklmnop', first: 5 })).toEqual([
      'abcde',
      'fghij',
      'klmno',
      'p'
    ])
  })

  it('keeps the message’s own line breaks, blank lines included, and draws a tab as spaces', () => {
    expect(wrapText({ ...advances, text: 'first\n\n\tthird\r\nfourth', first: 20 })).toEqual([
      'first',
      '',
      '  third',
      'fourth'
    ])
  })

  it('fits the first line to the row and the rest to the wider lines beneath it', () => {
    expect(wrapText({ ...advances, text: 'aaa bbb ccc ddd eee', first: 4, rest: 8 })).toEqual([
      'aaa',
      'bbb ccc',
      'ddd eee'
    ])
  })

  it('fits grapheme advances, keeping combining marks and even over-wide emoji intact', () => {
    const widths = new Map([
      ['界', 1.5],
      ['e\u0301', 1],
      ['👩🏽‍💻', 4]
    ])
    const measure = (segment: string): number => widths.get(segment) ?? Infinity
    expect(wrapText({ text: '界界界e\u0301👩🏽‍💻x', first: 3, char: 1, measure })).toEqual([
      '界界',
      '界e\u0301',
      '👩🏽‍💻',
      'x'
    ])
  })

  it('reserves the measured location advance up to its cap, plus its gap', () => {
    const metrics: ConsoleMetrics = {
      char: 7,
      message: 700,
      locationMax: 140,
      gap: 8,
      measure: (text: string): number => (text === '界.js' ? 35 : 280)
    }
    expect(rowMessageWidth(null, metrics)).toBe(700)
    expect(rowMessageWidth('界.js', metrics)).toBe(657)
    expect(rowMessageWidth('x'.repeat(40), metrics)).toBe(552)
  })
})

describe('opening a row', () => {
  const metrics: ConsoleMetrics = {
    char: 1,
    measure: (text) => text.length,
    message: 10,
    locationMax: 4,
    gap: 0
  }
  const layout = (changes: Partial<ConsoleLayout> = {}): ConsoleLayout => ({
    wrap: false,
    metrics,
    objects: NO_OBJECTS,
    ...changes
  })
  const long = message({ cursor: 1, text: 'one two three four five six' })
  const short = message({ cursor: 2, text: 'short' })
  const groups = collapseConsole([long, short])
  const shape = (lines: ConsoleLine[]): string[] =>
    lines.map((line) =>
      line.kind === 'text'
        ? `${line.key} ${line.text}`
        : line.kind === 'group'
          ? `${line.key} ${line.head ?? '(clamped)'}`
          : line.key
    )

  it('stays clamped to one line until it is opened', () => {
    expect(shape(consoleLines({ groups, expanded: new Set(), layout: layout() }))).toEqual([
      'g1 (clamped)',
      'g2 (clamped)'
    ])
  })

  it('opened, shows its whole message, wrapped into lines of the row’s height beneath it', () => {
    expect(shape(consoleLines({ groups, expanded: new Set([1]), layout: layout() }))).toEqual([
      'g1 one two',
      't1:1 three four',
      't1:2 five six',
      'g2 (clamped)'
    ])
  })

  it('with wrapping on, shows every message whole without opening anything', () => {
    expect(
      shape(consoleLines({ groups, expanded: new Set(), layout: layout({ wrap: true }) }))
    ).toEqual([
      'g1 one two',
      't1:1 three four',
      't1:2 five six',
      // A message that fits has nothing beneath it.
      'g2 (clamped)'
    ])
  })

  it('opens only when it has more to show than it shows clamped', () => {
    const [longGroup, shortGroup] = groups
    expect(isOpenable(longGroup, layout())).toBe(true)
    expect(isOpenable(shortGroup, layout())).toBe(false)
    expect(isOpenable(collapseConsole([message({ objects: [0] })])[0], layout())).toBe(true)
    // Line breaks open a message whatever its width.
    expect(isOpenable(collapseConsole([message({ text: 'a\nb' })])[0])).toBe(true)
  })

  it('adds lines rather than height: every line, opened or not, is one row high', () => {
    const lines = consoleLines({ groups, expanded: new Set([1]), layout: layout({ wrap: true }) })
    // Placement is arithmetic over the line count, with nothing measured.
    expect(scrollTarget(lines, null, 0)).toBe(lines.length * CONSOLE_ROW_HEIGHT)
    expect(consoleRowHeight()).toBe(CONSOLE_ROW_HEIGHT)
  })
})

describe('reading a logged object in its row', () => {
  const logged = message({
    cursor: 5,
    text: 'order {id: 7, customer: {…}} 3',
    args: ['order', '{id: 7, customer: {…}}', '3'],
    objects: [1]
  })
  const groups = collapseConsole([logged])
  const root: ObjectNode = { entry: 5, arg: 1, path: [] }
  const customer: ObjectNode = { ...root, path: ['customer'] }
  const lines = (open: ObjectNode[], states: [ObjectNode, ObjectState][]): ConsoleLine[] =>
    consoleLines({
      groups,
      expanded: new Set([5]),
      layout: {
        wrap: false,
        metrics: null,
        objects: {
          open: new Set(open.map(objectKey)),
          states: new Map(states.map(([node, state]) => [objectKey(node), state]))
        }
      }
    })
  const read = (all: ConsoleLine[]): string[] =>
    all.flatMap((line) =>
      line.kind === 'object'
        ? [
            `${'  '.repeat(line.depth)}${line.name ?? '#'}: ${line.value}${line.expandable ? (line.open ? ' ▾' : ' ▸') : ''}`
          ]
        : line.kind === 'note'
          ? [`${'  '.repeat(line.depth)}(${line.note}${line.text ? `: ${line.text}` : ''})`]
          : []
    )

  it('lists each argument that was an object, closed, once the row is opened', () => {
    expect(read(lines([], []))).toEqual(['#: {id: 7, customer: {…}} ▸'])
    expect(read(consoleLines({ groups, expanded: new Set() }))).toEqual([])
  })

  it('places each object under its own pane and opens it independently', () => {
    const grouped = collapseConsole([logged, { ...logged, pane: first.id, cursor: 8 }])
    const secondRoot: ObjectNode = { ...root, entry: 8 }
    const shown = consoleLines({
      groups: grouped,
      expanded: new Set([5]),
      layout: {
        wrap: false,
        metrics: null,
        objects: { open: new Set([objectKey(secondRoot)]), states: new Map() }
      }
    })
    expect(shown).toMatchObject([
      { kind: 'group' },
      { kind: 'entry', entry: { cursor: 5 } },
      { kind: 'object', node: root, expandable: true, open: false },
      { kind: 'entry', entry: { cursor: 8 } },
      { kind: 'object', node: secondRoot, expandable: true, open: true },
      { kind: 'note', note: 'loading' }
    ])
    expect(shown.every((line) => line.cursor === grouped[0].cursor)).toBe(true)
  })

  it('allows the deepest valid request and shows its children without offering another request', () => {
    const chain: ObjectNode[] = Array.from({ length: MAX_EXPANSION_DEPTH + 2 }, (_, depth) => ({
      ...root,
      path: Array.from({ length: depth }, () => 'next')
    }))
    const state: ObjectState = {
      status: 'live',
      properties: [{ name: 'next', value: '{}', expandable: true }],
      truncated: false
    }
    const shown = lines(
      chain,
      chain.map((node) => [node, state])
    )
    expect(shown.slice(-2)).toMatchObject([
      { depth: MAX_EXPANSION_DEPTH, expandable: true, open: true },
      { depth: MAX_EXPANSION_DEPTH + 1, expandable: false, open: false }
    ])
  })

  it('keeps duplicate leaf names distinct and their keys stable when a sibling opens', () => {
    const state: ObjectState = {
      status: 'live',
      properties: [
        { name: 'Symbol(x)', value: '{}', expandable: true },
        { name: 'Symbol(x)', value: '1', expandable: false },
        { name: 'Symbol(x)', value: '2', expandable: false }
      ],
      truncated: false
    }
    const before = lines([root], [[root, state]]).map((line) => line.key)
    const after = lines([root, { ...root, path: ['Symbol(x)'] }], [[root, state]])
    expect(new Set(before).size).toBe(before.length)
    expect(after.filter((line) => line.kind !== 'note').map((line) => line.key)).toEqual(before)
  })

  it('reads as its properties once expanded, and nests', () => {
    const live: ObjectState = {
      status: 'live',
      properties: [
        { name: 'id', value: '7', expandable: false },
        { name: 'customer', value: "{name: 'Ada'}", expandable: true }
      ],
      truncated: false
    }
    const inner: ObjectState = {
      status: 'live',
      properties: [{ name: 'name', value: "'Ada'", expandable: false }],
      truncated: true
    }

    expect(
      read(
        lines(
          [root, customer],
          [
            [root, live],
            [customer, inner]
          ]
        )
      )
    ).toEqual([
      '#: {id: 7, customer: {…}} ▾',
      '  id: 7',
      "  customer: {name: 'Ada'} ▾",
      "    name: 'Ada'",
      '    (truncated)'
    ])
    // Each line keeps the row's cursor, so the list's order and anchoring hold.
    expect(new Set(lines([root], [[root, live]]).map((line) => line.cursor))).toEqual(new Set([5]))
  })

  it('says it is gone once its page has, rather than erroring or showing nothing', () => {
    expect(read(lines([root], [[root, { status: 'gone' }]]))).toEqual([
      '#: {id: 7, customer: {…}} ▾',
      '  (gone)'
    ])
  })

  it('says it is loading, failed or has no properties, each on a line of its own', () => {
    expect(read(lines([root], []))).toEqual(['#: {id: 7, customer: {…}} ▾', '  (loading)'])
    expect(read(lines([root], [[root, { status: 'failed', message: 'boom' }]]))).toContain(
      '  (failed: boom)'
    )
    expect(
      read(lines([root], [[root, { status: 'live', properties: [], truncated: false }]]))
    ).toContain('  (empty)')
  })

  it('reads what an exception threw as its one object', () => {
    const thrown = collapseConsole([
      {
        cursor: 9,
        time: at,
        pane: first.id,
        type: 'console.exception',
        rejection: false,
        text: 'Uncaught Error: nope',
        error: 'Error: nope',
        objects: [0],
        location: null,
        stack: []
      }
    ])
    const opened = consoleLines({ groups: thrown, expanded: new Set([9]) })
    expect(opened.find((line) => line.kind === 'object')).toMatchObject({
      node: { entry: 9, arg: 0, path: [] },
      value: 'Error: nope'
    })
  })
})
