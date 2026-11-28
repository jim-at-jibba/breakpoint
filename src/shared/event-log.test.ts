import { describe, expect, it } from 'vitest'
import {
  CONSOLE_LEVELS,
  ENTRIES_PER_READ,
  EventLog,
  isChange,
  MAX_ENTRY_TEXT_BYTES,
  type ConsoleEntryBody,
  type ConsoleLevel,
  type Entry,
  type EntryBody,
  type EntryOf,
  type ProjectEntryBody,
  type StackFrame
} from './event-log'
import { encodeLine, LineBuffer, MAX_FRAME_BYTES, MAX_REQUEST_ID_BYTES, success } from './protocol'

function failure(path: string): Extract<ProjectEntryBody, { type: 'project.openFailed' }> {
  return {
    type: 'project.openFailed',
    path,
    code: 'PROJECT_UNREADABLE',
    message: `${path}: written by a newer Breakpoint`
  }
}

/** The failures these tests append, read back as what they are. */
function asFailure(entry: Entry | undefined): EntryOf<'project.openFailed'> {
  if (entry?.type !== 'project.openFailed') throw new Error(`not a failure: ${entry?.type}`)
  return entry
}

function cursors(entries: readonly Entry[]): number[] {
  return entries.map((entry) => entry.cursor)
}

describe('the cursor', () => {
  it('starts before the first entry, so a reader can ask from zero', () => {
    const log = new EventLog()
    expect(log.cursor).toBe(0)
    expect(log.read()).toEqual({ entries: [], cursor: 0 })
  })

  it('advances by one per entry, whatever the entry is tagged with', () => {
    const log = new EventLog()
    expect(log.append(null, failure('/shop')).cursor).toBe(1)
    expect(log.append('pane-1', failure('/store')).cursor).toBe(2)
    expect(log.append(null, failure('/other')).cursor).toBe(3)
    expect(log.cursor).toBe(3)
  })

  it('returns only what followed the cursor asked from', () => {
    const log = new EventLog()
    for (const path of ['/a', '/b', '/c']) log.append(null, failure(path))

    expect(cursors(log.read({ since: 0 }).entries)).toEqual([1, 2, 3])
    expect(cursors(log.read({ since: 1 }).entries)).toEqual([2, 3])
    expect(cursors(log.read({ since: 3 }).entries)).toEqual([])
  })

  it('orders entries across panes by position, not by the buffer they sit in', () => {
    const log = new EventLog()
    log.append('pane-1', failure('/a'))
    log.append(null, failure('/b'))
    log.append('pane-2', failure('/c'))
    log.append('pane-1', failure('/d'))

    const { entries } = log.read()
    expect(cursors(entries)).toEqual([1, 2, 3, 4])
    expect(entries.map((entry) => entry.pane)).toEqual(['pane-1', null, 'pane-2', 'pane-1'])
  })

  it('reports the position to ask from next, so a caller never has to read the last entry', () => {
    const log = new EventLog()
    log.append(null, failure('/a'))
    log.append(null, failure('/b'))

    expect(log.read({ since: 0 }).cursor).toBe(2)
    expect(log.read({ since: 2 }).cursor).toBe(2)
  })
})

describe('an entry', () => {
  it('assigns fresh metadata even when an existing entry supplies the body', () => {
    const log = new EventLog()
    const first = log.append('pane-1', failure('/shop'))
    const second = log.append('pane-2', first)
    expect(second).toMatchObject({ cursor: 2, pane: 'pane-2', path: '/shop' })
    expect(log.cursor).toBe(2)
  })

  it('cannot be rewritten through append or read results', () => {
    const log = new EventLog()
    const appended = log.append(null, failure('/shop'))
    expect(Reflect.set(appended, 'cursor', 9000)).toBe(false)
    const read = log.read()
    expect(Reflect.set(asFailure(read.entries[0]), 'message', 'rewritten')).toBe(false)
    expect(Reflect.set(read.entries, '0', appended)).toBe(false)
    expect(Reflect.set(read, 'cursor', 9000)).toBe(false)
    expect(log.read()).toEqual({ entries: [appended], cursor: 1 })
    expect(appended.message).toBe('/shop: written by a newer Breakpoint')
  })

  it('carries the pane it came from', () => {
    const log = new EventLog()
    expect(log.append('pane-1', failure('/shop'))).toMatchObject({ pane: 'pane-1' })
  })

  it('is explicitly untagged when the app itself produced it', () => {
    const log = new EventLog()
    expect(log.append(null, failure('/shop'))).toMatchObject({ pane: null })
  })

  it('carries what happened and when', () => {
    const log = new EventLog({ now: () => 1_700_000_000_000 })
    expect(log.append(null, failure('/shop'))).toEqual({
      cursor: 1,
      time: 1_700_000_000_000,
      pane: null,
      type: 'project.openFailed',
      path: '/shop',
      code: 'PROJECT_UNREADABLE',
      message: '/shop: written by a newer Breakpoint'
    })
  })
})

describe('a read too large to carry', () => {
  it('keeps text at the encoded limit intact and marks only fields that exceed it', () => {
    const log = new EventLog()
    const path = 'x'.repeat(MAX_ENTRY_TEXT_BYTES - 2)
    log.append(null, { ...failure(path), message: `${path}x` })
    const entry = asFailure(log.read().entries[0])
    expect(entry.path).toBe(path)
    expect(entry.message).toBe(path)
    expect(entry.truncated).toEqual(['message'])
  })

  it.each(['é', '\n', '😀'])(
    'pages by serialized bytes including %j and the envelope',
    (text: string) => {
      const log = new EventLog({ limit: 150 })
      for (let index = 0; index < 151; index += 1) {
        log.append(null, failure(`/${index}/${text.repeat(3000)}`))
      }
      const id = 'x'.repeat(MAX_REQUEST_ID_BYTES - 2)
      const seen: number[] = []
      let since = 0
      let pages = 0
      while (true) {
        const read = log.read({ since })
        const frame = encodeLine(success(id, read))
        expect(Buffer.byteLength(frame) - 1).toBeLessThanOrEqual(MAX_FRAME_BYTES)
        expect(new LineBuffer().push(frame)).toHaveLength(1)
        if (since === 0) expect(read.droppedBefore).toBe(2)
        else expect(read.droppedBefore).toBeUndefined()
        if (read.entries.length === 0) break
        expect(read.cursor).toBeGreaterThan(since)
        expect(read.entries.at(-1)?.cursor).toBe(read.cursor)
        seen.push(...cursors(read.entries))
        since = read.cursor
        pages += 1
      }
      expect(pages).toBeGreaterThan(1)
      expect(seen).toEqual(Array.from({ length: 150 }, (_, index: number) => index + 2))
    }
  )

  it.each(['x', '\u0000', '😀'])(
    'marks oversized text with %j without changing stored history',
    (text: string) => {
      const log = new EventLog()
      const original = log.append(null, failure(`/${text.repeat(600_000)}`))
      const read = log.read()
      const entry = asFailure(read.entries[0])
      expect(entry.truncated).toEqual(['path', 'message'])
      expect(Buffer.byteLength(JSON.stringify(entry.path))).toBeLessThanOrEqual(
        MAX_ENTRY_TEXT_BYTES
      )
      expect(Buffer.byteLength(JSON.stringify(entry.message))).toBeLessThanOrEqual(
        MAX_ENTRY_TEXT_BYTES
      )
      expect(original.path.startsWith(entry.path)).toBe(true)
      expect(original.message.startsWith(entry.message)).toBe(true)
      expect(entry.path).not.toMatch(/[\uD800-\uDBFF]$/)
      expect(original.path).toBe(`/${text.repeat(600_000)}`)
      expect(original.truncated).toBeUndefined()
      expect(Reflect.set(entry, 'message', 'rewritten')).toBe(false)
      expect(Object.isFrozen(entry.truncated)).toBe(true)
      expect(read.cursor).toBe(1)
      expect(new LineBuffer().push(encodeLine(success('1', read)))).toHaveLength(1)
      expect(log.read({ since: read.cursor })).toEqual({ entries: [], cursor: 1 })
    }
  )

  it('does not silently skip an entry whose pane identity cannot fit', () => {
    const log = new EventLog()
    log.append('x'.repeat(MAX_FRAME_BYTES), failure('/shop'))
    expect(() => log.read()).toThrow('entry metadata exceeds the log read byte limit')
    expect(log.cursor).toBe(1)
  })

  it('returns as much as one read carries and leaves its cursor where it stopped', () => {
    const log = new EventLog()
    for (let index = 0; index < ENTRIES_PER_READ + 10; index += 1) {
      log.append(null, failure(`/${index}`))
    }

    const first = log.read()
    expect(first.entries).toHaveLength(ENTRIES_PER_READ)
    expect(first.cursor).toBe(ENTRIES_PER_READ)
    expect(first.entries.at(-1)?.cursor).toBe(first.cursor)

    // Asking again from there finishes the log, and the cursor is the head once it fits.
    const rest = log.read({ since: first.cursor })
    expect(cursors(rest.entries)).toEqual(
      Array.from({ length: 10 }, (_, index) => ENTRIES_PER_READ + index + 1)
    )
    expect(rest.cursor).toBe(log.cursor)
    expect(log.read({ since: rest.cursor }).entries).toEqual([])
  })

  it('still says what was evicted, so truncation cannot be read as silence', () => {
    const log = new EventLog({ limit: ENTRIES_PER_READ + 5 })
    for (let index = 0; index < ENTRIES_PER_READ + 10; index += 1) {
      log.append('pane-1', failure(`/${index}`))
    }

    const read = log.read({ since: 0 })
    expect(read.droppedBefore).toBe(6)
    expect(read.entries).toHaveLength(ENTRIES_PER_READ)
    expect(read.entries[0].cursor).toBe(6)
  })
})

describe('an entry by its cursor', () => {
  it('is the entry as stored, from whichever pane it came, and nothing once evicted', () => {
    const log = new EventLog({ limit: 3 })
    const first = log.append('pane-1', failure('/a'))
    const untagged = log.append(null, failure('/app'))
    for (const path of ['/b', '/c', '/d']) log.append('pane-1', failure(path))
    const other = log.append('pane-2', failure('/e'))

    expect(log.at(untagged.cursor)).toBe(untagged)
    expect(log.at(other.cursor)).toBe(other)
    expect(log.at(4)?.cursor).toBe(4)
    expect(log.at(first.cursor)).toBeUndefined()
    expect(log.at(0)).toBeUndefined()
    expect(log.at(99)).toBeUndefined()
  })
})

describe('eviction', () => {
  it('drops the oldest of a pane past the limit and leaves other panes alone', () => {
    const log = new EventLog({ limit: 3 })
    for (const path of ['/a', '/b', '/c', '/d']) log.append('pane-1', failure(path))
    const untagged = log.append(null, failure('/app'))

    const { entries } = log.read()
    expect(cursors(entries)).toEqual([2, 3, 4, 5])
    expect(entries.at(-1)).toEqual(untagged)
  })

  it('tells a reader whose start was evicted, rather than handing it a short list', () => {
    const log = new EventLog({ limit: 3 })
    for (const path of ['/a', '/b', '/c', '/d', '/e']) log.append('pane-1', failure(path))

    const read = log.read({ since: 1 })
    expect(cursors(read.entries)).toEqual([3, 4, 5])
    // Positions 2 and below are gone; from 3 on this read is everything there was.
    expect(read.droppedBefore).toBe(3)
  })

  it('says nothing to a reader that already had what was evicted', () => {
    const log = new EventLog({ limit: 3 })
    for (const path of ['/a', '/b', '/c', '/d']) log.append('pane-1', failure(path))

    // Position 1 is gone, but a reader asking from 1 had it and missed nothing after it.
    expect(log.read({ since: 1 }).droppedBefore).toBeUndefined()
    expect(log.read({ since: 0 }).droppedBefore).toBe(2)
  })

  it('distinguishes a quiet log from a read whose start was evicted', () => {
    const log = new EventLog({ limit: 3 })
    for (const path of ['/a', '/b', '/c', '/d', '/e']) log.append('pane-1', failure(path))

    // Nothing after the head: no entries and no marker, which is silence.
    expect(log.read({ since: 5 })).toEqual({ entries: [], cursor: 5 })
    // Too slow: the marker says so, and a truncated read is never the empty one above.
    const truncated = log.read({ since: 0 })
    expect(truncated.droppedBefore).toBe(3)
    expect(cursors(truncated.entries)).toEqual([3, 4, 5])
  })

  it('reports eviction from the pane that fell behind furthest', () => {
    const log = new EventLog({ limit: 2 })
    log.append('pane-1', failure('/a'))
    log.append('pane-2', failure('/b'))
    log.append('pane-1', failure('/c'))
    log.append('pane-1', failure('/d'))

    // pane-1 evicted position 1; pane-2 has evicted nothing, and its entry still reads.
    const read = log.read({ since: 0 })
    expect(cursors(read.entries)).toEqual([2, 3, 4])
    expect(read.droppedBefore).toBe(2)
  })

  it('holds ten thousand entries per pane before it evicts anything', () => {
    const log = new EventLog()
    for (let index = 0; index < 10_000; index += 1) log.append('pane-1', failure(`/${index}`))

    // The oldest is still the first thing that happened, and nothing is marked lost.
    const full = log.read({ since: 0 })
    expect(full.entries[0].cursor).toBe(1)
    expect(full.droppedBefore).toBeUndefined()

    log.append('pane-1', failure('/one-too-many'))
    const after = log.read({ since: 0 })
    expect(after.entries[0].cursor).toBe(2)
    expect(after.droppedBefore).toBe(2)
  })
})

function said(level: ConsoleLevel, text: string = level): ConsoleEntryBody {
  return {
    type: 'console.message',
    level,
    source: 'console',
    text,
    args: [text],
    objects: [],
    url: null,
    location: null,
    stack: []
  }
}

const THROWN: ConsoleEntryBody = {
  type: 'console.exception',
  rejection: false,
  text: 'Uncaught TypeError: x is undefined',
  error: 'TypeError: x is undefined',
  objects: [],
  location: null,
  stack: []
}

describe('a filtered read', () => {
  it('reads one pane, leaving out every other pane and the app', () => {
    const log = new EventLog()
    log.append('pane-1', said('log'))
    log.append('pane-2', said('log'))
    log.append(null, failure('/a'))
    log.append('pane-1', said('warn'))

    const read = log.read({ pane: 'pane-1' })
    expect(cursors(read.entries)).toEqual([1, 4])
    expect(read.cursor).toBe(4)
  })

  it('reads a level and everything more severe, and nothing without a level', () => {
    const log = new EventLog()
    for (const level of CONSOLE_LEVELS) log.append('pane-1', said(level))
    log.append('pane-1', { type: 'pane.loaded', url: 'http://127.0.0.1:5173/' })
    log.append('pane-1', THROWN)

    expect(log.read({ level: 'warn' }).entries.map((entry) => entry.type)).toEqual([
      'console.message',
      'console.message',
      'console.exception'
    ])
    expect(cursors(log.read({ level: 'debug' }).entries)).toEqual([1, 2, 3, 4, 5, 7])
  })

  it('reads only errors: what was thrown, said at error level, or failed to load or open', () => {
    const log = new EventLog()
    log.append('pane-1', said('warn'))
    log.append('pane-1', said('error'))
    log.append('pane-1', THROWN)
    log.append('pane-1', { type: 'pane.loadFailed', url: '/', code: -102, message: 'refused' })
    log.append(null, failure('/a'))
    log.append('pane-1', { type: 'pane.loaded', url: '/' })

    expect(cursors(log.read({ errors: true }).entries)).toEqual([2, 3, 4, 5])
    expect(log.read({ errors: true })).toEqual(log.read({ level: 'error' }))
  })

  it('combines its filters, and each with the cursor', () => {
    const log = new EventLog()
    log.append('pane-1', said('error'))
    log.append('pane-2', said('error'))
    log.append('pane-1', said('log'))
    log.append('pane-1', THROWN)

    expect(cursors(log.read({ pane: 'pane-1', errors: true }).entries)).toEqual([1, 4])
    expect(cursors(log.read({ since: 1, pane: 'pane-1', errors: true }).entries)).toEqual([4])
  })

  it('finds an error past a thousand other entries, because it filters before the limit', () => {
    const log = new EventLog()
    for (let index = 0; index < ENTRIES_PER_READ * 2; index += 1) {
      log.append('pane-1', said('debug', `noise ${index}`))
    }
    log.append('pane-2', THROWN)

    const read = log.read({ errors: true })
    expect(cursors(read.entries)).toEqual([ENTRIES_PER_READ * 2 + 1])
    expect(read.cursor).toBe(log.cursor)
  })

  it('finds an error past the byte budget, for the same reason', () => {
    const log = new EventLog()
    // Each at the text limit, so a handful fill a read before its entry count does.
    const big = 'x'.repeat(MAX_ENTRY_TEXT_BYTES)
    const count = Math.ceil(MAX_FRAME_BYTES / MAX_ENTRY_TEXT_BYTES) + 1
    for (let index = 0; index < count; index += 1) log.append('pane-1', said('log', big))
    log.append('pane-1', THROWN)

    expect(log.read().entries.length).toBeLessThan(count)
    expect(cursors(log.read({ errors: true }).entries)).toEqual([count + 1])
  })

  it('stops at the limit counting only what matched, and leaves its cursor there', () => {
    const log = new EventLog()
    for (let index = 0; index < ENTRIES_PER_READ + 5; index += 1) {
      log.append('pane-1', said('error'))
      log.append('pane-2', said('log'))
    }

    const first = log.read({ pane: 'pane-1' })
    expect(first.entries).toHaveLength(ENTRIES_PER_READ)
    expect(first.cursor).toBe(first.entries.at(-1)?.cursor)
    expect(log.read({ pane: 'pane-1', since: first.cursor }).entries).toHaveLength(5)
  })

  it('answers a pane that never said anything with a quiet read', () => {
    const log = new EventLog()
    log.append('pane-1', said('log'))
    expect(log.read({ pane: 'pane-9' })).toEqual({ entries: [], cursor: 1 })
  })
})

describe('a read of changes', () => {
  const origins = ['http://127.0.0.1:5173']
  const CHANGES: readonly EntryBody[] = [
    THROWN,
    { ...THROWN, rejection: true, text: 'Uncaught (in promise) boom' },
    said('error'),
    {
      type: 'console.message',
      level: 'error',
      source: 'network',
      text: 'Failed to load resource: 500',
      args: [],
      objects: [],
      url: '/api',
      location: null,
      stack: []
    },
    { type: 'pane.loadFailed', url: '/', code: -102, message: 'refused' },
    { type: 'pane.attachFailed', attempt: 2, retrying: false, message: 'already attached' },
    { type: 'pane.detached', reason: 'target closed' },
    { type: 'pane.consoleFailed', message: 'Runtime.enable: refused' },
    {
      type: 'pane.geometryMismatch',
      expected: { width: 390, height: 844 },
      measured: { width: 390, height: 800 },
      message: 'drawn 44px short'
    },
    { type: 'pane.geometryMatched' },
    { type: 'pane.emulationFailed', capability: 'userAgent', message: 'refused' },
    { type: 'pane.emulationRecovered', capability: 'userAgent' },
    { type: 'pane.loaded', url: '/next' },
    { type: 'project.navigated', url: '/next' },
    { type: 'project.navigationRefused', url: 'https://example.com/' },
    failure('/a'),
    { type: 'certificate.prompted', host: 'h', fingerprint: 'f', error: 'e', url: '/' }
  ]
  const ACTIONS: readonly EntryBody[] = [
    said('debug'),
    said('log'),
    said('info'),
    said('warn'),
    { type: 'pane.resized', width: 844, height: 390 },
    { type: 'project.zoomChanged', zoom: 'fit' },
    { type: 'project.layoutChanged', layout: 'focus', focusedPane: 'pane-1' },
    { type: 'project.originsChanged', origins },
    { type: 'pane.emulationChanged', changes: { colorScheme: 'dark' } },
    { type: 'pane.added', width: 390, height: 844, preset: 'mobile' },
    { type: 'pane.removed' },
    { type: 'pane.created', url: '/' },
    { type: 'pane.attached', attempt: 1 },
    { type: 'pane.destroyed' },
    { type: 'certificate.trusted', host: 'h', fingerprint: 'f', error: 'e', reason: 'developer' },
    { type: 'certificate.refused', host: 'h', fingerprint: 'f', error: 'e' },
    { type: 'certificate.forgotten', host: 'h', fingerprint: 'f' }
  ]

  it('reads what went wrong and where the page went, and nothing the developer did', () => {
    const log = new EventLog()
    // Interleaved, so a filter that passed a run of either would be caught.
    const all = [...CHANGES, ...ACTIONS]
    for (const [index, body] of all.entries()) log.append(index % 2 ? 'pane-1' : null, body)

    expect(log.read({ changes: true }).entries.map((entry) => entry.type)).toEqual(
      CHANGES.map((body) => body.type)
    )
  })

  it('names each kind a change or not, one by one', () => {
    for (const body of CHANGES) expect(isChange(body), body.type).toBe(true)
    for (const body of ACTIONS) expect(isChange(body), body.type).toBe(false)
  })

  it('combines with the other filters and the cursor', () => {
    const log = new EventLog()
    log.append('pane-1', THROWN)
    log.append('pane-2', THROWN)
    log.append('pane-1', { type: 'pane.resized', width: 1, height: 1 })
    log.append('pane-1', { type: 'pane.loaded', url: '/' })

    expect(cursors(log.read({ changes: true, pane: 'pane-1' }).entries)).toEqual([1, 4])
    expect(cursors(log.read({ changes: true, since: 1 }).entries)).toEqual([2, 4])
    expect(cursors(log.read({ changes: true, errors: true }).entries)).toEqual([1, 2])
  })

  it('finds a change past a thousand actions, because it filters before the limit', () => {
    const log = new EventLog()
    for (let index = 0; index < ENTRIES_PER_READ * 2; index += 1) {
      log.append('pane-1', { type: 'pane.resized', width: index + 1, height: 1 })
    }
    log.append('pane-1', THROWN)

    expect(cursors(log.read({ changes: true }).entries)).toEqual([ENTRIES_PER_READ * 2 + 1])
  })

  it('reports dropped-before exactly as every other read does', () => {
    const log = new EventLog({ limit: 2 })
    log.append('pane-1', THROWN)
    log.append('pane-1', said('log'))
    log.append('pane-1', said('log'))

    expect(log.read({ changes: true })).toEqual({ entries: [], cursor: 3, droppedBefore: 2 })
    expect(log.read({ changes: true, since: 2 })).toEqual({ entries: [], cursor: 3 })
  })
})

describe('a filtered read whose start was evicted', () => {
  it('still says so, even when nothing left in the log matches', () => {
    const log = new EventLog({ limit: 2 })
    log.append('pane-1', said('error'))
    log.append('pane-1', said('log'))
    log.append('pane-1', said('log'))

    // The error was the evicted entry. Empty, but not quiet: the marker says why.
    expect(log.read({ errors: true })).toEqual({ entries: [], cursor: 3, droppedBefore: 2 })
  })

  it('is told apart from an empty filtered read of a log that lost nothing', () => {
    const log = new EventLog({ limit: 2 })
    log.append('pane-1', said('log'))
    log.append('pane-1', said('log'))

    expect(log.read({ errors: true })).toEqual({ entries: [], cursor: 2 })
  })

  it('reading one pane, answers for that pane’s evictions and not another’s', () => {
    const log = new EventLog({ limit: 1 })
    log.append('pane-1', said('log'))
    log.append('pane-1', said('log'))
    log.append('pane-2', said('log'))

    expect(log.read({ pane: 'pane-2' })).not.toHaveProperty('droppedBefore')
    expect(log.read({ pane: 'pane-1' }).droppedBefore).toBe(2)
  })
})

describe('a read of a window of time', () => {
  function clocked(): { log: EventLog; at: (time: number) => void } {
    let now = 0
    return {
      log: new EventLog({ limit: 2, now: () => now }),
      at: (time) => {
        now = time
      }
    }
  }

  it('returns the entries appended within that many milliseconds of now', () => {
    const { log, at } = clocked()
    at(1_000)
    log.append('pane-1', said('log'))
    at(5_000)
    log.append('pane-2', said('log'))
    at(9_000)
    log.append('pane-3', said('log'))
    at(10_000)

    expect(cursors(log.read({ within: 5_000 }).entries)).toEqual([2, 3])
    expect(cursors(log.read({ within: 60_000 }).entries)).toEqual([1, 2, 3])
    expect(log.read({ within: 500 })).toEqual({ entries: [], cursor: 3 })
  })

  it('narrows a cursor rather than replacing it', () => {
    const { log, at } = clocked()
    at(1_000)
    log.append('pane-1', said('log'))
    log.append('pane-2', said('log'))
    at(2_000)

    expect(cursors(log.read({ since: 1, within: 10_000 }).entries)).toEqual([2])
  })

  it('says when an entry inside the window was evicted', () => {
    const { log, at } = clocked()
    at(1_000)
    log.append('pane-1', said('log'))
    at(8_000)
    log.append('pane-1', said('log'))
    log.append('pane-1', said('log'))
    at(10_000)

    // Position 1 went, but it was older than the window: this read has missed nothing.
    expect(log.read({ within: 5_000 })).not.toHaveProperty('droppedBefore')
    expect(log.read({ within: 60_000 }).droppedBefore).toBe(2)
  })

  it('still says so when the clock stepped back between the entries it evicted', () => {
    const { log, at } = clocked()
    at(9_000)
    log.append('pane-1', said('log'))
    at(1_000)
    log.append('pane-1', said('log'))
    log.append('pane-1', said('log'))
    log.append('pane-1', said('log'))
    at(10_000)

    // The newest eviction is older than the window; an earlier one is inside it.
    expect(log.read({ within: 5_000 }).droppedBefore).toBe(3)
  })
})

describe('pane lifecycle entries', () => {
  it('carry the pane they came from and what happened to it', () => {
    const log = new EventLog({ now: () => 1_700_000_000_000 })
    expect(log.append('pane-1', { type: 'pane.loaded', url: 'http://127.0.0.1:5173/' })).toEqual({
      cursor: 1,
      time: 1_700_000_000_000,
      pane: 'pane-1',
      type: 'pane.loaded',
      url: 'http://127.0.0.1:5173/'
    })
    expect(
      log.append('pane-1', {
        type: 'pane.attachFailed',
        attempt: 1,
        retrying: true,
        message: 'Debugger is already attached to the target'
      })
    ).toMatchObject({ cursor: 2, pane: 'pane-1', attempt: 1, retrying: true })
  })

  it('copy only their own fields when another entry supplies the body', () => {
    const log = new EventLog()
    const long = log.append('pane-1', { type: 'pane.loaded', url: `/${'x'.repeat(600_000)}` })
    const [read] = log.read().entries
    const again = log.append('pane-2', read)
    expect(again).not.toHaveProperty('truncated')
    expect(again).toMatchObject({ cursor: 2, pane: 'pane-2', type: 'pane.loaded' })
    expect(Object.keys(long).sort()).toEqual(['cursor', 'pane', 'time', 'type', 'url'])
  })

  it('shorten a long URL on read and say so', () => {
    const log = new EventLog()
    log.append('pane-1', {
      type: 'pane.loadFailed',
      url: `http://127.0.0.1/${'x'.repeat(600_000)}`,
      code: -102,
      message: 'ERR_CONNECTION_REFUSED'
    })
    const [entry] = log.read().entries
    expect(entry.truncated).toEqual(['url'])
    expect(entry).toMatchObject({ code: -102, message: 'ERR_CONNECTION_REFUSED' })
  })

  it('keep a navigation untagged, and shorten a long URL on read', () => {
    const log = new EventLog()
    const entry = log.append(null, { type: 'project.navigated', url: 'http://localhost:3000/' })
    expect(entry).toMatchObject({ pane: null, type: 'project.navigated' })
    expect(Object.keys(entry).sort()).toEqual(['cursor', 'pane', 'time', 'type', 'url'])

    log.append(null, {
      type: 'project.navigationRefused',
      url: `https://evil.example.com/${'x'.repeat(600_000)}`
    })
    expect(log.read({ since: 1 }).entries[0].truncated).toEqual(['url'])
  })

  it("keep an origin list immutable and copied off the caller's array", () => {
    const log = new EventLog()
    const origins = ['http://localhost:3000']
    const entry = log.append(null, { type: 'project.originsChanged', origins })
    origins.push('https://evil.example.com')
    expect(entry.type === 'project.originsChanged' && entry.origins).toEqual([
      'http://localhost:3000'
    ])
    expect(entry.type === 'project.originsChanged' && Object.isFrozen(entry.origins)).toBe(true)
  })

  it('keep a geometry mismatch immutable down to the sizes it reports', () => {
    const log = new EventLog()
    const entry = log.append('pane-1', {
      type: 'pane.geometryMismatch',
      expected: { width: 390, height: 844 },
      measured: { width: 390, height: 150 },
      message: 'drawn 390×150, declared 390×844 at this zoom'
    })
    expect(entry.type === 'pane.geometryMismatch' && Object.isFrozen(entry.measured)).toBe(true)
  })
})

describe('console entries', () => {
  const huge = 'x'.repeat(600_000)

  function frame(url: string, line = 1): StackFrame {
    return { function: 'render', url, line, column: 7, resolution: 'failed', path: null }
  }

  function message(changes: Partial<EntryOf<'console.message'>> = {}): ConsoleEntryBody {
    return {
      type: 'console.message',
      level: 'log',
      source: 'console',
      text: 'hello',
      args: ['hello'],
      objects: [],
      url: null,
      location: {
        url: 'http://localhost:3000/app.js',
        line: 1,
        column: 7,
        resolution: 'failed',
        path: null
      },
      stack: [frame('http://localhost:3000/app.js')],
      ...changes
    }
  }

  function withinLimit(value: unknown): boolean {
    return Buffer.byteLength(JSON.stringify(value)) <= MAX_ENTRY_TEXT_BYTES
  }

  it('are frozen down to their frames, and copied off what the caller passed', () => {
    const log = new EventLog()
    const args = ['hello']
    const entry = log.append('pane-1', message({ args }))
    args.push('later')
    if (entry.type !== 'console.message') throw new Error(entry.type)
    expect(entry.args).toEqual(['hello'])
    expect(Object.isFrozen(entry.args)).toBe(true)
    expect(Object.isFrozen(entry.location)).toBe(true)
    expect(Object.isFrozen(entry.stack)).toBe(true)
    expect(Object.isFrozen(entry.stack[0])).toBe(true)
  })

  it('shorten their text and every preview on read, and say which fields', () => {
    const log = new EventLog()
    log.append('pane-1', message({ text: huge, args: [huge, 'second'] }))
    const [entry] = log.read().entries
    if (entry.type !== 'console.message') throw new Error(entry.type)
    expect(entry.truncated).toEqual(['text', 'args'])
    expect(withinLimit(entry.text)).toBe(true)
    // One budget for the whole list, so a page logging a thousand arguments cannot break a read.
    expect(withinLimit(entry.args)).toBe(true)
    expect(entry.args).toHaveLength(1)
    expect(huge.startsWith(entry.args[0])).toBe(true)
  })

  it('bound the number of previews as well as their length', () => {
    const log = new EventLog()
    const args = Array.from({ length: 100_000 }, () => '')
    log.append('pane-1', message({ args, objects: args.map((_, index) => index) }))
    const [entry] = log.read().entries
    if (entry.type !== 'console.message') throw new Error(entry.type)
    expect(entry.truncated).toEqual(['args', 'objects'])
    expect(withinLimit(entry.objects)).toBe(true)
    expect(entry.objects.at(-1)).toBeLessThan(entry.args.length)
    expect(withinLimit(entry.args)).toBe(true)
    expect(entry.args.length).toBeGreaterThan(1)
  })

  it('shorten a stack by frames, and a location by its URL', () => {
    const log = new EventLog()
    const url = `http://localhost:3000/${huge}`
    log.append('pane-1', {
      type: 'console.exception',
      rejection: false,
      text: `Uncaught Error: ${huge}`,
      error: `Error: ${huge}`,
      objects: [],
      location: { url, line: 3, column: 1, resolution: 'failed', path: null },
      stack: [frame(url, 3), frame('http://localhost:3000/a.js', 9)]
    })
    const [entry] = log.read().entries
    if (entry.type !== 'console.exception') throw new Error(entry.type)
    expect(entry.truncated).toEqual(['text', 'error', 'location', 'stack'])
    for (const field of [entry.text, entry.error, entry.location, entry.stack]) {
      expect(withinLimit(field)).toBe(true)
    }
    // A location keeps its line and column, and the first frame is never dropped.
    expect(entry.location).toMatchObject({ line: 3, column: 1, resolution: 'failed', path: null })
    expect(entry.stack).toHaveLength(1)
    expect(entry.stack[0]).toMatchObject({ line: 3, function: 'render' })
    expect(url.startsWith(entry.stack[0].url)).toBe(true)
  })

  it('keep a resolved location resolved, shortening its path along with its URL', () => {
    const log = new EventLog()
    const path = `src/${huge}.ts`
    const url = `http://localhost:5173/${path}`
    const resolved = { url, line: 3, column: 1, resolution: 'resolved', path } as const
    log.append('pane-1', message({ location: resolved, stack: [{ ...resolved, function: 'f' }] }))
    const [entry] = log.read().entries
    if (entry.type !== 'console.message') throw new Error(entry.type)
    expect(entry.truncated).toEqual(['location', 'stack'])
    expect(withinLimit(entry.location)).toBe(true)
    expect(withinLimit(entry.stack)).toBe(true)
    expect(entry.location).toMatchObject({ line: 3, column: 1, resolution: 'resolved' })
    expect(path.startsWith(entry.location?.path ?? '-')).toBe(true)
    expect(entry.stack[0]).toMatchObject({ line: 3, resolution: 'resolved', function: 'f' })
    expect(path.startsWith(entry.stack[0].path ?? '-')).toBe(true)
  })

  it('keep a long stack of short frames to as many frames as fit', () => {
    const log = new EventLog()
    const url = `http://localhost:3000/${'x'.repeat(2_000)}.js`
    log.append(
      'pane-1',
      message({ stack: Array.from({ length: 32 }, (_, line) => frame(url, line)) })
    )
    const [entry] = log.read().entries
    if (entry.type !== 'console.message') throw new Error(entry.type)
    expect(entry.truncated).toEqual(['stack'])
    expect(withinLimit(entry.stack)).toBe(true)
    expect(entry.stack.map((each) => each.line)).toEqual(
      Array.from({ length: entry.stack.length }, (_, line) => line)
    )
  })

  it('leave an entry that fits exactly as it was stored', () => {
    const log = new EventLog()
    const stored = log.append('pane-1', message())
    expect(log.read().entries[0]).toBe(stored)
  })
})

describe('listening to appends', () => {
  const said = {
    type: 'console.message',
    level: 'log',
    source: 'console',
    text: 'hi',
    args: ['hi'],
    objects: [],
    url: null,
    location: null,
    stack: []
  } as const

  it('hears each entry as it is appended, with the entry its ring evicted', () => {
    const log = new EventLog({ limit: 1 })
    const heard: Array<[number, number | null]> = []
    const unsubscribe = log.subscribe(({ entry, evicted }) =>
      heard.push([entry.cursor, evicted?.cursor ?? null])
    )

    log.append('mobile', said)
    log.append('tablet', said)
    log.append('mobile', said)
    unsubscribe()
    log.append('mobile', said)

    expect(heard).toEqual([
      [1, null],
      [2, null],
      [3, 1]
    ])
  })
})
