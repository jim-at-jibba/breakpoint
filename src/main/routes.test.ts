import { describe, expect, it, vi } from 'vitest'
import { EventLog, type LogRead } from '../shared/event-log'
import type { RouteResponse } from '../shared/protocol'
import type { Navigation, Surface } from '../shared/routes'
import { createDispatch, createRouteTable, type Dispatch, type Services } from './routes'
import { RouteError } from './route-error'

/**
 * The route table's own end of navigation: what it makes of the params, and that the
 * surface a call arrived from reaches the service. The service decides what to do with
 * that surface; this only proves it is told ([ADR-0013]).
 */

type Navigate = (url: string, surface: Surface) => Promise<Navigation>

interface Dispatcher {
  dispatch: Dispatch
  navigate: ReturnType<typeof vi.fn<Navigate>>
  setAllowedOrigins: ReturnType<typeof vi.fn>
  list: ReturnType<typeof vi.fn>
  step: ReturnType<typeof vi.fn>
}

/** The table over a project service that records what reached it and nothing more. */
function dispatcher(): Dispatcher {
  const navigate = vi.fn<Navigate>().mockResolvedValue({ url: 'http://localhost:3000/', panes: [] })
  const setAllowedOrigins = vi.fn().mockResolvedValue({ origins: [] })
  const list = vi.fn().mockResolvedValue({ projects: [] })
  const step = vi.fn().mockResolvedValue({ step: 'back', panes: [], stayed: [] })
  const project = { navigate, setAllowedOrigins, list, step }
  return {
    dispatch: createDispatch(createRouteTable({ project } as unknown as Services)),
    navigate,
    setAllowedOrigins,
    list,
    step
  }
}

describe('project.list', () => {
  it('takes no params and answers with what the store holds', async () => {
    const { dispatch, list } = dispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'project.list', params: undefined },
      { surface: 'window' }
    )

    expect(list).toHaveBeenCalledWith()
    expect(response).toMatchObject({ ok: true, data: { projects: [] } })
  })

  it('refuses params rather than ignoring them', async () => {
    const { dispatch, list } = dispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'project.list', params: { name: 'shop' } },
      { surface: 'window' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(list).not.toHaveBeenCalled()
  })
})

describe('project.navigate', () => {
  it('expands what was typed before the service sees it', async () => {
    const { dispatch, navigate } = dispatcher()

    await dispatch(
      { id: '1', route: 'project.navigate', params: { url: '3000' } },
      { surface: 'cli' }
    )

    expect(navigate).toHaveBeenCalledWith('http://localhost:3000/', 'cli')
  })

  it('names the surface the call arrived from', async () => {
    const { dispatch, navigate } = dispatcher()

    await dispatch(
      { id: '1', route: 'project.navigate', params: { url: 'http://localhost:3000/' } },
      { surface: 'window' }
    )

    expect(navigate).toHaveBeenCalledWith('http://localhost:3000/', 'window')
  })

  it.each(['file:///tmp/page.html', 'javascript:alert(1)', '', '   ', '0', '/checkout'])(
    'refuses %j without reaching the service',
    async (url: string) => {
      const { dispatch, navigate } = dispatcher()

      const { response } = await dispatch(
        { id: '1', route: 'project.navigate', params: { url } },
        { surface: 'cli' }
      )

      expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
      expect(navigate).not.toHaveBeenCalled()
    }
  )

  it.each([
    [undefined, 'no params at all'],
    [{}, 'no url'],
    [{ url: 7 }, 'a url that is not a string'],
    [{ url: 'http://localhost:3000/', pane: 'a' }, 'a field the route does not take']
  ])('refuses %j: %s', async (params: unknown, why: string) => {
    const { dispatch } = dispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'project.navigate', params },
      { surface: 'cli' }
    )

    expect(response, why).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
  })
})

describe('back, forward and reload', () => {
  it.each([
    ['project.back', undefined, 'back'],
    ['project.forward', undefined, 'forward'],
    ['project.reload', undefined, 'reload'],
    ['project.reload', {}, 'reload'],
    ['project.reload', { hard: false }, 'reload'],
    ['project.reload', { hard: true }, 'hardReload']
  ])('%s with %j steps every pane: %s', async (route, params, step) => {
    const { dispatch, step: stepped } = dispatcher()

    const { response } = await dispatch({ id: '1', route, params }, { surface: 'cli' })

    expect(response).toMatchObject({ ok: true })
    expect(stepped).toHaveBeenCalledWith(step, 'cli')
  })

  it.each([
    ['project.back', { hard: true }],
    ['project.reload', { hard: 'yes' }],
    ['project.reload', { hard: true, pane: 'a' }],
    ['project.reload', 'hard']
  ])('%s refuses %j without reaching the service', async (route, params) => {
    const { dispatch, step } = dispatcher()

    const { response } = await dispatch({ id: '1', route, params }, { surface: 'window' })

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(step).not.toHaveBeenCalled()
  })
})

describe('project.setAllowedOrigins', () => {
  it('hands the list to the service as given, for it to normalise', async () => {
    const { dispatch, setAllowedOrigins } = dispatcher()

    await dispatch(
      {
        id: '1',
        route: 'project.setAllowedOrigins',
        params: { origins: ['http://localhost:3000'] }
      },
      { surface: 'window' }
    )

    expect(setAllowedOrigins).toHaveBeenCalledWith(['http://localhost:3000'])
  })

  it.each([
    [{ origins: 'http://localhost:3000' }, 'a string rather than a list'],
    [{ origins: [7] }, 'a list of something other than strings'],
    [{ origins: [], url: 'a' }, 'a field the route does not take'],
    [undefined, 'no params at all']
  ])('refuses %j: %s', async (params: unknown, why: string) => {
    const { dispatch, setAllowedOrigins } = dispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'project.setAllowedOrigins', params },
      { surface: 'window' }
    )

    expect(response, why).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(setAllowedOrigins).not.toHaveBeenCalled()
  })
})

describe('the certificate routes', () => {
  interface CertificateDispatcher {
    dispatch: Dispatch
    decide: ReturnType<typeof vi.fn>
    forget: ReturnType<typeof vi.fn>
  }

  const empty = { trusted: [], waiting: [] }

  function certificateDispatcher(): CertificateDispatcher {
    const decide = vi.fn().mockResolvedValue(empty)
    const forget = vi.fn().mockResolvedValue(empty)
    const certificates = { decide, forget, list: () => empty }
    return {
      dispatch: createDispatch(createRouteTable({ certificates } as unknown as Services)),
      decide,
      forget
    }
  }

  it('hands the decision to the service as a host, a fingerprint and an answer', async () => {
    const { dispatch, decide } = certificateDispatcher()

    const { response } = await dispatch(
      {
        id: '1',
        route: 'certificates.decide',
        params: { host: 'staging.example.com', fingerprint: 'sha256/AAAA', trusted: true }
      },
      { surface: 'window' }
    )

    expect(response.ok).toBe(true)
    expect(decide).toHaveBeenCalledWith({
      host: 'staging.example.com',
      fingerprint: 'sha256/AAAA',
      trusted: true
    })
  })

  // No answer at all, no host, no fingerprint, an answer that is not a boolean, and a
  // field the route does not take: a misspelt one would be a decision that decides
  // nothing.
  it.each([
    { host: 'staging.example.com', fingerprint: 'sha256/AAAA' },
    { host: '', fingerprint: 'sha256/AAAA', trusted: true },
    { host: 'staging.example.com', fingerprint: '', trusted: true },
    { host: 'staging.example.com', fingerprint: 'sha256/AAAA', trusted: 'yes' },
    { host: 'staging.example.com', fingerprint: 'sha256/AAAA', trusted: true, port: 443 }
  ])('refuses %j without reaching the service', async (params) => {
    const { dispatch, decide } = certificateDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'certificates.decide', params },
      { surface: 'cli' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(decide).not.toHaveBeenCalled()
  })

  it('forgets by the same key, and takes nothing else', async () => {
    const { dispatch, forget } = certificateDispatcher()

    const { response } = await dispatch(
      {
        id: '1',
        route: 'certificates.forget',
        params: { host: 'staging.example.com', fingerprint: 'sha256/AAAA' }
      },
      { surface: 'cli' }
    )

    expect(response.ok).toBe(true)
    expect(forget).toHaveBeenCalledWith({
      host: 'staging.example.com',
      fingerprint: 'sha256/AAAA'
    })

    const refused = await dispatch(
      {
        id: '2',
        route: 'certificates.forget',
        params: { host: 'staging.example.com', fingerprint: 'sha256/AAAA', trusted: false }
      },
      { surface: 'cli' }
    )
    expect(refused.response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
  })

  it('lists without params, and refuses any', async () => {
    const { dispatch } = certificateDispatcher()

    const listed = await dispatch({ id: '1', route: 'certificates.list' }, { surface: 'cli' })
    expect(listed.response).toMatchObject({ ok: true, data: empty })

    const refused = await dispatch(
      { id: '2', route: 'certificates.list', params: { host: 'staging.example.com' } },
      { surface: 'cli' }
    )
    expect(refused.response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
  })
})

describe('app.setTheme', () => {
  interface ThemeDispatcher {
    dispatch: Dispatch
    setTheme: ReturnType<typeof vi.fn>
  }

  function themeDispatcher(): ThemeDispatcher {
    const setTheme = vi
      .fn()
      .mockResolvedValue({ preference: 'light', system: 'dark', active: 'light' })
    return {
      dispatch: createDispatch(createRouteTable({ app: { setTheme } } as unknown as Services)),
      setTheme
    }
  }

  it.each(['system', 'light', 'dark'])('hands %j to the service', async (preference) => {
    const { dispatch, setTheme } = themeDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setTheme', params: { preference } },
      { surface: 'cli' }
    )

    expect(response.ok).toBe(true)
    expect(setTheme).toHaveBeenCalledWith(preference)
  })

  // A pane's colour scheme spells two of its values the same way; nothing else does, and
  // a field the route does not take would be a theme that changes nothing.
  it.each([
    undefined,
    {},
    { preference: 'auto' },
    { preference: 'Light' },
    { preference: true },
    { preference: 'light', pane: 'mobile' },
    { colorScheme: 'light' }
  ])('refuses %j without reaching the service', async (params) => {
    const { dispatch, setTheme } = themeDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setTheme', params },
      { surface: 'window' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(setTheme).not.toHaveBeenCalled()
  })
})

describe('app.setPanel', () => {
  interface PanelDispatcher {
    dispatch: Dispatch
    setPanel: ReturnType<typeof vi.fn>
  }

  function panelDispatcher(): PanelDispatcher {
    const setPanel = vi
      .fn()
      .mockResolvedValue({ side: 'bottom', visible: true, sizes: { bottom: 278, right: 460 } })
    return {
      dispatch: createDispatch(createRouteTable({ app: { setPanel } } as unknown as Services)),
      setPanel
    }
  }

  it.each([
    { side: 'right' },
    { visible: false },
    { size: 320 },
    { size: 4 },
    { side: 'bottom', visible: true, size: 278.5 }
  ])('hands %j to the service as it came', async (params) => {
    const { dispatch, setPanel } = panelDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setPanel', params },
      { surface: 'cli' }
    )

    expect(response.ok).toBe(true)
    expect(setPanel).toHaveBeenCalledWith(params)
  })

  it.each([
    undefined,
    {},
    { side: 'left' },
    { side: 'top' },
    { visible: 'no' },
    { size: 0 },
    { size: -10 },
    { size: '300px' },
    { size: Number.NaN },
    { side: 'right', tab: 'console' }
  ])('refuses %j without reaching the service', async (params) => {
    const { dispatch, setPanel } = panelDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setPanel', params },
      { surface: 'window' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(setPanel).not.toHaveBeenCalled()
  })
})

describe('app.clearConsole', () => {
  // The floor is the log's last position as the call sees it, not one the caller names.
  it('clears to the log head, leaving the log as it was', async () => {
    const log = new EventLog()
    log.append(null, { type: 'project.navigated', url: 'http://localhost:3000/' })
    log.append(null, { type: 'project.zoomChanged', zoom: 50 })
    const clearConsole = vi.fn().mockReturnValue({ floor: 2, preserveLog: true })
    const dispatch = createDispatch(
      createRouteTable({ app: { clearConsole }, log } as unknown as Services)
    )

    const { response } = await dispatch(
      { id: '1', route: 'app.clearConsole', params: undefined },
      { surface: 'window' }
    )

    expect(response).toEqual({ id: '1', ok: true, data: { floor: 2, preserveLog: true } })
    expect(clearConsole).toHaveBeenCalledWith(2)
    expect(log.read().entries).toHaveLength(2)
  })

  it.each([{ floor: 0 }, { through: 12 }])(
    'refuses %j without reaching the service',
    async (params) => {
      const clearConsole = vi.fn()
      const dispatch = createDispatch(
        createRouteTable({ app: { clearConsole }, log: new EventLog() } as unknown as Services)
      )

      const { response } = await dispatch(
        { id: '1', route: 'app.clearConsole', params },
        { surface: 'cli' }
      )

      expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
      expect(clearConsole).not.toHaveBeenCalled()
    }
  )
})

describe('app.setPreserveLog', () => {
  function preserveDispatcher(): { dispatch: Dispatch; setPreserveLog: ReturnType<typeof vi.fn> } {
    const setPreserveLog = vi.fn().mockResolvedValue({ floor: 0, preserveLog: false })
    return {
      dispatch: createDispatch(
        createRouteTable({ app: { setPreserveLog } } as unknown as Services)
      ),
      setPreserveLog
    }
  }

  it.each([true, false])('hands %j to the service', async (preserveLog) => {
    const { dispatch, setPreserveLog } = preserveDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setPreserveLog', params: { preserveLog } },
      { surface: 'cli' }
    )

    expect(response.ok).toBe(true)
    expect(setPreserveLog).toHaveBeenCalledWith(preserveLog)
  })

  it.each([
    undefined,
    {},
    { preserveLog: 'false' },
    { preserveLog: 0 },
    { preserveLog: true, floor: 3 }
  ])('refuses %j without reaching the service', async (params) => {
    const { dispatch, setPreserveLog } = preserveDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setPreserveLog', params },
      { surface: 'window' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(setPreserveLog).not.toHaveBeenCalled()
  })
})

describe('app.setScrollSync', () => {
  function scrollDispatcher(): { dispatch: Dispatch; setScrollSync: ReturnType<typeof vi.fn> } {
    const setScrollSync = vi.fn().mockResolvedValue({ enabled: false })
    return {
      dispatch: createDispatch(createRouteTable({ app: { setScrollSync } } as unknown as Services)),
      setScrollSync
    }
  }

  it.each([true, false])('hands %j to the service', async (enabled) => {
    const { dispatch, setScrollSync } = scrollDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setScrollSync', params: { enabled } },
      { surface: 'cli' }
    )

    expect(response.ok).toBe(true)
    expect(setScrollSync).toHaveBeenCalledWith(enabled)
  })

  it.each([undefined, {}, { enabled: 'off' }, { enabled: 1 }, { enabled: true, pane: 'a' }])(
    'refuses %j without reaching the service',
    async (params) => {
      const { dispatch, setScrollSync } = scrollDispatcher()

      const { response } = await dispatch(
        { id: '1', route: 'app.setScrollSync', params },
        { surface: 'window' }
      )

      expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
      expect(setScrollSync).not.toHaveBeenCalled()
    }
  )
})

describe('app.setSwitcher', () => {
  interface SwitcherDispatcher {
    dispatch: Dispatch
    setSwitcher: ReturnType<typeof vi.fn>
  }

  function switcherDispatcher(): SwitcherDispatcher {
    const setSwitcher = vi.fn().mockReturnValue({ open: true })
    return {
      dispatch: createDispatch(createRouteTable({ app: { setSwitcher } } as unknown as Services)),
      setSwitcher
    }
  }

  it.each([true, false])('hands %j to the service', async (open) => {
    const { dispatch, setSwitcher } = switcherDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setSwitcher', params: { open } },
      { surface: 'window' }
    )

    expect(response.ok).toBe(true)
    expect(setSwitcher).toHaveBeenCalledWith(open)
  })

  // The menu accelerator causes this route, so a params mistake here is a dead shortcut
  // rather than a visible error: it is refused rather than read generously.
  it.each([
    undefined,
    {},
    { open: 'true' },
    { open: 1 },
    { open: null },
    { open: true, project: '/repos/shop' },
    { showing: true }
  ])('refuses %j without reaching the service', async (params) => {
    const { dispatch, setSwitcher } = switcherDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'app.setSwitcher', params },
      { surface: 'window' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(setSwitcher).not.toHaveBeenCalled()
  })
})

describe('panes.evaluate', () => {
  function evaluator(): { dispatch: Dispatch; evaluate: ReturnType<typeof vi.fn> } {
    const evaluate = vi.fn().mockResolvedValue({ results: [] })
    const panes = { evaluate }
    return {
      dispatch: createDispatch(createRouteTable({ panes } as unknown as Services)),
      evaluate
    }
  }

  it.each([
    [{ expression: 'innerWidth' }, { expression: 'innerWidth' }],
    [
      { expression: 'await fetch("/")', pane: 'pane-1' },
      { expression: 'await fetch("/")', pane: 'pane-1' }
    ]
  ])('takes %j and answers with what the pane service says', async (params, asked) => {
    const { dispatch, evaluate } = evaluator()

    const { response } = await dispatch(
      { id: '1', route: 'panes.evaluate', params },
      { surface: 'window' }
    )

    expect(evaluate).toHaveBeenCalledWith(asked)
    expect(response).toEqual({ id: '1', ok: true, data: { results: [] } })
  })

  it.each([
    ['nothing', undefined],
    ['no expression', { pane: 'pane-1' }],
    ['an expression that is not a string', { expression: 1 }],
    ['an empty expression', { expression: '  ' }],
    ['an empty pane', { expression: '1', pane: '' }],
    ['a pane that is not a string', { expression: '1', pane: 2 }],
    ['a field it does not take', { expression: '1', panes: ['pane-1'] }]
  ])('refuses %s', async (_, params) => {
    const { dispatch, evaluate } = evaluator()

    const { response } = await dispatch(
      { id: '1', route: 'panes.evaluate', params },
      { surface: 'cli' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(evaluate).not.toHaveBeenCalled()
  })
})

describe('panes.openDevTools', () => {
  function opener(): { dispatch: Dispatch; openDevTools: ReturnType<typeof vi.fn> } {
    const openDevTools = vi.fn().mockReturnValue({ opened: true })
    const panes = { openDevTools }
    return {
      dispatch: createDispatch(createRouteTable({ panes } as unknown as Services)),
      openDevTools
    }
  }

  it('opens it on the pane named, from the window or the socket', async () => {
    for (const surface of ['window', 'cli'] as const) {
      const { dispatch, openDevTools } = opener()

      const { response } = await dispatch(
        { id: '1', route: 'panes.openDevTools', params: { pane: 'pane-1' } },
        { surface }
      )

      expect(openDevTools).toHaveBeenCalledWith('pane-1')
      expect(response).toEqual({ id: '1', ok: true, data: { opened: true } })
    }
  })

  it.each([
    ['nothing', undefined],
    ['an empty pane', { pane: '' }],
    ['a pane that is not a string', { pane: 2 }],
    ['a field it does not take', { pane: 'pane-1', mode: 'bottom' }]
  ])('refuses %s', async (_, params) => {
    const { dispatch, openDevTools } = opener()

    const { response } = await dispatch(
      { id: '1', route: 'panes.openDevTools', params },
      { surface: 'cli' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(openDevTools).not.toHaveBeenCalled()
  })
})

describe('panes.expand', () => {
  function expander(): { dispatch: Dispatch; expand: ReturnType<typeof vi.fn> } {
    const expand = vi.fn().mockResolvedValue({ live: false })
    const panes = { expand }
    return {
      dispatch: createDispatch(createRouteTable({ panes } as unknown as Services)),
      expand
    }
  }

  it.each([
    [{ cursor: 12 }, { cursor: 12 }],
    [
      { cursor: 12, arg: 2 },
      { cursor: 12, arg: 2 }
    ],
    [
      { cursor: 12, arg: 2, path: ['user', 'address'] },
      { cursor: 12, arg: 2, path: ['user', 'address'] }
    ],
    [
      { cursor: 12, path: [] },
      { cursor: 12, path: [] }
    ]
  ])('takes %j and answers with what the pane service says', async (params, asked) => {
    const { dispatch, expand } = expander()

    const { response } = await dispatch(
      { id: '1', route: 'panes.expand', params },
      { surface: 'cli' }
    )

    expect(expand).toHaveBeenCalledWith(asked)
    expect(response).toEqual({ id: '1', ok: true, data: { live: false } })
  })

  it.each([
    ['nothing', undefined],
    ['no cursor', { arg: 1 }],
    ['a cursor that is not a position', { cursor: -1 }],
    ['a fractional cursor', { cursor: 1.5 }],
    ['an argument that is not an index', { cursor: 1, arg: 'first' }],
    ['a negative argument', { cursor: 1, arg: -1 }],
    ['a field it does not take', { cursor: 1, objectId: 'x' }],
    ['a path that is not a list', { cursor: 1, path: 'user' }],
    ['a path with something other than names in it', { cursor: 1, path: ['user', 2] }],
    ['a path deeper than it reaches', { cursor: 1, path: Array(33).fill('next') }]
  ])('refuses %s', async (_, params) => {
    const { dispatch, expand } = expander()

    const { response } = await dispatch(
      { id: '1', route: 'panes.expand', params },
      { surface: 'cli' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(expand).not.toHaveBeenCalled()
  })
})

describe('sources.open', () => {
  function opener(): { dispatch: Dispatch; open: ReturnType<typeof vi.fn> } {
    const open = vi.fn().mockResolvedValue({ opened: true, path: 'src/App.tsx' })
    return {
      dispatch: createDispatch(createRouteTable({ sources: { open } } as unknown as Services)),
      open
    }
  }

  it('takes an entry’s cursor and answers with what the source service says', async () => {
    const { dispatch, open } = opener()

    const { response } = await dispatch(
      { id: '1', route: 'sources.open', params: { cursor: 12 } },
      { surface: 'window' }
    )

    expect(open).toHaveBeenCalledWith(12)
    expect(response).toEqual({ id: '1', ok: true, data: { opened: true, path: 'src/App.tsx' } })
  })

  it.each([
    ['nothing', undefined],
    ['a cursor that is not a position', { cursor: -1 }],
    ['a path instead of a cursor', { path: '/etc/hosts' }],
    ['a field it does not take', { cursor: 1, path: 'src/App.tsx' }]
  ])('refuses %s', async (_, params) => {
    const { dispatch, open } = opener()

    const { response } = await dispatch(
      { id: '1', route: 'sources.open', params },
      { surface: 'cli' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(open).not.toHaveBeenCalled()
  })
})

describe('log.read', () => {
  /** The table over a real log, which is the store the route calls ([ADR-0006]). */
  function logDispatcher(): { dispatch: Dispatch; log: EventLog } {
    const log = new EventLog()
    return { dispatch: createDispatch(createRouteTable({ log } as unknown as Services)), log }
  }

  async function read(params: unknown): Promise<RouteResponse> {
    const { dispatch, log } = logDispatcher()
    log.append('pane-1', { type: 'pane.loaded', url: 'http://127.0.0.1:5173/' })
    log.append('pane-2', {
      type: 'pane.loadFailed',
      url: 'http://127.0.0.1:5173/',
      code: -102,
      message: 'ERR_CONNECTION_REFUSED'
    })
    const { response } = await dispatch({ id: '1', route: 'log.read', params }, { surface: 'cli' })
    return response
  }

  it.each([
    [undefined, [1, 2]],
    [{}, [1, 2]],
    [{ since: 1 }, [2]],
    [{ within: 60_000 }, [1, 2]],
    [{ pane: 'pane-1' }, [1]],
    [{ level: 'warn' }, [2]],
    [{ errors: true }, [2]],
    [{ since: 0, within: 60_000, pane: 'pane-2', level: 'error' }, [2]]
  ])('reads %j as filters on the log', async (params, expected) => {
    const response = await read(params)
    expect(response.ok).toBe(true)
    const entries = response.ok ? (response.data as LogRead).entries : []
    expect(entries.map((entry) => entry.cursor)).toEqual(expected)
  })

  it('reads only changes, leaving out what the developer did', async () => {
    const { dispatch, log } = logDispatcher()
    log.append('pane-1', { type: 'pane.resized', width: 844, height: 390 })
    log.append(null, { type: 'project.zoomChanged', zoom: 50 })
    log.append('pane-1', { type: 'pane.loaded', url: 'http://127.0.0.1:5173/' })
    const { response } = await dispatch(
      { id: '1', route: 'log.read', params: { changes: true, since: 0, pane: 'pane-1' } },
      { surface: 'window' }
    )
    expect(response.ok && (response.data as LogRead).entries.map((entry) => entry.cursor)).toEqual([
      3
    ])
  })

  it.each([
    [{ since: -3 }, 'since must be a cursor position'],
    [{ within: 0 }, 'within must be'],
    [{ within: 1.5 }, 'within must be'],
    [{ within: '5m' }, 'within must be'],
    [{ pane: '' }, 'pane must be a non-empty string'],
    [{ pane: 7 }, 'pane must be a non-empty string'],
    [{ level: 'fatal' }, 'level must be one of debug, log, info, warn, error'],
    [{ errors: false }, 'errors must be true'],
    [{ errors: true, level: 'warn' }, 'errors is level error'],
    [{ changes: false }, 'changes must be true'],
    [{ changes: 'yes' }, 'changes must be true'],
    [{ sinse: 12 }, 'not sinse'],
    [[], 'this route takes']
  ])('refuses %j, saying what was wrong', async (params, message) => {
    const response = await read(params)
    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(response.ok === false && response.error.message).toContain(message)
  })
})

describe('project.settle', () => {
  function settleDispatcher(): { dispatch: Dispatch; settle: ReturnType<typeof vi.fn> } {
    const settle = vi.fn().mockResolvedValue({ cursor: 3 })
    return {
      dispatch: createDispatch(createRouteTable({ settle: { settle } } as unknown as Services)),
      settle
    }
  }

  it.each([
    [undefined, undefined],
    [{}, undefined],
    [{ timeout: 2_000 }, 2_000]
  ])('hands %j to the service as a timeout of %j', async (params, timeout) => {
    const { dispatch, settle } = settleDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'project.settle', params },
      { surface: 'cli' }
    )

    expect(response).toEqual({ id: '1', ok: true, data: { cursor: 3 } })
    expect(settle).toHaveBeenCalledWith(timeout)
  })

  it.each([
    { timeout: 0 },
    { timeout: -1 },
    { timeout: 1.5 },
    { timeout: '2000' },
    { timeout: 600_001 },
    { wait: 2_000 },
    [2_000]
  ])('refuses %j without reaching the service', async (params) => {
    const { dispatch, settle } = settleDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'project.settle', params },
      { surface: 'cli' }
    )

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(settle).not.toHaveBeenCalled()
  })

  it('carries a timeout out as TIMEOUT, with the unsettled panes in its details', async () => {
    const panes = [{ pane: 'p', name: 'Mobile', reason: { kind: 'inFlight', requests: 1 } }]
    const settle = vi
      .fn()
      .mockRejectedValue(new RouteError('TIMEOUT', 'the panes did not settle', { panes }))
    const dispatch = createDispatch(createRouteTable({ settle: { settle } } as unknown as Services))

    const { response } = await dispatch({ id: '1', route: 'project.settle' }, { surface: 'cli' })

    expect(response).toEqual({
      id: '1',
      ok: false,
      error: { code: 'TIMEOUT', message: 'the panes did not settle', details: { panes } }
    })
  })
})

describe('shot.take', () => {
  function shotDispatcher(): { dispatch: Dispatch; take: ReturnType<typeof vi.fn> } {
    const take = vi.fn(async () => ({ result: { path: '/tmp/a.png' }, png: Buffer.from('') }))
    return {
      dispatch: createDispatch(createRouteTable({ shot: { take } } as unknown as Services)),
      take
    }
  }

  it('answers with the result, never the image', async () => {
    const { dispatch, take } = shotDispatcher()

    const { response } = await dispatch(
      { id: '1', route: 'shot.take', params: { pane: 'mobile', path: '/tmp/a.png', max: 800 } },
      { surface: 'cli' }
    )

    expect(response).toEqual({ id: '1', ok: true, data: { path: '/tmp/a.png' } })
    expect(take).toHaveBeenCalledWith({ pane: 'mobile', path: '/tmp/a.png', max: 800 })
  })

  it('takes no params as the composite', async () => {
    const { dispatch, take } = shotDispatcher()
    await dispatch({ id: '1', route: 'shot.take' }, { surface: 'cli' })
    expect(take).toHaveBeenCalledWith({})
  })

  it.each([
    [{ path: 'relative.png' }, 'absolute'],
    [{ max: 10 }, 'max'],
    [{ pane: '' }, 'pane'],
    [{ all: true }, 'not all'],
    [{ clipboard: 'yes' }, 'clipboard']
  ])('refuses %j', async (params, message) => {
    const { dispatch, take } = shotDispatcher()
    const { response } = await dispatch({ id: '1', route: 'shot.take', params }, { surface: 'cli' })
    expect(response.ok).toBe(false)
    expect(!response.ok && response.error.code).toBe('INVALID_PARAMS')
    expect(!response.ok && response.error.message).toContain(message)
    expect(take).not.toHaveBeenCalled()
  })
})

describe('shot.take to the clipboard and shot.reveal (#116)', () => {
  it('passes clipboard through to the service, and leaves false out', async () => {
    const take = vi.fn(async () => ({ result: { path: '/tmp/a.png' }, png: Buffer.from('') }))
    const dispatch = createDispatch(createRouteTable({ shot: { take } } as unknown as Services))

    await dispatch(
      { id: '1', route: 'shot.take', params: { pane: 'mobile', clipboard: true } },
      { surface: 'window' }
    )
    await dispatch(
      { id: '2', route: 'shot.take', params: { clipboard: false } },
      { surface: 'cli' }
    )

    expect(take).toHaveBeenNthCalledWith(1, { pane: 'mobile', clipboard: true })
    expect(take).toHaveBeenNthCalledWith(2, {})
  })

  it('reveals with no params, and refuses a path', async () => {
    const reveal = vi.fn(async () => ({ revealed: true, path: '/tmp/a.png' }))
    const dispatch = createDispatch(createRouteTable({ shot: { reveal } } as unknown as Services))

    const { response } = await dispatch({ id: '1', route: 'shot.reveal' }, { surface: 'window' })
    const { response: refused } = await dispatch(
      { id: '2', route: 'shot.reveal', params: { path: '/etc/passwd' } },
      { surface: 'cli' }
    )

    expect(response).toEqual({ id: '1', ok: true, data: { revealed: true, path: '/tmp/a.png' } })
    expect(!refused.ok && refused.error.code).toBe('INVALID_PARAMS')
    expect(reveal).toHaveBeenCalledOnce()
  })
})

describe('layout.check', () => {
  function checkDispatcher(): { dispatch: Dispatch; check: ReturnType<typeof vi.fn> } {
    const check = vi.fn().mockResolvedValue({ findings: 0 })
    return {
      dispatch: createDispatch(createRouteTable({ check: { check } } as unknown as Services)),
      check
    }
  }

  it.each([
    [undefined, {}],
    [{}, {}],
    [{ pane: 'p' }, { pane: 'p' }],
    [{ all: true }, { all: true }]
  ])('hands %j to the service as %j', async (params, request) => {
    const { dispatch, check } = checkDispatcher()
    const { response } = await dispatch(
      { id: '1', route: 'layout.check', params },
      { surface: 'cli' }
    )
    expect(response).toEqual({ id: '1', ok: true, data: { findings: 0 } })
    expect(check).toHaveBeenCalledWith(request)
  })

  it.each([{ pane: '' }, { pane: 3 }, { all: 'yes' }, { settle: true }, ['p']])(
    'refuses %j without reaching the service',
    async (params) => {
      const { dispatch, check } = checkDispatcher()
      const { response } = await dispatch(
        { id: '1', route: 'layout.check', params },
        { surface: 'cli' }
      )
      expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
      expect(check).not.toHaveBeenCalled()
    }
  )
})

describe('layout.locate', () => {
  function locateDispatcher(): { dispatch: Dispatch; locate: ReturnType<typeof vi.fn> } {
    const locate = vi.fn().mockResolvedValue({ box: null })
    return {
      dispatch: createDispatch(createRouteTable({ check: { locate } } as unknown as Services)),
      locate
    }
  }

  it('hands the pane and locator to the service', async () => {
    const { dispatch, locate } = locateDispatcher()
    const params = { pane: 'p', locator: '#banner' }
    const { response } = await dispatch(
      { id: '1', route: 'layout.locate', params },
      { surface: 'window' }
    )
    expect(response).toEqual({ id: '1', ok: true, data: { box: null } })
    expect(locate).toHaveBeenCalledWith(params)
  })

  it.each([
    undefined,
    {},
    { pane: 'p' },
    { locator: '#a' },
    { pane: '', locator: '#a' },
    { pane: 'p', locator: '' },
    { pane: 'p', locator: 3 },
    { pane: 'p', locator: 'x'.repeat(8_193) },
    { pane: 'p', locator: '#a', box: true }
  ])('refuses %j without reaching the service', async (params) => {
    const { dispatch, locate } = locateDispatcher()
    const { response } = await dispatch(
      { id: '1', route: 'layout.locate', params },
      { surface: 'cli' }
    )
    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
    expect(locate).not.toHaveBeenCalled()
  })
})

describe('project.assertClean', () => {
  function assertDispatcher(): { dispatch: Dispatch; assertClean: ReturnType<typeof vi.fn> } {
    const assertClean = vi.fn().mockResolvedValue({ clean: true })
    return {
      dispatch: createDispatch(
        createRouteTable({ assertClean: { assertClean } } as unknown as Services)
      ),
      assertClean
    }
  }

  it.each([
    [undefined, {}],
    [{}, {}],
    [{ since: 12 }, { since: 12 }],
    [{ within: 60000 }, { within: 60000 }],
    [
      { since: 0, all: true },
      { since: 0, all: true }
    ]
  ])('hands %j to the service as %j', async (params, request) => {
    const { dispatch, assertClean } = assertDispatcher()
    const { response } = await dispatch(
      { id: '1', route: 'project.assertClean', params },
      { surface: 'cli' }
    )
    expect(response).toEqual({ id: '1', ok: true, data: { clean: true } })
    expect(assertClean).toHaveBeenCalledWith(request)
  })

  it.each([{ since: -1 }, { since: 1.5 }, { within: 0 }, { all: 'yes' }, { pane: 'p' }, [12]])(
    'refuses %j without reaching the service',
    async (params) => {
      const { dispatch, assertClean } = assertDispatcher()
      const { response } = await dispatch(
        { id: '1', route: 'project.assertClean', params },
        { surface: 'cli' }
      )
      expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } })
      expect(assertClean).not.toHaveBeenCalled()
    }
  )
})
