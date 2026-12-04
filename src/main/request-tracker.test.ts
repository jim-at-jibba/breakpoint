import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SETTLE_QUIET_MS } from '../shared/settle'
import { RequestTracker, type RequestSource } from './request-tracker'

type Details = {
  id: number
  webContentsId?: number
  initiatorOrigin?: string
  resourceType: string
}
type Listener = (details: Details, callback?: (response: object) => void) => void

/** A session that records what registered on it, and lets the test fire its events. */
function fakeSession(): {
  session: RequestSource
  registered: Map<string, number>
  start(details: Details): object | undefined
  complete(details: Details): void
  fail(details: Details): void
} {
  const listeners = new Map<string, Listener>()
  const registered = new Map<string, number>()
  const register = (event: string) => (listener: Listener) => {
    listeners.set(event, listener)
    registered.set(event, (registered.get(event) ?? 0) + 1)
  }
  const session = {
    webRequest: {
      onBeforeRequest: register('beforeRequest'),
      onCompleted: register('completed'),
      onErrorOccurred: register('errorOccurred')
    }
  } as unknown as RequestSource
  return {
    session,
    registered,
    start: (details) => {
      let answer: object | undefined
      listeners.get('beforeRequest')?.(details, (response) => (answer = response))
      return answer
    },
    complete: (details) => listeners.get('completed')?.(details),
    fail: (details) => listeners.get('errorOccurred')?.(details)
  }
}

function tracked(): {
  tracker: ReturnType<RequestTracker['watch']>
  sessions: RequestTracker
  fake: ReturnType<typeof fakeSession>
  clock: { now: number }
} {
  const clock = { now: 1_000 }
  const sessions = new RequestTracker(() => clock.now)
  const fake = fakeSession()
  const tracker = sessions.watch(fake.session)
  return { tracker, sessions, fake, clock }
}

const PAGE = 7

describe('counting requests in flight', () => {
  it('lets every request through unchanged and at once', () => {
    const { fake } = tracked()
    expect(fake.start({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })).toEqual({})
  })

  it('counts a request from its start until it completes or fails', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    fake.start({ id: 2, webContentsId: PAGE, resourceType: 'script' })
    expect(tracker.requestsOf(PAGE).inFlight).toBe(2)
    fake.complete({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE).inFlight).toBe(1)
    fake.fail({ id: 2, webContentsId: PAGE, resourceType: 'script' })
    expect(tracker.requestsOf(PAGE).inFlight).toBe(0)
  })

  it('keeps each page apart by its webContentsId', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE + 1)).toEqual({ inFlight: 0, lastActivity: null })
  })

  it.each(['complete', 'fail'] as const)('remembers the page when %s omits its id', (finish) => {
    const { tracker, fake, clock } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    clock.now = 1_300
    fake[finish]({ id: 1, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE)).toEqual({ inFlight: 0, lastActivity: 1_300 })
  })

  it('counts a redirected request once', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'mainFrame' })
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'mainFrame' })
    expect(tracker.requestsOf(PAGE).inFlight).toBe(1)
  })

  it('stamps activity when a request starts and when it finishes', () => {
    const { tracker, fake, clock } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE).lastActivity).toBe(1_000)
    clock.now = 1_300
    fake.complete({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE)).toEqual({ inFlight: 0, lastActivity: 1_300 })
  })

  it('never counts a websocket as in flight, but its handshake is activity', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'webSocket' })
    expect(tracker.requestsOf(PAGE)).toEqual({ inFlight: 0, lastActivity: 1_000 })
  })

  it('ignores a request no page made', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE)).toEqual({ inFlight: 0, lastActivity: null })
  })

  it('forgets a page that has gone, requests and all', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    tracker.forget(PAGE)
    fake.fail({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE)).toEqual({ inFlight: 0, lastActivity: null })
  })

  it('registers one listener per event, however often a session is watched', () => {
    const { sessions, fake } = tracked()
    sessions.watch(fake.session)
    expect(Object.fromEntries(fake.registered)).toEqual({
      beforeRequest: 1,
      completed: 1,
      errorOccurred: 1
    })
  })
})

describe("counting a service worker's requests", () => {
  const ORIGIN = 'http://localhost:5173'
  const URL = `${ORIGIN}/dashboard`

  it('keeps worker requests on the same origin apart by session', () => {
    const { tracker, sessions, fake } = tracked()
    const other = fakeSession()
    const otherRequests = sessions.watch(other.session)
    const request = { id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' }
    fake.start(request)
    expect(otherRequests.requestsOf(PAGE + 1, URL)).toEqual({ inFlight: 0, lastActivity: null })
    other.start(request)
    fake.complete(request)
    expect(tracker.requestsOf(PAGE, URL).inFlight).toBe(0)
    expect(otherRequests.requestsOf(PAGE + 1, URL).inFlight).toBe(1)
  })

  it('counts a request with no page against every page on the origin that started it', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE, URL)).toEqual({ inFlight: 1, lastActivity: 1_000 })
    expect(tracker.requestsOf(PAGE + 1, `${ORIGIN}/`)).toEqual({ inFlight: 1, lastActivity: 1_000 })
  })

  it('adds them to what the page itself has in flight', () => {
    const { tracker, fake, clock } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, resourceType: 'xhr' })
    clock.now = 1_200
    fake.start({ id: 2, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE, URL)).toEqual({ inFlight: 2, lastActivity: 1_200 })
  })

  it('counts nothing against a page on another origin, or one asked without its URL', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    const none = { inFlight: 0, lastActivity: null }
    expect(tracker.requestsOf(PAGE, 'http://localhost:4000/')).toEqual(none)
    expect(tracker.requestsOf(PAGE)).toEqual(none)
    expect(tracker.requestsOf(PAGE, 'about:blank')).toEqual(none)
  })

  it.each(['complete', 'fail'] as const)('stops counting it when it %ss', (finish) => {
    const { tracker, fake, clock } = tracked()
    fake.start({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    clock.now = 7_000
    fake[finish]({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE, URL)).toEqual({ inFlight: 0, lastActivity: 7_000 })
  })

  it('forgets an origin once it has been quiet for the whole settle window', () => {
    const { tracker, fake, clock } = tracked()
    fake.start({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    fake.complete({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    clock.now = 1_000 + SETTLE_QUIET_MS - 1
    fake.start({ id: 2, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE + 1, URL).lastActivity).toBe(1_000)
    clock.now = 1_000 + SETTLE_QUIET_MS
    fake.start({ id: 3, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE + 1, URL)).toEqual({ inFlight: 0, lastActivity: null })
  })

  it('never forgets an origin with a request still in flight', () => {
    const { tracker, fake, clock } = tracked()
    fake.start({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    clock.now = 60_000
    fake.start({ id: 2, webContentsId: PAGE, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE + 1, URL)).toEqual({ inFlight: 1, lastActivity: 1_000 })
    fake.complete({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE + 1, URL)).toEqual({ inFlight: 0, lastActivity: 60_000 })
  })

  it('outlives a page on its origin going', () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    tracker.forget(PAGE)
    expect(tracker.requestsOf(PAGE + 1, URL).inFlight).toBe(1)
  })

  it("keeps a page's own request its own, whatever origin started it", () => {
    const { tracker, fake } = tracked()
    fake.start({ id: 1, webContentsId: PAGE, initiatorOrigin: ORIGIN, resourceType: 'xhr' })
    expect(tracker.requestsOf(PAGE + 1, URL).inFlight).toBe(0)
  })
})

describe('the one owner of webRequest', () => {
  /** Every source file under `src/main`, tests aside. */
  function sources(directory: string): string[] {
    return readdirSync(directory).flatMap((name) => {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) return sources(path)
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
    })
  }

  it('is the request tracker: nothing else in the main process touches webRequest', () => {
    // Electron keeps one listener per event per session: a second owner would silently
    // replace the counter, and settle would stop hearing requests without failing.
    const root = join(__dirname, '..')
    const owners = sources(__dirname)
      .filter((path) => /\bwebRequest\b/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(root, path))
    expect(owners).toEqual([join('main', 'request-tracker.ts')])
  })
})
