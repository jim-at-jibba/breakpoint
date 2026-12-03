import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createProject } from '../shared/project'
import type { FetchText } from '../shared/resolution'
import { StateFeed } from './state-feed'
import { PaneHost } from './pane-host'
import {
  SCROLL_BINDING,
  SCROLL_INSTALL_COMMANDS,
  SCROLL_INSTALL_DEADLINE_MS,
  SCROLL_WORLD
} from '../shared/scroll-sync'
import type { Evaluator, LiveHandles, PaneService, Stepper } from './services/pane-service'

describe('pane navigation', () => {
  it('catches up a guest that attaches after the project was navigated', async () => {
    const project = createProject('/repos/shop')
    const [pane] = project.panes
    const feed = new StateFeed()
    const panes = {
      has: (id: string) => id === pane.id,
      list: () => ({ panes: [{ id: pane.id }] }),
      guestCreated: vi.fn(),
      attachFailed: vi.fn()
    } as unknown as PaneService
    const host = new PaneHost(panes, feed)
    const target = 'http://localhost:3000/checkout'

    feed.publish({ type: 'project.opened', project })
    feed.publish({ type: 'project.url', url: target })

    const loadURL = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined)
    const guest = Object.assign(new EventEmitter(), {
      debugger: {
        attach: vi.fn(() => {
          throw new Error('attachment unavailable in this test')
        })
      },
      getURL: () => project.startUrl,
      isDestroyed: () => false,
      loadURL
    }) as unknown as WebContents
    const bind = Reflect.get(host, 'bind') as (binding: {
      pane: string
      guest: WebContents
      src: string
    }) => void

    bind.call(host, { pane: pane.id, guest, src: project.startUrl })

    await vi.waitFor(() => expect(loadURL).toHaveBeenCalledWith(target))
  })

  it('leaves a missed navigation for the current guest when an older guest finishes attaching', async () => {
    const project = createProject('/repos/shop')
    const [pane] = project.panes
    const feed = new StateFeed()
    const panes = {
      has: (id: string) => id === pane.id,
      list: () => ({ panes: [{ id: pane.id }] }),
      guestCreated: vi.fn(),
      attachFailed: vi.fn()
    } as unknown as PaneService
    const host = new PaneHost(panes, feed)
    const target = 'http://localhost:3000/checkout'
    const bind = Reflect.get(host, 'bind') as (binding: {
      pane: string
      guest: WebContents
      src: string
    }) => void
    const guest = (): { contents: WebContents; loadURL: ReturnType<typeof vi.fn> } => {
      const loadURL = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined)
      const contents = Object.assign(new EventEmitter(), {
        debugger: {
          attach: vi.fn(() => {
            throw new Error('attachment unavailable in this test')
          })
        },
        getURL: () => project.startUrl,
        isDestroyed: () => false,
        loadURL
      }) as unknown as WebContents
      return { contents, loadURL }
    }

    feed.publish({ type: 'project.opened', project })
    feed.publish({ type: 'project.url', url: target })
    const older = guest()
    const current = guest()
    bind.call(host, { pane: pane.id, guest: older.contents, src: project.startUrl })
    bind.call(host, { pane: pane.id, guest: current.contents, src: project.startUrl })

    await vi.waitFor(() => expect(current.loadURL).toHaveBeenCalledWith(target))
    expect(older.loadURL).not.toHaveBeenCalled()
  })
})

describe("a pane's console", () => {
  // Emulation claims the Chromium that renders, and under Node there is none.
  beforeAll(() => {
    Reflect.set(process.versions, 'chrome', '140.0.7339.0')
  })
  afterAll(() => {
    Reflect.deleteProperty(process.versions, 'chrome')
  })

  interface AttachedGuest {
    guest: WebContents
    attachment: EventEmitter
    calls: string[]
    markDestroyed(): void
    /** The guest's history: its entries' URLs, and which one it is on. */
    history: { entries: string[]; active: number }
  }

  /** A guest whose attachment records what was asked of it, in order, and can be spoken over. */
  function attachedGuest(
    refuse: (method: string) => boolean = () => false,
    beforeAnswer: (method: string) => Promise<void> = async () => undefined
  ): AttachedGuest {
    const calls: string[] = []
    let destroyed = false
    const attachment = Object.assign(new EventEmitter(), {
      attach: vi.fn(),
      sendCommand: vi.fn(async (method: string) => {
        calls.push(method)
        await beforeAnswer(method)
        if (refuse(method)) throw new Error(`${method} refused`)
        return {}
      })
    })
    const on = attachment.on.bind(attachment)
    vi.spyOn(attachment, 'on').mockImplementation((event, listener) => {
      if (event === 'message') calls.push('on message')
      return on(event, listener)
    })
    const history = { entries: ['http://localhost:3000/'], active: 0 }
    const guest = Object.assign(new EventEmitter(), {
      debugger: attachment,
      getURL: () => history.entries[history.active] ?? 'about:blank',
      isDestroyed: () => destroyed,
      loadURL: vi.fn().mockResolvedValue(undefined),
      openDevTools: vi.fn(),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      navigationHistory: {
        getActiveIndex: () => history.active,
        length: () => history.entries.length,
        getEntryAtIndex: (index: number) => ({ url: history.entries[index], title: '' }),
        goToIndex: vi.fn()
      },
      session: { fetch: vi.fn(() => Promise.resolve(new Response('bundled()'))) }
    }) as unknown as WebContents
    return { guest, attachment, calls, history, markDestroyed: () => (destroyed = true) }
  }

  function hostFor(guest: WebContents): {
    pane: string
    panes: Record<
      | 'attached'
      | 'guestCreated'
      | 'history'
      | 'emulated'
      | 'console'
      | 'consoleFailed'
      | 'contextDestroyed'
      | 'detached'
      | 'exceptionRevoked'
      | 'loadFailed'
      | 'loading'
      | 'loaded'
      | 'pageReplaced',
      ReturnType<typeof vi.fn>
    >
  } {
    const project = createProject('/repos/shop')
    const [pane] = project.panes
    const feed = new StateFeed()
    const panes = {
      has: (id: string) => id === pane.id,
      list: () => ({ panes: [{ id: pane.id }] }),
      paneFor: (id: string) => project.panes.find((candidate) => candidate.id === id),
      guestCreated: vi.fn(),
      history: vi.fn(),
      attached: vi.fn(),
      attachFailed: vi.fn(),
      emulated: vi.fn(),
      guestDestroyed: vi.fn(),
      console: vi.fn(),
      consoleFailed: vi.fn(),
      contextDestroyed: vi.fn(),
      detached: vi.fn(),
      exceptionRevoked: vi.fn(),
      loadFailed: vi.fn(),
      loading: vi.fn(),
      loaded: vi.fn(),
      pageReplaced: vi.fn()
    }
    const host = new PaneHost(panes as unknown as PaneService, feed)
    feed.publish({ type: 'project.opened', project })
    const bind = Reflect.get(host, 'bind') as (binding: {
      pane: string
      guest: WebContents
      src: string
    }) => void
    bind.call(host, { pane: pane.id, guest, src: project.startUrl })
    return { pane: pane.id, panes }
  }

  const call = {
    type: 'log',
    args: [{ type: 'string', value: 'hello' }],
    executionContextId: 1,
    timestamp: 0
  }

  it('listens, then enables Runtime, Log and Page and nothing else, before any override is sent', async () => {
    const { guest, calls } = attachedGuest()
    const { panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    const firstOverride = calls.findIndex((each) => each.startsWith('Emulation.'))
    expect(calls.slice(0, firstOverride)).toEqual([
      'on message',
      'Runtime.enable',
      'Log.enable',
      // Scroll sync's, and the only reason Page is enabled (ADR-0019, amended).
      ...SCROLL_INSTALL_COMMANDS
    ])
    expect(calls.filter((each) => each.endsWith('.enable'))).toEqual([
      'Runtime.enable',
      'Log.enable',
      'Page.enable'
    ])
  })

  it('reports what it hears against the pane, even when every override is refused', async () => {
    const { guest, attachment } = attachedGuest((method) => method.startsWith('Emulation.'))
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    attachment.emit('message', {}, 'Runtime.consoleAPICalled', call)
    attachment.emit('message', {}, 'Runtime.executionContextCreated', { context: { id: 2 } })

    expect(panes.console).toHaveBeenCalledTimes(1)
    expect(panes.console).toHaveBeenCalledWith(
      pane,
      expect.objectContaining({ type: 'console.message', text: 'hello' }),
      // The page it was heard on, whose origin is the dev server resolution reads.
      'http://localhost:3000/',
      expect.any(Function),
      // A string is no object: there is nothing to hold beside the entry.
      null,
      // Nor is it an exception, so nothing can revoke it.
      null
    )
    // A bundle is fetched through the pane's own session.
    const fetch = panes.console.mock.calls[0][3] as FetchText
    const signal = new AbortController().signal
    expect(await fetch('http://localhost:3000/assets/app.js', signal)).toMatchObject({
      text: 'bundled()'
    })
    expect(guest.session.fetch).toHaveBeenCalledWith('http://localhost:3000/assets/app.js', {
      signal
    })
  })

  it('names a rejection by its id, so the page handling it later can give its error back', async () => {
    const { guest, attachment } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    attachment.emit('message', {}, 'Runtime.exceptionThrown', {
      timestamp: 0,
      exceptionDetails: {
        exceptionId: 4,
        text: 'Uncaught (in promise)',
        lineNumber: 0,
        columnNumber: 0,
        executionContextId: 1
      }
    })
    attachment.emit('message', {}, 'Runtime.exceptionRevoked', {
      reason: 'Handler added to rejected promise',
      exceptionId: 4
    })

    expect(panes.console).toHaveBeenCalledTimes(1)
    expect(panes.console.mock.calls[0][1]).toMatchObject({ rejection: true })
    expect(panes.console.mock.calls[0][5]).toBe(4)
    expect(panes.exceptionRevoked).toHaveBeenCalledWith(pane, 4)
  })

  it('hands over the handles behind what it heard, asked about over the same attachment', async () => {
    const { guest, attachment } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())
    const order = { type: 'object', objectId: 'order-1', description: 'Object' }

    attachment.emit('message', {}, 'Runtime.consoleAPICalled', {
      ...call,
      args: [...call.args, order]
    })

    expect(panes.console.mock.calls[0][0]).toBe(pane)
    const objects = panes.console.mock.calls[0][4] as LiveHandles
    expect(objects).toMatchObject({ context: 1, handles: [null, 'order-1'] })
    await objects.properties('order-1')
    expect(guest.debugger.sendCommand).toHaveBeenLastCalledWith('Runtime.getProperties', {
      objectId: 'order-1',
      ownProperties: true,
      generatePreview: true
    })
  })

  it('opens DevTools detached on the guest it bound, beside its attachment and not in place of it', async () => {
    const { guest, attachment, calls } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    expect(panes.guestCreated).toHaveBeenCalledWith(
      pane,
      expect.any(String),
      expect.any(Function),
      expect.any(Object)
    )
    const open = panes.guestCreated.mock.calls[0][2] as () => void
    const before = calls.length
    const attaches = (attachment as unknown as { attach: ReturnType<typeof vi.fn> }).attach.mock
      .calls.length
    open()

    expect(guest.openDevTools).toHaveBeenCalledWith({ mode: 'detach' })
    // Nothing is sent, detached or reattached over our own attachment to make room for it.
    expect(calls.slice(before)).toEqual([])
    expect(
      (attachment as unknown as { attach: ReturnType<typeof vi.fn> }).attach.mock.calls.length
    ).toBe(attaches)
    expect(panes.detached).not.toHaveBeenCalled()
  })

  it("reports the pane's own history on every committed navigation, never offering the bootstrap page", async () => {
    const { guest, history } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    history.entries = ['about:blank', 'http://localhost:3000/']
    history.active = 1
    guest.emit('did-frame-navigate')
    expect(panes.history).toHaveBeenLastCalledWith(pane, { back: false, forward: false })

    history.entries = ['http://localhost:3000/', 'http://localhost:3000/b']
    guest.emit('did-frame-navigate')
    expect(panes.history).toHaveBeenLastCalledWith(pane, { back: true, forward: false })

    history.active = 0
    guest.emit('did-navigate-in-page', {}, 'http://localhost:3000/', true)
    expect(panes.history).toHaveBeenLastCalledWith(pane, { back: false, forward: true })
  })

  it('steps the guest it bound: back and forward to the entry either side, reload where it is', async () => {
    const { guest, history } = attachedGuest()
    const { panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())
    const stepper = panes.guestCreated.mock.calls[0][3] as Stepper
    history.entries = [
      'http://localhost:3000/a',
      'http://localhost:3000/b',
      'http://localhost:3000/c'
    ]
    history.active = 1

    expect(stepper.target('back')).toBe('http://localhost:3000/a')
    expect(stepper.target('forward')).toBe('http://localhost:3000/c')
    expect(stepper.target('reload')).toBe('http://localhost:3000/b')
    expect(stepper.target('hardReload')).toBe('http://localhost:3000/b')

    stepper.take('back')
    stepper.take('forward')
    stepper.take('reload')
    stepper.take('hardReload')
    // By index, so an entry a page pushed without a gesture is still the step.
    expect(vi.mocked(guest.navigationHistory.goToIndex).mock.calls).toEqual([[0], [2]])
    expect(guest.reload).toHaveBeenCalledTimes(1)
    expect(guest.reloadIgnoringCache).toHaveBeenCalledTimes(1)

    history.active = 2
    expect(stepper.target('forward')).toBeNull()
    history.entries = ['about:blank', 'http://localhost:3000/a']
    history.active = 1
    expect(stepper.target('back')).toBeNull()
  })

  it('says a step onto an entry in the same document arrived, since no load will', async () => {
    const { guest, history } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())
    const stepper = panes.guestCreated.mock.calls[0][3] as Stepper

    // A route change the page made itself is not a step, and says nothing.
    guest.emit('did-navigate-in-page', {}, 'http://localhost:3000/pushed', true)
    expect(panes.loaded).not.toHaveBeenCalled()

    history.entries.push('http://localhost:3000/pushed')
    history.active = 1
    stepper.take('back')
    history.active = 0
    guest.emit('did-navigate-in-page', {}, 'http://localhost:3000/', true)
    expect(panes.loaded).toHaveBeenCalledWith(pane, 'http://localhost:3000/')
  })

  it('opens nothing on a guest that has gone', async () => {
    const { guest, markDestroyed } = attachedGuest()
    const { panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    markDestroyed()
    ;(panes.guestCreated.mock.calls[0][2] as () => void)()

    expect(guest.openDevTools).not.toHaveBeenCalled()
  })

  it('evaluates over the attachment it made, in REPL mode, and lets go of the result', async () => {
    const { guest, calls } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    expect(panes.attached).toHaveBeenCalledWith(pane, 1, expect.any(Function))
    const evaluate = panes.attached.mock.calls[0][2] as Evaluator
    await evaluate('await Promise.resolve(innerWidth)')

    expect(guest.debugger.sendCommand).toHaveBeenCalledWith(
      'Runtime.evaluate',
      expect.objectContaining({
        expression: 'await Promise.resolve(innerWidth)',
        replMode: true,
        awaitPromise: true
      })
    )
    expect(calls.at(-1)).toBe('Runtime.releaseObjectGroup')
  })

  it('reports an execution context going, so the objects it minted go with it', async () => {
    const { guest, attachment } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    attachment.emit('message', {}, 'Runtime.executionContextDestroyed', {
      executionContextId: 9
    })

    expect(panes.contextDestroyed).toHaveBeenCalledWith(pane, 9)
  })

  it('says so, rather than going quiet, when capture cannot be enabled', async () => {
    const { guest } = attachedGuest((method) => method === 'Log.enable')
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.consoleFailed).toHaveBeenCalled())

    expect(panes.consoleFailed).toHaveBeenCalledTimes(1)
    expect(panes.consoleFailed).toHaveBeenCalledWith(pane, 'Log.enable: Log.enable refused')
  })

  it('stops listening and degrades a live pane when its attachment ends', async () => {
    const { guest, attachment } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    attachment.emit('detach', {}, 'target closed')
    attachment.emit('message', {}, 'Runtime.consoleAPICalled', call)

    expect(attachment.listenerCount('message')).toBe(0)
    expect(panes.console).not.toHaveBeenCalled()
    expect(panes.detached).toHaveBeenCalledWith(pane, 'target closed')
  })

  it('cleans up without degrading when the target closed', async () => {
    const { guest, attachment, markDestroyed } = attachedGuest()
    const { panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    markDestroyed()
    attachment.emit('detach', {}, 'target closed')

    expect(attachment.listenerCount('message')).toBe(0)
    expect(panes.detached).not.toHaveBeenCalled()
  })

  it('drops an emulation result that completes after detachment', async () => {
    let releaseOverrides = (): void => undefined
    const overridesReleased = new Promise<void>((resolve) => {
      releaseOverrides = resolve
    })
    const { guest, attachment, calls } = attachedGuest(
      () => false,
      (method) => (method.startsWith('Emulation.') ? overridesReleased : Promise.resolve())
    )
    const { panes } = hostFor(guest)
    await vi.waitFor(() =>
      expect(calls.filter((method) => method.startsWith('Emulation.'))).toHaveLength(4)
    )

    attachment.emit('detach', {}, 'target closed')
    releaseOverrides()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(panes.emulated).not.toHaveBeenCalled()
  })

  it('stops reporting for a guest the pane has replaced', async () => {
    const first = attachedGuest()
    const { panes } = hostFor(first.guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    first.guest.emit('destroyed')
    first.attachment.emit('message', {}, 'Runtime.consoleAPICalled', call)

    expect(panes.console).not.toHaveBeenCalled()
  })

  it('is loading only while its main document is, never for a frame inside it (#63)', async () => {
    const { guest } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())
    const start = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
      guest.emit('did-start-navigation', { url: 'http://localhost:3000/', ...details })
    }

    start({ isMainFrame: true, isSameDocument: false })
    expect(panes.loading).toHaveBeenCalledExactlyOnceWith(pane)
    guest.emit('did-finish-load')
    expect(panes.loaded).toHaveBeenCalledExactlyOnceWith(pane, 'http://localhost:3000/')

    // An iframe, a lazy embed, an ad refreshing: none of them is the pane's page loading.
    guest.emit('did-start-loading')
    start({ isMainFrame: false, isSameDocument: false })
    // Nor is a history push, which never reaches did-finish-load to end it.
    start({ isMainFrame: true, isSameDocument: true })
    expect(panes.loading).toHaveBeenCalledOnce()
  })

  it('reports the next load after a failed one, once its main document starts', async () => {
    const { guest } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    guest.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:3000/', true)
    // A frame starting cannot clear the failure: Chromium's error page is still showing.
    guest.emit('did-start-navigation', {
      url: 'http://localhost:3000/frame',
      isMainFrame: false,
      isSameDocument: false
    })
    guest.emit('did-finish-load')
    expect(panes.loaded).not.toHaveBeenCalled()

    guest.emit('did-start-navigation', {
      url: 'http://localhost:3000/',
      isMainFrame: true,
      isSameDocument: false
    })
    guest.emit('did-finish-load')
    expect(panes.loaded).toHaveBeenCalledExactlyOnceWith(pane, 'http://localhost:3000/')
  })

  it('says the page was replaced only when the attachment hears its contexts cleared', async () => {
    const { guest, attachment } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    // A navigation that starts is not one that arrived: a 204 leaves the page on screen.
    guest.emit('did-start-navigation', {
      url: 'http://localhost:3000/nothing',
      isMainFrame: true,
      isSameDocument: false
    })
    expect(panes.pageReplaced).not.toHaveBeenCalled()

    attachment.emit('message', {}, 'Runtime.executionContextsCleared', {})
    expect(panes.pageReplaced).toHaveBeenCalledExactlyOnceWith(pane)
  })

  it('uses a committed navigation when Runtime could not report the replacement', async () => {
    const { guest } = attachedGuest((method) => method === 'Runtime.enable')
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.consoleFailed).toHaveBeenCalled())

    guest.emit('did-navigate')

    expect(panes.pageReplaced).toHaveBeenCalledExactlyOnceWith(pane)
  })

  it('starts over before counting a failed load when Runtime could not report it', async () => {
    const { guest } = attachedGuest((method) => method === 'Runtime.enable')
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.consoleFailed).toHaveBeenCalled())

    guest.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:1/', true)

    expect(panes.pageReplaced).toHaveBeenCalledExactlyOnceWith(pane)
    expect(panes.loadFailed).toHaveBeenCalledExactlyOnceWith({
      pane,
      url: 'http://localhost:1/',
      code: -102,
      message: 'ERR_CONNECTION_REFUSED'
    })
    expect(panes.pageReplaced.mock.invocationCallOrder[0]).toBeLessThan(
      panes.loadFailed.mock.invocationCallOrder[0]
    )

    // Chromium may finish its own error page after reporting the failed target load.
    guest.emit('did-navigate')
    expect(panes.pageReplaced).toHaveBeenCalledOnce()
  })

  it('uses a committed navigation after the attachment ends', async () => {
    const { guest, attachment } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    attachment.emit('detach', {}, 'replaced with devtools')
    guest.emit('did-navigate')

    expect(panes.pageReplaced).toHaveBeenCalledExactlyOnceWith(pane)
  })

  it('does not report a committed navigation twice when Runtime already reported it', async () => {
    const { guest, attachment } = attachedGuest()
    const { pane, panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    attachment.emit('message', {}, 'Runtime.executionContextsCleared', {})
    guest.emit('did-navigate')

    expect(panes.pageReplaced).toHaveBeenCalledExactlyOnceWith(pane)
  })

  it('says nothing of a page replaced in a guest the pane has replaced', async () => {
    const { guest, attachment } = attachedGuest()
    const { panes } = hostFor(guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    guest.emit('destroyed')
    attachment.emit('message', {}, 'Runtime.executionContextsCleared', {})

    expect(panes.pageReplaced).not.toHaveBeenCalled()
  })
})

describe('scroll sync', () => {
  beforeAll(() => {
    Reflect.set(process.versions, 'chrome', '140.0.7339.0')
  })
  afterAll(() => {
    Reflect.deleteProperty(process.versions, 'chrome')
  })

  interface SentCommand {
    method: string
    params: Record<string, unknown> | undefined
  }

  interface FakeGuest {
    guest: WebContents
    attachment: EventEmitter
    sent: SentCommand[]
  }

  function fakeGuest(refuse: (method: string) => boolean = () => false): FakeGuest {
    const sent: SentCommand[] = []
    const attachment = Object.assign(new EventEmitter(), {
      attach: vi.fn(),
      sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        sent.push({ method, params })
        if (refuse(method)) throw new Error(`${method} refused`)
        if (method === 'Runtime.evaluate') return { result: { type: 'boolean', value: true } }
        return {}
      })
    })
    const guest = Object.assign(new EventEmitter(), {
      debugger: attachment,
      getURL: () => 'http://localhost:3000/',
      isDestroyed: () => false,
      loadURL: vi.fn().mockResolvedValue(undefined),
      openDevTools: vi.fn(),
      session: { fetch: vi.fn() }
    }) as unknown as WebContents
    return { guest, attachment, sent }
  }

  function syncedPanes(
    guests: FakeGuest[],
    enabled = true
  ): {
    ids: string[]
    feed: StateFeed
    panes: Record<'emulated' | 'scrollFailed' | 'scrollInstalled', ReturnType<typeof vi.fn>>
    bindGuest(pane: string, guest: WebContents): void
  } {
    const project = createProject('/repos/shop')
    const ids = project.panes.slice(0, guests.length).map((pane) => pane.id)
    const feed = new StateFeed()
    const panes = {
      has: (id: string) => ids.includes(id),
      list: () => ({ panes: ids.map((id) => ({ id })) }),
      paneFor: (id: string) => project.panes.find((candidate) => candidate.id === id),
      guestCreated: vi.fn(),
      attached: vi.fn(),
      attachFailed: vi.fn(),
      emulated: vi.fn(),
      guestDestroyed: vi.fn(),
      console: vi.fn(),
      consoleFailed: vi.fn(),
      contextDestroyed: vi.fn(),
      loading: vi.fn(),
      loaded: vi.fn(),
      pageReplaced: vi.fn(),
      scrollFailed: vi.fn(),
      scrollInstalled: vi.fn()
    }
    const host = new PaneHost(panes as unknown as PaneService, feed, undefined, () => ({ enabled }))
    feed.publish({ type: 'project.opened', project: { ...project, panes: project.panes } })
    const bind = Reflect.get(host, 'bind') as (binding: {
      pane: string
      guest: WebContents
      src: string
    }) => void
    const bindGuest = (pane: string, guest: WebContents): void =>
      bind.call(host, { pane, guest, src: project.startUrl })
    guests.forEach(({ guest }, index) => bindGuest(ids[index], guest))
    return { ids, feed, panes, bindGuest }
  }

  function say(attachment: EventEmitter, message: unknown, executionContextId = 7): void {
    attachment.emit('message', {}, 'Runtime.bindingCalled', {
      name: SCROLL_BINDING,
      payload: JSON.stringify(message),
      executionContextId
    })
  }

  const evaluations = (fake: FakeGuest): SentCommand[] =>
    fake.sent.filter(({ method }) => method === 'Runtime.evaluate')

  it('installs the script in an isolated world, with the binding exposed to that world only', async () => {
    const mobile = fakeGuest()
    const { panes } = syncedPanes([mobile])
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

    expect(mobile.sent.find(({ method }) => method === 'Runtime.addBinding')?.params).toEqual({
      name: SCROLL_BINDING,
      executionContextName: SCROLL_WORLD
    })
    expect(
      mobile.sent.find(({ method }) => method === 'Page.addScriptToEvaluateOnNewDocument')?.params
    ).toMatchObject({ worldName: SCROLL_WORLD, runImmediately: true })
  })

  it('moves every other pane, in its isolated world, and is not led by sync’s own scroll', async () => {
    const guests = [fakeGuest(), fakeGuest(), fakeGuest()]
    const [mobile, tablet, desktop] = guests
    const { panes } = syncedPanes(guests)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalledTimes(3))
    guests.forEach(({ attachment }, index) => say(attachment, { type: 'installed' }, 10 + index))
    expect(panes.scrollInstalled).toHaveBeenCalledTimes(3)

    say(mobile.attachment, { type: 'scroll', top: 1000, max: 1000, seen: 0, synced: false }, 10)

    expect(evaluations(mobile)).toEqual([])
    expect(evaluations(tablet)).toEqual([
      {
        method: 'Runtime.evaluate',
        params: expect.objectContaining({
          contextId: 11,
          expression: expect.stringContaining('(1, 1)')
        })
      }
    ])
    expect(evaluations(desktop)).toHaveLength(1)

    // The tablet lands at its own bottom and its script marks it as sync's: nobody moves.
    say(tablet.attachment, { type: 'scroll', top: 3000, max: 3000, seen: 1, synced: true }, 11)
    expect(evaluations(mobile)).toEqual([])
    expect(evaluations(desktop)).toHaveLength(1)

    // The user scrolls the tablet straight away: it leads, with no window to wait out.
    say(tablet.attachment, { type: 'scroll', top: 600, max: 3000, seen: 1, synced: false }, 11)
    expect(evaluations(mobile)).toEqual([
      {
        method: 'Runtime.evaluate',
        params: expect.objectContaining({
          contextId: 10,
          expression: expect.stringContaining('(0.2, 2)')
        })
      }
    ])
    expect(evaluations(desktop)).toHaveLength(2)
  })

  it('lets a replacement guest lead before it receives any sync moves', async () => {
    const mobile = fakeGuest()
    const tablet = fakeGuest()
    const { panes, ids, bindGuest } = syncedPanes([mobile, tablet])
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalledTimes(2))
    say(mobile.attachment, { type: 'installed' })
    say(tablet.attachment, { type: 'installed' })
    const scroll = { type: 'scroll', top: 500, max: 1000, seen: 0, synced: false }
    say(mobile.attachment, scroll)
    expect(evaluations(tablet)).toHaveLength(1)

    const replacement = fakeGuest()
    bindGuest(ids[1], replacement.guest)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalledTimes(3))
    say(replacement.attachment, { type: 'installed' })
    say(replacement.attachment, { ...scroll, top: 800 })
    expect(evaluations(mobile)).toHaveLength(1)
  })

  it('leaves the other panes where they are with scroll sync off, and moves them once it is on', async () => {
    const guests = [fakeGuest(), fakeGuest()]
    const [mobile, tablet] = guests
    const { panes, feed } = syncedPanes(guests, false)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalledTimes(2))
    guests.forEach(({ attachment }, index) => say(attachment, { type: 'installed' }, 10 + index))

    say(mobile.attachment, { type: 'scroll', top: 500, max: 1000, seen: 0, synced: false }, 10)
    expect(evaluations(tablet)).toEqual([])

    feed.publish({ type: 'app.scrollSync', scrollSync: { enabled: true } })
    say(mobile.attachment, { type: 'scroll', top: 600, max: 1000, seen: 0, synced: false }, 10)
    expect(evaluations(tablet)).toHaveLength(1)
  })

  it('ignores a report from a document the pane has since left', async () => {
    const guests = [fakeGuest(), fakeGuest()]
    const [mobile, tablet] = guests
    const { panes } = syncedPanes(guests)
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalledTimes(2))
    guests.forEach(({ attachment }, index) => say(attachment, { type: 'installed' }, 10 + index))

    mobile.attachment.emit('message', {}, 'Runtime.executionContextsCleared', {})
    say(mobile.attachment, { type: 'scroll', top: 500, max: 1000, seen: 0, synced: false }, 10)

    expect(evaluations(tablet)).toEqual([])
  })

  it('ignores a removed pane before its guest is destroyed', async () => {
    const [mobile, tablet] = [fakeGuest(), fakeGuest()]
    const { ids, panes } = syncedPanes([mobile, tablet])
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalledTimes(2))
    say(mobile.attachment, { type: 'installed' })
    say(tablet.attachment, { type: 'installed' })
    ids.shift()
    say(mobile.attachment, { type: 'scroll', top: 500, max: 1000, seen: 0, synced: false })
    expect(evaluations(tablet)).toEqual([])
  })

  it('degrades a follower when its scroll command is refused', async () => {
    const mobile = fakeGuest()
    const tablet = fakeGuest((method) => method === 'Runtime.evaluate')
    const { ids, panes } = syncedPanes([mobile, tablet])
    await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalledTimes(2))
    say(mobile.attachment, { type: 'installed' })
    say(tablet.attachment, { type: 'installed' })
    say(mobile.attachment, { type: 'scroll', top: 500, max: 1000, seen: 0, synced: false })
    await vi.waitFor(() =>
      expect(panes.scrollFailed).toHaveBeenCalledWith(ids[1], expect.stringContaining('refused'))
    )
  })

  it('degrades a pane whose page loaded without the script reporting in', async () => {
    vi.useFakeTimers()
    try {
      const mobile = fakeGuest()
      const { ids, panes } = syncedPanes([mobile])
      await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

      mobile.guest.emit('did-finish-load')
      await vi.advanceTimersByTimeAsync(SCROLL_INSTALL_DEADLINE_MS)

      expect(panes.scrollFailed).toHaveBeenCalledExactlyOnceWith(
        ids[0],
        expect.stringContaining('did not report installing')
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not degrade a pane whose script reported in', async () => {
    vi.useFakeTimers()
    try {
      const mobile = fakeGuest()
      const { panes } = syncedPanes([mobile])
      await vi.waitFor(() => expect(panes.emulated).toHaveBeenCalled())

      say(mobile.attachment, { type: 'installed' })
      mobile.guest.emit('did-finish-load')
      await vi.advanceTimersByTimeAsync(SCROLL_INSTALL_DEADLINE_MS)

      expect(panes.scrollFailed).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('degrades a pane whose attachment refused to install the script, naming the command', async () => {
    const mobile = fakeGuest((method) => method === 'Page.enable')
    const { ids, panes } = syncedPanes([mobile])

    await vi.waitFor(() => expect(panes.scrollFailed).toHaveBeenCalled())
    expect(panes.scrollFailed).toHaveBeenCalledExactlyOnceWith(
      ids[0],
      'Page.enable: Page.enable refused'
    )
  })
})

describe('following', () => {
  interface FollowGuest {
    guest: WebContents
    loadURL: ReturnType<typeof vi.fn>
    /** Where the page is, as `getURL` answers. */
    at: { url: string }
    /** The page moving itself, or the app moving it: started, then committed at `landed`. */
    move(started: string, landed: string, byFrame: boolean): void
    /** The page changing its URL without a load, as `pushState` or a hash change does. */
    route(url: string, how?: 'push' | 'replace'): void
    /** The page stepping through its own history, in its document or not. */
    pageStep(offset: number, inPage: boolean): void
    /** The pane's history, oldest first, and the active entry. */
    history: { entries: string[]; index: number }
    goToIndex: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  }

  function followGuest(url = 'http://localhost:3000/'): FollowGuest {
    const at = { url }
    const history = { entries: [url], index: 0 }
    const loadURL = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined)
    const goToIndex = vi.fn((index: number) => {
      history.index = index
    })
    const stop = vi.fn()
    const guest = Object.assign(new EventEmitter(), {
      debugger: {
        attach: vi.fn(() => {
          throw new Error('attachment unavailable in this test')
        })
      },
      getURL: () => at.url,
      navigationHistory: {
        getActiveIndex: () => history.index,
        length: () => history.entries.length,
        getEntryAtIndex: (index: number) => {
          const entry = history.entries[index]
          return entry === undefined ? undefined : { url: entry }
        },
        goToIndex
      },
      isDestroyed: () => false,
      loadURL,
      stop
    }) as unknown as WebContents
    const push = (landed: string): void => {
      history.entries = [...history.entries.slice(0, history.index + 1), landed]
      history.index += 1
      at.url = landed
    }
    const move = (started: string, landed: string, byFrame: boolean): void => {
      guest.emit('did-start-navigation', {
        url: started,
        isMainFrame: true,
        isSameDocument: false,
        initiator: byFrame ? {} : null
      })
      push(landed)
      guest.emit('did-navigate', {}, landed, 200, 'OK')
    }
    const route = (url: string, how: 'push' | 'replace' = 'push'): void => {
      // Started by no frame, as Chromium reports `pushState`, `replaceState` and a hash change.
      guest.emit('did-start-navigation', {
        url,
        isMainFrame: true,
        isSameDocument: true,
        initiator: null
      })
      if (how === 'push') push(url)
      else {
        history.entries[history.index] = url
        at.url = url
      }
      guest.emit('did-navigate-in-page', {}, url, true)
    }
    const pageStep = (offset: number, inPage: boolean): void => {
      const landed = history.entries[history.index + offset]
      guest.emit('did-start-navigation', {
        url: landed,
        isMainFrame: true,
        isSameDocument: inPage,
        initiator: {}
      })
      history.index += offset
      at.url = landed
      if (inPage) guest.emit('did-navigate-in-page', {}, landed, true)
      else guest.emit('did-navigate', {}, landed, 200, 'OK')
    }
    return { guest, loadURL, at, move, route, pageStep, history, goToIndex, stop }
  }

  function followingPanes(
    guests: FollowGuest[],
    { load = {}, held = new Set<WebContents>() } = {} as {
      load?: Record<number, 'pending' | 'loaded' | 'failed'>
      held?: Set<WebContents>
    }
  ): {
    ids: string[]
    led: ReturnType<typeof vi.fn>
    loading: ReturnType<typeof vi.fn>
    loaded: ReturnType<typeof vi.fn>
    windowDenied: ReturnType<typeof vi.fn>
    host: PaneHost
  } {
    const project = createProject('/repos/shop')
    const ids = project.panes.slice(0, guests.length).map((pane) => pane.id)
    const feed = new StateFeed()
    const loading = vi.fn()
    const panes = {
      has: (id: string) => ids.includes(id),
      list: () => ({
        panes: ids.map((id, index) => ({ id, status: { load: load[index] ?? 'loaded' } }))
      }),
      paneFor: (id: string) => project.panes.find((candidate) => candidate.id === id),
      guestCreated: vi.fn(),
      attachFailed: vi.fn(),
      history: vi.fn(),
      loading,
      loaded: vi.fn(),
      loadFailed: vi.fn(),
      pageReplaced: vi.fn(),
      windowDenied: vi.fn()
    }
    const led = vi.fn()
    const host = new PaneHost(panes as unknown as PaneService, feed, undefined, undefined, {
      led,
      isHeld: (guest) => held.has(guest)
    })
    feed.publish({ type: 'project.opened', project })
    const bind = Reflect.get(host, 'bind') as (binding: {
      pane: string
      guest: WebContents
      src: string
    }) => void
    guests.forEach(({ guest }, index) => {
      bind.call(host, { pane: ids[index], guest, src: project.startUrl })
    })
    return {
      ids,
      led,
      loading,
      loaded: panes.loaded,
      windowDenied: panes.windowDenied,
      host
    }
  }

  const next = 'http://localhost:3000/next'

  it("sends every other pane to where a page's own move landed, and records the lead once", () => {
    const [mobile, tablet, desktop] = [followGuest(), followGuest(), followGuest()]
    const { ids, led, loading } = followingPanes([mobile, tablet, desktop])

    mobile.move(next, next, true)

    expect(mobile.loadURL).not.toHaveBeenCalled()
    expect(tablet.loadURL).toHaveBeenCalledTimes(1)
    expect(tablet.loadURL).toHaveBeenCalledWith(next)
    expect(desktop.loadURL).toHaveBeenCalledWith(next)
    // Loading as soon as they are sent, beside the leader's own load.
    expect(loading.mock.calls).toEqual([[ids[0]], [ids[1]], [ids[2]]])
    expect(led.mock.calls).toEqual([
      [{ leader: ids[0], url: next, stayed: [], inPage: false, offset: null }]
    ])
  })

  it('follows a redirect to where it landed, not where it started', () => {
    const [mobile, tablet] = [followGuest(), followGuest()]
    followingPanes([mobile, tablet])

    mobile.move('http://localhost:3000/redirect?to=/next', next, true)

    expect(tablet.loadURL.mock.calls).toEqual([[next]])
  })

  it("never leads from the app's own moves, a follow's arrival included", () => {
    const [mobile, tablet] = [followGuest(), followGuest()]
    const { led } = followingPanes([mobile, tablet])

    mobile.move(next, next, true)
    // The follow arriving: started by no frame, so it is not a lead of its own.
    tablet.move(next, next, false)
    // Navigation, a reload, a step: the app's, so nobody follows.
    mobile.move('http://localhost:3000/other', 'http://localhost:3000/other', false)

    expect(led).toHaveBeenCalledTimes(1)
    expect(mobile.loadURL).not.toHaveBeenCalled()
    expect(tablet.loadURL).toHaveBeenCalledTimes(1)
  })

  it('reloads nobody twice when every page reloads itself at once', () => {
    const guests = [followGuest(next), followGuest(next), followGuest(next)]
    const { led } = followingPanes(guests)

    for (const guest of guests) guest.move(next, next, true)

    for (const { loadURL } of guests) expect(loadURL).not.toHaveBeenCalled()
    expect(led).toHaveBeenCalledTimes(3)
  })

  it('sends a pane once while its follow is on its way, however many lead there', () => {
    const [mobile, tablet, desktop] = [followGuest(), followGuest(), followGuest()]
    followingPanes([mobile, tablet, desktop])

    mobile.move(next, next, true)
    // Tablet has arrived; desktop is still on its way when tablet's own page moves there.
    tablet.at.url = next
    tablet.move(next, next, true)

    expect(desktop.loadURL).toHaveBeenCalledTimes(1)
  })

  it('leaves a held pane and a failed one where they are, and says so in the lead', () => {
    const [mobile, tablet, desktop] = [followGuest(), followGuest(), followGuest()]
    const { ids, led } = followingPanes([mobile, tablet, desktop], {
      held: new Set([tablet.guest]),
      load: { 2: 'failed' }
    })

    mobile.move(next, next, true)

    expect(tablet.loadURL).not.toHaveBeenCalled()
    expect(desktop.loadURL).not.toHaveBeenCalled()
    expect(led).toHaveBeenCalledWith({
      leader: ids[0],
      url: next,
      inPage: false,
      offset: null,
      stayed: [
        { pane: ids[1], reason: 'held' },
        { pane: ids[2], reason: 'failed' }
      ]
    })
  })

  it('retries a follow whose load was aborted before committing', async () => {
    const [mobile, tablet] = [followGuest(), followGuest()]
    followingPanes([mobile, tablet])
    tablet.loadURL.mockRejectedValueOnce(new Error('ERR_ABORTED'))
    mobile.move(next, next, true)
    await Promise.resolve()
    mobile.move(next, next, true)
    expect(tablet.loadURL.mock.calls).toEqual([[next], [next]])
  })

  it('reports a follower arriving at a fragment in its current document', () => {
    const [mobile, tablet] = [followGuest(), followGuest(next)]
    const { ids, loaded } = followingPanes([mobile, tablet])
    const fragment = `${next}#section`
    mobile.move(fragment, fragment, true)
    tablet.at.url = fragment
    tablet.guest.emit('did-navigate-in-page', {}, fragment, true)
    expect(loaded.mock.calls).toEqual([[ids[1], fragment]])
  })

  describe('a client-side redirect (#105)', () => {
    const redirect = 'http://localhost:3000/redirect'
    const landed = 'http://localhost:3000/about?via=redirect'

    /** A load setting off without committing yet, by the app's hand or the page's own. */
    function setOff(follower: FollowGuest, url: string, byFrame: boolean): void {
      follower.guest.emit('did-start-navigation', {
        url,
        isMainFrame: true,
        isSameDocument: false,
        initiator: byFrame ? {} : null
      })
    }

    /** A load that set off committing at `url`. */
    function commit(follower: FollowGuest, url: string): void {
      follower.at.url = url
      follower.guest.emit('did-navigate', {}, url, 200, 'OK')
    }

    it('drops a follow the pane reached by itself before it was carried out', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, led, loaded } = followingPanes([mobile, tablet])

      mobile.move(redirect, redirect, true)
      setOff(tablet, redirect, false)
      // The leader's router replaces the redirect while the follower is still on its way.
      mobile.route(landed, 'replace')
      expect(tablet.loadURL.mock.calls).toEqual([[redirect]])

      commit(tablet, redirect)
      tablet.route(landed, 'replace')
      tablet.guest.emit('did-finish-load')

      expect(tablet.loadURL.mock.calls).toEqual([[redirect]])
      expect(tablet.stop).not.toHaveBeenCalled()
      expect(loaded.mock.calls.filter(([pane]) => pane === ids[1])).toEqual([[ids[1], landed]])
      // The follower arriving by itself is not a lead of its own.
      expect(led.mock.calls.map(([lead]) => lead.leader)).toEqual([ids[0], ids[0]])
    })

    it('stops a follow the pane reached by itself after it was carried out', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, led, loaded } = followingPanes([mobile, tablet])

      mobile.move(redirect, redirect, true)
      setOff(tablet, redirect, false)
      mobile.route(landed, 'replace')
      commit(tablet, redirect)
      // This router redirects only after the page has loaded, so the follow is sent first.
      tablet.guest.emit('did-finish-load')
      expect(tablet.loadURL.mock.calls).toEqual([[redirect], [landed]])
      setOff(tablet, landed, false)
      tablet.route(landed, 'replace')

      expect(tablet.stop).toHaveBeenCalledTimes(1)
      expect(loaded.mock.calls.filter(([pane]) => pane === ids[1])).toEqual([[ids[1], landed]])
      expect(led.mock.calls.map(([lead]) => lead.leader)).toEqual([ids[0], ids[0]])
    })

    it('stops a follow sent alongside a load that committed anyway, once the pane gets there by itself', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, led, loaded } = followingPanes([mobile, tablet])

      // The follower's own page is already on its way to the redirect when the lead lands.
      setOff(tablet, redirect, true)
      mobile.move(landed, landed, true)
      expect(tablet.loadURL.mock.calls).toEqual([[landed]])
      setOff(tablet, landed, false)
      // Its own load had got as far as committing, so the follow did not cancel it.
      commit(tablet, redirect)
      tablet.route(landed, 'replace')

      expect(tablet.stop).toHaveBeenCalledTimes(1)
      expect(loaded.mock.calls.filter(([pane]) => pane === ids[1])).toEqual([[ids[1], landed]])
      expect(led.mock.calls.map(([lead]) => lead.leader)).toEqual([ids[0]])
    })

    it('still sends a waiting follow to a pane that ended up genuinely elsewhere', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, loaded } = followingPanes([mobile, tablet])

      mobile.move(redirect, redirect, true)
      setOff(tablet, redirect, false)
      mobile.move(next, next, true)
      commit(tablet, redirect)
      tablet.guest.emit('did-finish-load')

      expect(tablet.loadURL.mock.calls).toEqual([[redirect], [next]])
      // Still loading, so the page it is leaving is not reported as where it is.
      expect(loaded.mock.calls.filter(([pane]) => pane === ids[1])).toEqual([])
    })

    it('discards a waiting follow when the follower leads somewhere newer', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      followingPanes([mobile, tablet])
      mobile.move(redirect, redirect, true)
      setOff(tablet, redirect, false)
      mobile.route(landed)
      commit(tablet, redirect)
      tablet.route(next)
      tablet.guest.emit('did-finish-load')

      expect(mobile.loadURL.mock.calls).toEqual([[next]])
      expect(tablet.loadURL.mock.calls).toEqual([[redirect]])
    })

    it('keeps the pane loading when cancelling one follow sends a newer one', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, loaded } = followingPanes([mobile, tablet])
      mobile.move(landed, landed, true)
      setOff(tablet, landed, false)
      mobile.route(next)
      tablet.route(landed)

      expect(tablet.stop).toHaveBeenCalledOnce()
      expect(tablet.loadURL.mock.calls).toEqual([[landed], [next]])
      expect(loaded.mock.calls.filter(([pane]) => pane === ids[1])).toEqual([])
    })

    it('leaves a failed pane where its load failed despite a queued follow', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      followingPanes([mobile, tablet])
      mobile.move(redirect, redirect, true)
      setOff(tablet, redirect, false)
      mobile.route(next)
      tablet.guest.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', redirect, true)
      tablet.guest.emit('did-finish-load')

      expect(tablet.loadURL.mock.calls).toEqual([[redirect]])
    })

    it('leaves a certificate hold intact if it arose after the follow was queued', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const held = new Set<WebContents>()
      followingPanes([mobile, tablet], { held })
      mobile.move(redirect, redirect, true)
      setOff(tablet, redirect, false)
      mobile.route(next)
      commit(tablet, redirect)
      held.add(tablet.guest)
      tablet.guest.emit('did-finish-load')

      expect(tablet.loadURL.mock.calls).toEqual([[redirect]])
    })

    it('does not send the old guest’s queued follow to its replacement', () => {
      const [mobile, tablet, replacement] = [followGuest(), followGuest(), followGuest()]
      const { ids, host } = followingPanes([mobile, tablet])
      mobile.move(redirect, redirect, true)
      setOff(tablet, redirect, false)
      mobile.route(next)
      commit(tablet, redirect)
      Reflect.get(host, 'bind').call(host, {
        pane: ids[1],
        guest: replacement.guest,
        src: replacement.at.url
      })
      replacement.guest.emit('did-finish-load')

      expect(replacement.loadURL).not.toHaveBeenCalled()
    })
  })

  it('does not lead from a load that failed', () => {
    const [mobile, tablet] = [followGuest(), followGuest()]
    const { led } = followingPanes([mobile, tablet])

    mobile.guest.emit('did-start-navigation', {
      url: next,
      isMainFrame: true,
      isSameDocument: false,
      initiator: {}
    })
    mobile.guest.emit('did-fail-load', {}, -105, 'NAME_NOT_RESOLVED', next, true)
    mobile.guest.emit('did-navigate', {}, next, 0, '')

    expect(led).not.toHaveBeenCalled()
    expect(tablet.loadURL).not.toHaveBeenCalled()
  })

  describe('in-page route changes', () => {
    const pushed = 'http://localhost:3000/pushed'

    it('sends every other pane to a pushState, replaceState or hash change by loading it', () => {
      const [mobile, tablet, desktop] = [followGuest(), followGuest(), followGuest()]
      const { ids, led } = followingPanes([mobile, tablet, desktop])

      mobile.route(pushed)
      mobile.route('http://localhost:3000/replaced', 'replace')
      mobile.route('http://localhost:3000/replaced#hash')

      for (const { loadURL } of [tablet, desktop]) {
        expect(loadURL.mock.calls).toEqual([
          [pushed],
          ['http://localhost:3000/replaced'],
          ['http://localhost:3000/replaced#hash']
        ])
      }
      expect(mobile.loadURL).not.toHaveBeenCalled()
      expect(led.mock.calls.map(([lead]) => lead)).toEqual([
        { leader: ids[0], url: pushed, stayed: [], inPage: true, offset: null },
        {
          leader: ids[0],
          url: 'http://localhost:3000/replaced',
          stayed: [],
          inPage: true,
          offset: null
        },
        {
          leader: ids[0],
          url: 'http://localhost:3000/replaced#hash',
          stayed: [],
          inPage: true,
          offset: null
        }
      ])
    })

    it('leads nothing from a route change that left the URL as it was', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { led } = followingPanes([mobile, tablet])
      mobile.move(pushed, pushed, false)

      // A router writing its own state over the entry it is on, as Next.js does on boot.
      mobile.route(pushed, 'replace')

      expect(led).not.toHaveBeenCalled()
    })

    it("never leads from a follower's arrival at a fragment, or the app's step in a document", () => {
      const [mobile, tablet] = [followGuest(), followGuest(pushed)]
      const { led } = followingPanes([mobile, tablet])
      mobile.move(pushed, pushed, false)

      mobile.route(`${pushed}#a`)
      // The follow arriving, in the document tablet is already on.
      tablet.route(`${pushed}#a`)
      expect(led).toHaveBeenCalledTimes(1)
      expect(tablet.loadURL.mock.calls).toEqual([[`${pushed}#a`]])
    })
  })

  describe("the page's own history steps", () => {
    const one = 'http://localhost:3000/one'
    const two = 'http://localhost:3000/two'

    it('steps the followers the same way where it lands on the URL, keeping their forward history', () => {
      const [mobile, tablet, desktop] = [followGuest(), followGuest(), followGuest()]
      const { ids, led } = followingPanes([mobile, tablet, desktop])
      // Two leads, each followed by a load.
      mobile.route(one)
      for (const follower of [tablet, desktop]) follower.move(one, one, false)
      mobile.route(two)
      for (const follower of [tablet, desktop]) follower.move(two, two, false)
      led.mockClear()

      // The page calls history.back().
      mobile.pageStep(-1, true)

      for (const follower of [tablet, desktop]) {
        expect(follower.goToIndex.mock.calls).toEqual([[1]])
        expect(follower.loadURL.mock.calls).toEqual([[one], [two]])
        // Two is still ahead, so forward from the toolbar takes every pane to the same place.
        expect(follower.history.entries.slice(follower.history.index + 1)).toEqual([two])
      }
      expect(led.mock.calls).toEqual([
        [{ leader: ids[0], url: one, stayed: [], inPage: true, offset: -1 }]
      ])
    })

    it('counts an in-page iframe entry when the main page later steps over it', async () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, led } = followingPanes([mobile, tablet])
      mobile.route(one)
      mobile.route(two)
      await Promise.resolve()

      mobile.history.entries.push(two)
      mobile.history.index += 1
      mobile.guest.emit('did-navigate-in-page', {}, `${two}#frame`, false)
      mobile.pageStep(-2, true)

      expect(led).toHaveBeenLastCalledWith({
        leader: ids[0],
        url: one,
        stayed: [],
        inPage: true,
        offset: -2
      })
    })

    it('loads the URL in a follower whose same step lands somewhere else', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      followingPanes([mobile, tablet])
      mobile.move(one, one, true)
      // Tablet went elsewhere rather than following, so one step back is not where mobile goes.
      tablet.move('http://localhost:3000/elsewhere', 'http://localhost:3000/elsewhere', false)
      mobile.move(two, two, true)
      tablet.move(two, two, false)

      mobile.pageStep(-1, false)

      expect(tablet.goToIndex).not.toHaveBeenCalled()
      expect(tablet.loadURL.mock.calls.at(-1)).toEqual([one])
    })

    it("never leads from a follower's step arriving, in its document or not", () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { led } = followingPanes([mobile, tablet])
      mobile.route(one)
      tablet.route(one)
      mobile.route(two)
      tablet.route(two)
      led.mockClear()

      mobile.pageStep(-1, true)
      // The step sent to tablet arrives: started by no frame, in its document.
      tablet.guest.emit('did-start-navigation', {
        url: one,
        isMainFrame: true,
        isSameDocument: true,
        initiator: null
      })
      tablet.at.url = one
      tablet.guest.emit('did-navigate-in-page', {}, one, true)

      expect(tablet.goToIndex.mock.calls).toEqual([[1]])
      expect(led).toHaveBeenCalledTimes(1)
    })
  })

  describe('a page asking for a new window', () => {
    const opened = 'http://localhost:3000/opened'

    function windowOpened(host: PaneHost, pane: string, guest: WebContents, params: unknown): void {
      const call = Reflect.get(host, 'windowOpened') as (
        pane: string,
        guest: WebContents,
        params: unknown
      ) => void
      call.call(host, pane, guest, params)
    }

    it('opens in the same pane with a user gesture, and leads like a link', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, led, windowDenied, host } = followingPanes([mobile, tablet])

      windowOpened(host, ids[0], mobile.guest, { url: opened, userGesture: true })
      expect(mobile.loadURL.mock.calls).toEqual([[opened]])
      expect(led).not.toHaveBeenCalled()

      // The app loads it, so no frame starts it, but it is the page's move.
      mobile.move(opened, opened, false)

      expect(windowDenied).not.toHaveBeenCalled()
      expect(led.mock.calls).toEqual([
        [{ leader: ids[0], url: opened, stayed: [], inPage: false, offset: null }]
      ])
      expect(tablet.loadURL.mock.calls).toEqual([[opened]])
    })

    it('leads when a window opens at a fragment of the current document', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, led, loaded, host } = followingPanes([mobile, tablet])
      const fragment = `${mobile.at.url}#section`
      windowOpened(host, ids[0], mobile.guest, { url: fragment, userGesture: true })
      mobile.route(fragment)
      tablet.route(fragment)

      expect(loaded).toHaveBeenCalledWith(ids[0], fragment)
      expect(tablet.loadURL.mock.calls).toEqual([[fragment]])
      expect(led.mock.calls).toEqual([
        [{ leader: ids[0], url: fragment, stayed: [], inPage: true, offset: null }]
      ])
    })

    it('moves nothing without a gesture, and says so', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, led, windowDenied, host } = followingPanes([mobile, tablet])

      windowOpened(host, ids[0], mobile.guest, { url: opened, userGesture: false })
      windowOpened(host, ids[0], mobile.guest, { url: 'about:blank', userGesture: true })

      expect(mobile.loadURL).not.toHaveBeenCalled()
      expect(tablet.loadURL).not.toHaveBeenCalled()
      expect(led).not.toHaveBeenCalled()
      expect(windowDenied.mock.calls).toEqual([
        [ids[0], opened, 'gesture'],
        [ids[0], 'about:blank', 'scheme']
      ])
    })

    it('refuses one from a pane with no attachment to tell whether a gesture asked', () => {
      const [mobile, tablet] = [followGuest(), followGuest()]
      const { ids, windowDenied, host } = followingPanes([mobile, tablet])
      const requested = Reflect.get(host, 'windowRequested') as (
        guest: WebContents,
        url: string
      ) => void

      requested.call(host, mobile.guest, opened)

      expect(windowDenied.mock.calls).toEqual([[ids[0], opened, 'unattached']])
      expect(mobile.loadURL).not.toHaveBeenCalled()
    })
  })
})
