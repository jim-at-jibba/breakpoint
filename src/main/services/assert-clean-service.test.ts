import { describe, expect, it, vi } from 'vitest'
import { LOG_GROUPS_CAP } from '../../shared/assert-clean'
import { ENTRIES_PER_READ, EventLog, type EntryBody } from '../../shared/event-log'
import type { CheckResult } from '../../shared/layout-check'
import { AssertCleanService } from './assert-clean-service'

const PANES: CheckResult['panes'] = [
  { pane: 'm', name: 'Mobile', outcome: 'checked', findings: 0 },
  { pane: 't', name: 'Tablet', outcome: 'checked', findings: 0 }
]

function checkResult(log: EventLog, findings = 0): CheckResult {
  return { cursor: log.cursor, findings, groups: [], truncated: 0, panes: PANES }
}

function message(text: string, level = 'error', source = 'console'): EntryBody {
  return {
    type: 'console.message',
    level,
    source,
    text,
    args: [],
    objects: [],
    url: source === 'network' ? 'http://localhost:3000/missing.png' : null,
    location: null,
    stack: []
  } as EntryBody
}

const exception = (text: string): EntryBody => ({
  type: 'console.exception',
  rejection: false,
  text,
  error: null,
  objects: [],
  location: null,
  stack: []
})

function harness(findings = 0): {
  log: EventLog
  service: AssertCleanService
  check: ReturnType<typeof vi.fn>
} {
  const log = new EventLog()
  const check = vi.fn(async () => {
    // A check writes its own entries before it answers, as the real one does.
    if (findings > 0) {
      log.append('m', {
        type: 'layout.found',
        id: 'aaaa',
        kind: 'page-overflow',
        locator: ':root',
        overflow: 22,
        message: 'the page scrolls sideways'
      })
    }
    return checkResult(log, findings)
  })
  return { log, check, service: new AssertCleanService({ check, log }) }
}

describe('AssertCleanService', () => {
  it('is clean with no finding, no error and no failed request since the cursor', async () => {
    const { log, service, check } = harness()
    log.append('m', message('just saying', 'log'))
    log.append('m', message('careful', 'warn'))
    const result = await service.assertClean({ since: 0 })
    expect(check).toHaveBeenCalledWith({})
    expect(result).toMatchObject({
      clean: true,
      since: 0,
      cursor: 2,
      errors: { count: 0, groups: [], truncated: 0 },
      failedRequests: { count: 0, groups: [], truncated: 0 }
    })
  })

  it('fails on a current finding, however old the overflow is', async () => {
    const { log, service } = harness(1)
    log.append('m', message('before', 'log'))
    const result = await service.assertClean({ since: log.cursor })
    expect(result.clean).toBe(false)
    expect(result.check.findings).toBe(1)
    expect(result.cursor).toBe(log.cursor)
  })

  it('fails on an error since the cursor, and not on one before it', async () => {
    const { log, service } = harness()
    log.append('m', exception('Uncaught TypeError: old'))
    const cursor = log.cursor
    expect((await service.assertClean({ since: cursor })).clean).toBe(true)

    log.append('t', exception('Uncaught TypeError: new'))
    const result = await service.assertClean({ since: cursor })
    expect(result.clean).toBe(false)
    expect(result.errors).toEqual({
      count: 1,
      groups: [
        {
          text: 'Uncaught TypeError: new',
          url: null,
          count: 1,
          cursor: cursor + 1,
          panes: [{ pane: 't', name: 'Tablet', count: 1 }]
        }
      ],
      truncated: 0
    })
  })

  it('tells failed requests from errors, and groups each by what was said', async () => {
    const { log, service } = harness()
    log.append('m', message('Failed to load resource: 404', 'error', 'network'))
    log.append('t', message('Failed to load resource: 404', 'error', 'network'))
    log.append('m', message('Failed to load resource: 404', 'error', 'network'))
    log.append('m', {
      type: 'pane.loadFailed',
      url: 'http://localhost:3000/',
      code: -102,
      message: 'ERR_CONNECTION_REFUSED'
    })
    log.append('m', message('at error'))
    log.append(null, {
      type: 'project.openFailed',
      path: '/repos/shop',
      code: 'PROJECT_UNREADABLE',
      message: 'corrupt'
    })

    const result = await service.assertClean({ since: 0 })
    expect(result.clean).toBe(false)
    expect(result.failedRequests.count).toBe(4)
    expect(result.failedRequests.groups).toEqual([
      {
        text: 'Failed to load resource: 404',
        url: 'http://localhost:3000/missing.png',
        count: 3,
        cursor: 1,
        panes: [
          { pane: 'm', name: 'Mobile', count: 2 },
          { pane: 't', name: 'Tablet', count: 1 }
        ]
      },
      {
        text: '-102 ERR_CONNECTION_REFUSED',
        url: 'http://localhost:3000/',
        count: 1,
        cursor: 4,
        panes: [{ pane: 'm', name: 'Mobile', count: 1 }]
      }
    ])
    expect(result.errors.count).toBe(2)
    expect(result.errors.groups.map((group) => group.panes[0].name)).toEqual(['Mobile', 'app'])
  })

  it('reads a window of time when given one, and says so with a null cursor', async () => {
    const { log, service } = harness()
    log.append('m', exception('Uncaught Error: recent'))
    const result = await service.assertClean({ within: 60_000 })
    expect(result.since).toBeNull()
    expect(result.errors.count).toBe(1)
  })

  it('caps the groups of each kind unless all is asked for, which lifts the check’s cap too', async () => {
    const { log, service, check } = harness()
    for (let index = 0; index < LOG_GROUPS_CAP + 3; index += 1) {
      log.append('m', exception(`Uncaught Error: ${index}`))
    }
    const capped = await service.assertClean({ since: 0 })
    expect(capped.errors.groups).toHaveLength(LOG_GROUPS_CAP)
    expect(capped.errors).toMatchObject({ count: LOG_GROUPS_CAP + 3, truncated: 3 })

    const all = await service.assertClean({ since: 0, all: true })
    expect(all.errors.groups).toHaveLength(LOG_GROUPS_CAP + 3)
    expect(check).toHaveBeenLastCalledWith({ all: true })
  })

  it('counts every error past what one read can carry', async () => {
    const { log, service } = harness()
    const many = ENTRIES_PER_READ * 2 + 5
    for (let index = 0; index < many; index += 1) log.append('m', exception('Uncaught Error'))
    const result = await service.assertClean({ since: 0 })
    expect(result.errors.count).toBe(many)
    expect(result.errors.groups[0].panes).toEqual([{ pane: 'm', name: 'Mobile', count: many }])
  })

  it('counts one duration window across more errors than fit in a wire response', async () => {
    let time = 0
    const log = new EventLog({ now: () => (time > 0 ? time++ : 0) })
    const count = ENTRIES_PER_READ + 5
    for (let index = 0; index < count; index++) log.append('m', exception('same'))
    const service = new AssertCleanService({ log, check: async () => checkResult(log) })
    // All entries expire together between successive reads.
    time = 2 * count
    const result = await service.assertClean({ within: 2 * count })
    expect(result.errors.count).toBe(count)
  })

  it('warns about evicted history without failing on eviction alone', async () => {
    const log = new EventLog({ limit: 1 })
    const service = new AssertCleanService({ log, check: async () => checkResult(log) })
    log.append('m', exception('evicted'))
    log.append('m', message('retained', 'log'))
    expect(await service.assertClean({ since: 0 })).toMatchObject({
      clean: true,
      droppedBefore: 2,
      errors: { count: 0 }
    })
  })

  it('returns the cursor through which it counted errors', async () => {
    const log = new EventLog()
    const check = async (): Promise<CheckResult> => {
      const checked = checkResult(log)
      queueMicrotask(() => log.append('m', exception('after the check')))
      return checked
    }
    const result = await new AssertCleanService({ check, log }).assertClean()
    expect(result.errors.count).toBe(1)
    expect(result.cursor).toBe(1)
    expect(result.check.cursor).toBe(0)
  })

  it('cuts long page text and keeps only its first line', async () => {
    const { log, service } = harness()
    log.append('m', exception(`Uncaught Error: ${'x'.repeat(500)}\n    at somewhere`))
    log.append('m', exception(`Uncaught Error: ${'x'.repeat(500)}\n    at elsewhere`))
    const groups = (await service.assertClean({ since: 0 })).errors.groups
    expect(groups.map((group) => group.cursor)).toEqual([1, 2])
    const [group] = groups
    expect(group.text).toHaveLength(100)
    expect(group.text.endsWith('…')).toBe(true)
  })
})
