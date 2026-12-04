import { DEFAULT_PANEL } from './panel'
import { DEFAULT_CONSOLE_DISPLAY } from './console-floor'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { ROUTE_NAMES } from './routes'
import {
  CLI_COMMANDS,
  CLI_FLAGS,
  EXIT_CODES,
  helpText,
  parseArgv,
  PATH_COMMAND,
  type CliCommandSpec,
  type CliOptions,
  type ParsedValue
} from './cli-surface'
import type { LogRead, ReadParams } from './event-log'
import type { CheckResult } from './layout-check'
import { LOG_GROUPS_CAP, PROBLEM_TEXT_LENGTH, type AssertCleanResult } from './assert-clean'
import { foldPaneStatus } from './panes'
import { createAdHocProject, createProject } from './project'
import { paneStatusesFor, type StateSnapshot } from './state'
import type { ThemeState } from './theme'
/** The app theme every snapshot carries. Nothing in this file turns on its value. */
const DARK: ThemeState = { preference: 'system', system: 'dark', active: 'dark' }

/** Every option off, with the ones a case is about turned on. */
function options(on: Partial<CliOptions> = {}): CliOptions {
  return { json: false, noLaunch: false, verbose: false, wait: false, background: false, ...on }
}

describe('the declared surface', () => {
  it('checks command parsers against their route parameters', () => {
    expectTypeOf<CliCommandSpec<'log.read'>['parseParams']>().returns.toEqualTypeOf<
      ParsedValue<ReadParams>
    >()
    expectTypeOf<CliCommandSpec<'project.open'>['parseParams']>().returns.toEqualTypeOf<
      ParsedValue<{ path: string }>
    >()
    expectTypeOf<CliCommandSpec<'app.quit'>['parseParams']>().returns.toEqualTypeOf<
      ParsedValue<undefined>
    >()
  })

  it('points every command at a declared route', () => {
    for (const command of CLI_COMMANDS) {
      expect(ROUTE_NAMES).toContain(command.route)
    }
  })

  it('publishes no command for panes.evaluate: eval waits for the Evaluate tier (ADR-0025)', () => {
    expect(ROUTE_NAMES).toContain('panes.evaluate')
    expect(CLI_COMMANDS.map((command) => command.route)).not.toContain('panes.evaluate')
    expect(CLI_COMMANDS.map((command) => command.name)).not.toContain('eval')
    expect(parseArgv(['eval', '1'], '/cwd').kind).not.toBe('command')
  })

  it('names every flag with a double dash', () => {
    for (const flag of CLI_FLAGS) {
      expect(flag.name).toMatch(/^--[a-z][a-z-]*$/)
    }
  })

  it('declares exit codes 0 to 5, with 4 and 5 reserved for Phase 6', () => {
    expect(EXIT_CODES.map((code) => code.code)).toEqual([0, 1, 2, 3, 4, 5])
    expect(EXIT_CODES.filter((code) => code.status === 'reserved').map((c) => c.code)).toEqual([
      4, 5
    ])
  })

  it('mentions every command, flag and alias in the help text', () => {
    const help = helpText()
    for (const command of CLI_COMMANDS) expect(help).toContain(command.name)
    for (const flag of CLI_FLAGS) {
      expect(help).toContain(flag.name)
      for (const alias of flag.aliases ?? []) expect(help).toContain(alias)
    }
  })

  it('names every alias with a dash, so the parser can tell it from a command', () => {
    for (const flag of CLI_FLAGS) {
      for (const alias of flag.aliases ?? []) expect(alias).toMatch(/^-[a-zA-Z]$/)
    }
  })

  it('gives every flag something to set, so the declaration is what the parser reads', () => {
    const optionKeys = new Set(['json', 'noLaunch', 'verbose', 'wait', 'background', 'help'])
    for (const flag of CLI_FLAGS) expect(optionKeys).toContain(flag.sets)
  })

  it('names every command flag with a double dash and shows what a value flag takes', () => {
    for (const command of CLI_COMMANDS) {
      for (const flag of command.flags ?? []) {
        expect(flag.name).toMatch(/^--[a-z][a-z-]*$/)
        if (flag.placeholder !== undefined) expect(flag.placeholder).toMatch(/^<.+>$/)
      }
    }
  })

  it('mentions every command flag in the help text, beside the command that takes it', () => {
    const help = helpText()
    for (const command of CLI_COMMANDS) {
      for (const flag of command.flags ?? []) {
        const label = flag.placeholder ? `${flag.name} ${flag.placeholder}` : flag.name
        expect(help).toContain(`[${label}]`)
      }
    }
  })

  it('renders every route payload without asking what shape it is', () => {
    for (const command of CLI_COMMANDS) {
      expect(typeof command.render({})).toBe('string')
    }
  })
})

describe('parseArgv', () => {
  it('reads a bare command', () => {
    const result = parseArgv(['quit'], '/cwd')
    expect(result.kind).toBe('command')
    expect(result.kind === 'command' && result.command.name).toBe('quit')
    expect(result.kind === 'command' && result.options).toEqual(options())
  })

  it('reads flags before and after the command', () => {
    const before = parseArgv(['--json', 'quit'], '/cwd')
    const after = parseArgv(['quit', '--json'], '/cwd')
    expect(before).toEqual(after)
    expect(before.kind === 'command' && before.options.json).toBe(true)
  })

  it('reads every flag together', () => {
    const result = parseArgv(['quit', '--json', '--no-launch', '--verbose'], '/cwd')
    expect(result.kind === 'command' && result.options).toEqual(
      options({ json: true, noLaunch: true, verbose: true })
    )
  })

  it('treats --help and its -h alias as help, wherever they appear', () => {
    expect(parseArgv(['--help'], '/cwd').kind).toBe('help')
    expect(parseArgv(['-h'], '/cwd').kind).toBe('help')
    expect(parseArgv(['quit', '--help'], '/cwd').kind).toBe('help')
  })

  it('treats no arguments as a usage mistake, not as help', () => {
    expect(parseArgv([], '/cwd')).toEqual({
      kind: 'error',
      message: expect.stringContaining('command'),
      options: options()
    })
  })

  it('rejects an unknown command', () => {
    const result = parseArgv(['frobnicate'], '/cwd')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('frobnicate')
  })

  it('rejects an unknown flag', () => {
    const result = parseArgv(['quit', '--turbo'], '/cwd')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('--turbo')
  })

  it('rejects a second positional argument', () => {
    const result = parseArgv(['quit', 'now'], '/cwd')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('now')
  })

  it('rejects a lone dash rather than reading it as a command', () => {
    expect(parseArgv(['-'], '/cwd').kind).toBe('error')
  })

  it.each([
    ['--json', 'quit', '--turbo'],
    ['quit', '--turbo', '--json'],
    ['quit', 'now', '--json'],
    ['frobnicate', '--json'],
    ['--json']
  ])('retains JSON mode for invalid arguments: %j', (...argv: string[]) => {
    const result = parseArgv(argv, '/cwd')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.options.json).toBe(true)
  })
})

describe('opening a project from the command line', () => {
  const cwd = '/Users/dev/code/shop'

  it('reads a dot as the project at the working directory', () => {
    const result = parseArgv(['.'], cwd)
    expect(result.kind).toBe('command')
    expect(result.kind === 'command' && result.command.route).toBe('project.open')
    expect(result.kind === 'command' && result.params).toEqual({ path: cwd })
  })

  it.each([
    ['..', '/Users/dev/code'],
    ['../store', '/Users/dev/code/store'],
    ['./packages/web', '/Users/dev/code/shop/packages/web'],
    ['packages/web/', '/Users/dev/code/shop/packages/web'],
    ['/tmp/elsewhere', '/tmp/elsewhere']
  ])('resolves %s against the working directory before it leaves the terminal', (given, path) => {
    const result = parseArgv([given], cwd)
    expect(result.kind === 'command' && result.params).toEqual({ path })
  })

  it('still reads a bare word as a command, so a typo is a usage error and not a project', () => {
    const result = parseArgv(['frobnicate'], cwd)
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toBe('unknown command frobnicate')
  })

  it('never reads a flag as a path, whatever it contains', () => {
    const result = parseArgv(['--out/dir'], cwd)
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toBe('unknown flag --out/dir')
  })

  it('takes flags around the path', () => {
    const result = parseArgv(['--json', '.', '--no-launch'], cwd)
    expect(result.kind === 'command' && result.options).toEqual(
      options({ json: true, noLaunch: true })
    )
  })

  it('refuses a path and a command together', () => {
    expect(parseArgv(['.', 'state'], cwd).kind).toBe('error')
    expect(parseArgv(['state', '.'], cwd).kind).toBe('error')
  })

  it('reads state as the snapshot route with no params', () => {
    const result = parseArgv(['state'], cwd)
    expect(result.kind === 'command' && result.command.route).toBe('project.state')
    expect(result.kind === 'command' && result.params).toBeUndefined()
  })
})

describe('reading the event log from a terminal', () => {
  const read = (argv: string[]): ReturnType<typeof parseArgv> => parseArgv(argv, '/cwd')

  it('reads logs as the log route, with no cursor asked for', () => {
    const result = read(['logs'])
    expect(result.kind === 'command' && result.command.route).toBe('log.read')
    expect(result.kind === 'command' && result.params).toEqual({})
  })

  it('takes the cursor as a value, spelled either way', () => {
    for (const argv of [
      ['logs', '--since', '12'],
      ['logs', '--since=12']
    ]) {
      const result = read(argv)
      expect(result.kind === 'command' && result.params).toEqual({
        since: 12
      })
    }
  })

  it('takes the cursor with the other flags around it', () => {
    const result = read(['--json', 'logs', '--since', '12', '--verbose'])
    expect(result.kind === 'command' && result.params).toEqual({ since: 12 })
    expect(result.kind === 'command' && result.options).toEqual(
      options({ json: true, verbose: true })
    )
  })

  it('refuses a cursor that is not a position', () => {
    for (const given of ['later', '-1', '1.5', '']) {
      const result = read(['logs', `--since=${given}`])
      expect(result.kind, given).toBe('error')
    }
  })

  it('refuses a cursor with nothing after it', () => {
    const result = read(['logs', '--since'])
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('--since')
  })

  it.each(['--json', '--no-launch', '--verbose', '--help', '-h', '--since=12'])(
    'does not consume %s as a missing cursor value',
    (flag: string) => {
      const result = read(['logs', '--since', flag])
      expect(result.kind).toBe('error')
      expect(result.kind === 'error' && result.message).toBe('--since needs <cursor|duration>')
      if (flag === '--json') expect(result.options.json).toBe(true)
      if (flag === '--no-launch') expect(result.options.noLaunch).toBe(true)
      if (flag === '--verbose') expect(result.options.verbose).toBe(true)
    }
  )

  it('validates every repeated cursor value and uses the last valid one', () => {
    const valid = read(['logs', '--since=1', '--since', '2'])
    expect(valid.kind === 'command' && valid.params).toEqual({ since: 2 })
    expect(read(['logs', '--since=invalid', '--since=2']).kind).toBe('error')
  })

  it('never reads the cursor as a second positional', () => {
    const result = read(['logs', '--since', '12'])
    expect(result.kind).toBe('command')
  })

  it.each([
    ['30s', 30_000],
    ['5m', 300_000],
    ['2h', 7_200_000],
    ['250ms', 250]
  ])('reads --since %s as a window of time back from now', (given, within) => {
    const result = read(['logs', '--since', given])
    expect(result.kind === 'command' && result.params).toEqual({ within })
  })

  it('lets the last --since win, whichever form each one took', () => {
    const cursor = read(['logs', '--since', '5m', '--since', '12'])
    expect(cursor.kind === 'command' && cursor.params).toEqual({ since: 12 })
    const duration = read(['logs', '--since', '12', '--since', '5m'])
    expect(duration.kind === 'command' && duration.params).toEqual({ within: 300_000 })
  })

  it.each([
    ['5x', 'x is not a unit: use ms, s, m or h'],
    ['5 m', 'a duration is a whole number and a unit, as in 30s'],
    ['1.5m', 'a duration is a whole number and a unit, as in 30s'],
    ['m', 'a duration is a whole number and a unit, as in 30s'],
    ['0s', 'a duration of 0 reads nothing'],
    ['-5m', 'a duration is a whole number and a unit, as in 30s'],
    ['yesterday', 'a duration is a whole number and a unit, as in 30s']
  ])('refuses --since %s, naming what was wrong', (given, reason) => {
    const result = read(['logs', `--since=${given}`])
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toBe(
      `--since takes a cursor position or a duration, not ${given}: ${reason}`
    )
  })

  it("reads one pane, one level, or only errors, as the route's own filters", () => {
    expect(read(['logs', '--pane', 'pane-1'])).toMatchObject({ params: { pane: 'pane-1' } })
    expect(read(['logs', '--level=warn'])).toMatchObject({ params: { level: 'warn' } })
    expect(read(['logs', '--errors'])).toMatchObject({ params: { errors: true } })
    const all = read(['logs', '--errors', '--pane', 'pane-1', '--since', '5m', '--json'])
    expect(all.kind === 'command' && all.params).toEqual({
      errors: true,
      pane: 'pane-1',
      within: 300_000
    })
    expect(all.options.json).toBe(true)
  })

  it('refuses a level that is not one, naming the levels there are', () => {
    const result = read(['logs', '--level', 'fatal'])
    expect(result.kind === 'error' && result.message).toBe(
      '--level takes one of debug, log, info, warn, error, not fatal'
    )
  })

  it('refuses a pane given as nothing', () => {
    const result = read(['logs', '--pane='])
    expect(result.kind === 'error' && result.message).toBe('--pane needs <pane>')
  })

  it('refuses asking for errors and a level at once, since they are one filter', () => {
    const result = read(['logs', '--errors', '--level', 'warn'])
    expect(result.kind === 'error' && result.message).toBe(
      '--errors is --level error: give one or the other'
    )
  })

  it('takes nothing after --errors, and never reads the next token as its value', () => {
    expect(read(['logs', '--errors=yes'])).toMatchObject({
      kind: 'error',
      message: '--errors takes no value'
    })
    // The token after it is the command, not a value the flag swallowed.
    expect(read(['--errors', 'logs'])).toMatchObject({ kind: 'command', params: { errors: true } })
  })

  it.each([
    ['state', '--errors'],
    ['state', '--pane', 'pane-1'],
    ['quit', '--level', 'warn'],
    ['.', '--errors']
  ])('refuses %s %s: a flag of logs is a usage error anywhere else', (...argv) => {
    const result = read(argv)
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toMatch(/^--[a-z]+ is not a flag of /)
  })

  it('refuses the cursor on a command that does not take one, a path included', () => {
    for (const argv of [
      ['state', '--since', '12'],
      ['.', '--since', '12']
    ]) {
      const result = read(argv)
      expect(result.kind, argv.join(' ')).toBe('error')
      expect(result.kind === 'error' && result.message).toContain('--since')
    }
  })
})

describe('settling from a terminal', () => {
  const read = (argv: string[]): ReturnType<typeof parseArgv> => parseArgv(argv, '/cwd')

  it('reads settle as the settle route, leaving the timeout to the route', () => {
    const result = read(['settle', '--json'])
    expect(result.kind === 'command' && result.command.route).toBe('project.settle')
    expect(result.kind === 'command' && result.params).toEqual({})
    expect(result.kind === 'command' && result.options).toEqual(options({ json: true }))
  })

  it.each([
    [['settle', '--timeout', '2000'], 2_000],
    [['settle', '--timeout=500'], 500],
    [['--timeout', '1', 'settle'], 1]
  ])('reads %j as a timeout of %j milliseconds', (argv, timeout) => {
    const result = read(argv)
    expect(result.kind === 'command' && result.params).toEqual({ timeout })
  })

  it.each(['0', '-5', '1.5', '2s', '600001', ''])('refuses a timeout of %j', (raw) => {
    const result = read(['settle', `--timeout=${raw}`])
    expect(result.kind).toBe('error')
  })

  it('waits on the connection as long as the route may block, the default when none is given', () => {
    const settle = CLI_COMMANDS.find(
      (command): command is CliCommandSpec<'project.settle'> => command.name === 'settle'
    )
    expect(settle?.blocksFor?.({})).toBe(10_000)
    expect(settle?.blocksFor?.({ timeout: 2_000 })).toBe(2_000)
  })

  it('refuses --timeout on a command that does not take it', () => {
    const result = read(['state', '--timeout', '2000'])
    expect(result.kind === 'error' && result.message).toBe('--timeout is not a flag of state')
  })

  it('refuses --wait: settle is already stronger than ready', () => {
    expect(read(['settle', '--wait']).kind).toBe('error')
  })
})

describe('reading changes from a terminal', () => {
  const read = (argv: string[]): ReturnType<typeof parseArgv> => parseArgv(argv, '/cwd')

  it('reads the log route with the change filter, and never filters here', () => {
    const result = read(['changes'])
    expect(result.kind === 'command' && result.command.route).toBe('log.read')
    expect(result.kind === 'command' && result.params).toEqual({ changes: true })
  })

  it.each([
    [['changes', '--since', '12'], { changes: true, since: 12 }],
    [['changes', '--since=5m'], { changes: true, within: 300_000 }],
    [
      ['changes', '--pane', 'pane-1', '--since', '30s'],
      { changes: true, pane: 'pane-1', within: 30_000 }
    ]
  ])('reads %j with a cursor or a duration', (argv, params) => {
    const result = read(argv)
    expect(result.kind === 'command' && result.params).toEqual(params)
  })

  it('refuses a --since that is neither, as logs does', () => {
    expect(read(['changes', '--since', 'yesterday'])).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('--since takes a cursor position or a duration')
    })
  })

  it.each([['--errors'], ['--level', 'warn']])(
    'refuses %s: every change is one, whatever its level',
    (...flag) => {
      const result = read(['changes', ...flag])
      expect(result.kind === 'error' && result.message).toMatch(/is not a flag of changes/)
    }
  )

  it('keeps the empty log label when the CLI passes rendering options', () => {
    const logs = CLI_COMMANDS.find((command) => command.name === 'logs')
    expect(logs?.render({ entries: [], cursor: 7 }, { verbose: true })).toBe(
      'Nothing after cursor 7.'
    )
  })

  it('says there were no changes rather than printing nothing', () => {
    const changes = CLI_COMMANDS.find((command) => command.name === 'changes')
    expect(changes?.render({ entries: [], cursor: 7 })).toBe('No changes after cursor 7.')
    expect(changes?.render({ entries: [], cursor: 7, droppedBefore: 3 })).toContain(
      'Entries before cursor 3 were evicted'
    )
  })
})

describe('the log as a terminal reads it', () => {
  const logs = CLI_COMMANDS.find((command) => command.route === 'log.read')

  function render(read: LogRead): string {
    return logs?.render(read) ?? ''
  }

  it('says the log is quiet rather than printing nothing', () => {
    expect(render({ entries: [], cursor: 7 })).toContain('7')
  })

  it('marks shortened entry text in human output', () => {
    expect(
      render({
        entries: [
          {
            cursor: 1,
            time: 0,
            pane: null,
            type: 'project.openFailed',
            path: '/shortened',
            code: 'INVALID_PARAMS',
            message: 'shortened',
            truncated: ['path', 'message']
          }
        ],
        cursor: 1
      })
    ).toContain('[truncated: path, message]')
  })

  it('prints a pane lifecycle entry against its pane, saying what happened', () => {
    const text = render({
      entries: [
        { cursor: 3, time: 0, pane: 'p-1', type: 'pane.created', url: 'http://127.0.0.1:5173/' },
        {
          cursor: 4,
          time: 0,
          pane: 'p-1',
          type: 'pane.attachFailed',
          attempt: 1,
          retrying: true,
          message: 'Debugger is already attached to the target'
        },
        {
          cursor: 5,
          time: 0,
          pane: 'p-1',
          type: 'pane.detached',
          reason: 'replaced with devtools'
        },
        {
          cursor: 6,
          time: 0,
          pane: 'p-1',
          type: 'pane.consoleFailed',
          message: 'Runtime.enable: refused'
        },
        {
          cursor: 7,
          time: 0,
          pane: 'p-1',
          type: 'pane.geometryMismatch',
          expected: { width: 390, height: 844 },
          measured: { width: 390, height: 150 },
          message: 'drawn 390×150, declared 390×844 at this zoom'
        }
      ],
      cursor: 7
    })
    expect(text.split('\n')).toEqual([
      '3  p-1  created, loading http://127.0.0.1:5173/',
      '4  p-1  attachment failed (attempt 1, retrying after load): Debugger is already attached to the target',
      '5  p-1  degraded: attachment detached: replaced with devtools',
      '6  p-1  degraded: console not captured: Runtime.enable: refused',
      '7  p-1  degraded: drawn 390×150, declared 390×844 at this zoom'
    ])
  })

  it('prints a pane joining, changing size and leaving the project', () => {
    const text = render({
      entries: [
        {
          cursor: 6,
          time: 0,
          pane: 'p-2',
          type: 'pane.added',
          width: 1280,
          height: 800,
          preset: 'laptop'
        },
        { cursor: 7, time: 0, pane: 'p-2', type: 'pane.resized', width: 800, height: 1280 },
        {
          cursor: 8,
          time: 0,
          pane: 'p-3',
          type: 'pane.added',
          width: 1024,
          height: 768,
          preset: null
        },
        { cursor: 9, time: 0, pane: 'p-3', type: 'pane.removed' }
      ],
      cursor: 9
    })
    expect(text.split('\n')).toEqual([
      '6  p-2  added at 1280×800 from the laptop preset',
      '7  p-2  resized to 800×1280',
      '8  p-3  added at 1024×768',
      '9  p-3  removed from the project'
    ])
  })

  it("prints a page's console, its exceptions and the browser's messages against their pane", () => {
    const app = 'http://localhost:3000/src/App.tsx'
    const at = { url: app, line: 4, column: 11, resolution: 'failed', path: null } as const
    const resolved = { ...at, resolution: 'resolved', path: 'src/App.tsx' } as const
    const text = render({
      entries: [
        {
          cursor: 10,
          time: 0,
          pane: 'p-1',
          type: 'console.message',
          level: 'warn',
          source: 'console',
          text: 'slow render',
          args: ['slow render'],
          objects: [],
          url: null,
          location: at,
          stack: [{ ...at, function: 'render' }]
        },
        {
          cursor: 11,
          time: 0,
          pane: 'p-2',
          type: 'console.message',
          level: 'error',
          source: 'network',
          text: 'Failed to load resource: net::ERR_FAILED',
          args: [],
          objects: [],
          url: 'http://127.0.0.1:4000/data.json',
          location: null,
          stack: []
        },
        {
          cursor: 12,
          time: 0,
          pane: 'p-1',
          type: 'console.exception',
          rejection: false,
          text: 'Uncaught TypeError: nope\n  second line',
          error: 'TypeError: nope\n  second line',
          objects: [],
          location: resolved,
          stack: []
        },
        {
          cursor: 13,
          time: 0,
          pane: 'p-1',
          type: 'console.exception',
          rejection: true,
          text: 'Uncaught (in promise) no session',
          error: 'no session',
          objects: [],
          location: null,
          stack: []
        }
      ],
      cursor: 13
    })
    expect(text.split('\n')).toEqual([
      `10  p-1  warn slow render at ${app}:4:11`,
      '11  p-2  error [network] Failed to load resource: net::ERR_FAILED (http://127.0.0.1:4000/data.json)',
      // A multi-line message stays under its own cursor.
      '12  p-1  error Uncaught TypeError: nope',
      // Resolved, a location reads as the file in the repo to open.
      '      second line at src/App.tsx:4:11',
      '13  p-1  error Uncaught (in promise) no session'
    ])
  })

  it('prints page-controlled text without interpreting terminal controls', () => {
    const text = render({
      entries: [
        {
          cursor: 14,
          time: 0,
          pane: 'p-1',
          type: 'console.message',
          level: 'log',
          source: 'network',
          text: 'before\u001b]52;c;copied\u0007\rspoof\t\u202ereversed\nafter',
          args: [],
          objects: [],
          url: 'http://localhost/resource\u001b[2J',
          location: {
            url: 'http://localhost/source\u009b2J',
            line: 1,
            column: 2,
            resolution: 'failed',
            path: null
          },
          stack: []
        }
      ],
      cursor: 14
    })

    expect(text).toBe(
      '14  p-1  log [network] before\\u001b]52;c;copied\\u0007\\u000dspoof\\u0009\\u202ereversed\n' +
        '    after (http://localhost/resource\\u001b[2J) at http://localhost/source\\u009b2J:1:2'
    )
    for (const control of ['\u001b', '\u0007', '\r', '\t', '\u009b', '\u202e']) {
      expect(text).not.toContain(control)
    }
  })

  it('says what was evicted before what it is about to print', () => {
    const text = render({
      entries: [
        {
          cursor: 41,
          time: 0,
          pane: null,
          type: 'project.openFailed',
          path: '/repos/shop',
          code: 'PROJECT_UNREADABLE',
          message: '/repos/shop: corrupt'
        }
      ],
      cursor: 41,
      droppedBefore: 40
    })
    const [first, second] = text.split('\n')
    expect(first).toContain('40')
    expect(second).toContain('41')
    expect(second).toContain('/repos/shop')
    expect(second).toContain('PROJECT_UNREADABLE')
  })
})

describe('the state as a terminal reads it', () => {
  const state = CLI_COMMANDS.find((command) => command.route === 'project.state')
  const shop = createProject('/repos/shop')
  const [mobile, tablet] = shop.panes

  it('lists each pane with its size, and says which are degraded and why', () => {
    const panes = paneStatusesFor(shop, {})
    panes[tablet.id] = foldPaneStatus(panes[tablet.id], {
      type: 'attachFailed',
      message: 'Debugger is already attached to the target'
    })
    const snapshot: StateSnapshot = {
      revision: 3,
      cursor: 9,
      project: shop,
      panes,
      certificates: { trusted: [], waiting: [] },
      theme: DARK,
      switcher: { open: false },
      panel: DEFAULT_PANEL,
      console: DEFAULT_CONSOLE_DISPLAY,
      scrollSync: { enabled: true },
      shot: null
    }

    const lines = (state?.render(snapshot) ?? '').split('\n')
    expect(lines).toContain(`  ${mobile.name.padEnd(10)}390×844 @3x  loading`)
    expect(lines).toContain(
      '  Tablet    820×1180 @2x  loading  degraded: attachment: Debugger is already attached to the target'
    )
  })

  it('names a repo project by its path, and one without a repo as not saved', () => {
    const render = (project: StateSnapshot['project']): string[] =>
      (
        state?.render({
          revision: 3,
          cursor: 9,
          project,
          panes: {},
          certificates: { trusted: [], waiting: [] },
          theme: DARK,
          switcher: { open: false },
          panel: DEFAULT_PANEL,
          console: DEFAULT_CONSOLE_DISPLAY,
          scrollSync: { enabled: true },
          shot: null
        }) ?? ''
      ).split('\n')

    expect(render(shop)[0]).toMatch(/ shop \(\/repos\/shop\)$/)
    expect(render(createAdHocProject('http://localhost:5173/'))[0]).toMatch(
      / localhost:5173 \(no repo: not saved\)$/
    )
  })

  it('counts a pane’s errors, the way its header does', () => {
    const panes = paneStatusesFor(shop, {})
    panes[mobile.id] = foldPaneStatus(panes[mobile.id], { type: 'loadFailed' })
    const snapshot: StateSnapshot = {
      revision: 3,
      cursor: 9,
      project: shop,
      panes,
      certificates: { trusted: [], waiting: [] },
      theme: DARK,
      switcher: { open: false },
      panel: DEFAULT_PANEL,
      console: DEFAULT_CONSOLE_DISPLAY,
      scrollSync: { enabled: true },
      shot: null
    }

    const lines = (state?.render(snapshot) ?? '').split('\n')
    expect(lines).toContain(`  ${mobile.name.padEnd(10)}390×844 @3x  load failed  errors: 1`)
    // A pane with nothing wrong says nothing, rather than saying zero.
    expect(lines).toContain(`  ${tablet.name.padEnd(10)}820×1180 @2x  loading`)
  })

  it('says nothing about a pane that has arrived: the ones that have not are the news', () => {
    const panes = paneStatusesFor(shop, {})
    for (const id of Object.keys(panes)) {
      panes[id] = foldPaneStatus(panes[id], { type: 'loaded' })
    }
    const snapshot: StateSnapshot = {
      revision: 3,
      cursor: 9,
      project: shop,
      panes,
      certificates: { trusted: [], waiting: [] },
      theme: DARK,
      switcher: { open: false },
      panel: DEFAULT_PANEL,
      console: DEFAULT_CONSOLE_DISPLAY,
      scrollSync: { enabled: true },
      shot: null
    }

    const lines = (state?.render(snapshot) ?? '').split('\n')
    expect(lines).toContain(`  ${mobile.name.padEnd(10)}390×844 @3x`)
  })
})

describe('breakpoint open', () => {
  const cwd = '/Users/dev/code/shop'

  it('sends what was typed, so the route expands it the one way', () => {
    const result = parseArgv(['open', '3000'], cwd)
    expect(result.kind).toBe('command')
    expect(result.kind === 'command' && result.command.route).toBe('project.navigate')
    expect(result.kind === 'command' && result.params).toEqual({ url: '3000' })
  })

  it.each(['https://staging.example.com/cart', 'localhost:3000/checkout', ':5173'])(
    'takes %s as its one argument',
    (url: string) => {
      const result = parseArgv(['open', url], cwd)
      expect(result.kind === 'command' && result.params).toEqual({ url })
    }
  )

  it('reads flags on either side of the URL', () => {
    const before = parseArgv(['--json', 'open', '3000'], cwd)
    const after = parseArgv(['open', '3000', '--json'], cwd)
    expect(before).toEqual(after)
    expect(before.kind === 'command' && before.options.json).toBe(true)
  })

  it('is a usage error with no URL', () => {
    const result = parseArgv(['open'], cwd)
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toBe('open needs <url>')
  })

  it('is a usage error with a second URL', () => {
    const result = parseArgv(['open', '3000', '3001'], cwd)
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('3001')
  })

  it('refuses an argument for a command that takes none', () => {
    const result = parseArgv(['state', 'now'], cwd)
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toBe('unexpected argument now')
  })

  it('still reads a path as opening a project, not as navigating', () => {
    const result = parseArgv(['.'], cwd)
    expect(result.kind === 'command' && result.command.route).toBe('project.open')
  })

  it('renders the navigation on a terminal', () => {
    const open = CLI_COMMANDS.find((command) => command.name === 'open')!
    expect(open.render({ url: 'http://localhost:3000/', panes: ['a', 'b', 'c'] })).toBe(
      'Pointed 3 panes at http://localhost:3000/'
    )
    expect(open.render({ url: 'http://localhost:3000/', panes: ['a'] })).toContain('1 pane at')
  })

  it('shows its argument in the help text', () => {
    expect(helpText()).toContain('open <url>')
  })
})

describe('back, forward and reload', () => {
  const cwd = '/Users/dev/code/shop'

  it.each([
    [['back'], 'project.back', undefined],
    [['forward', '--wait'], 'project.forward', undefined],
    [['reload'], 'project.reload', { hard: false }],
    [['reload', '--hard', '--wait', '--json'], 'project.reload', { hard: true }],
    [['--hard', 'reload'], 'project.reload', { hard: true }]
  ])('reads %j as %s', (argv, route, params) => {
    const result = parseArgv(argv, cwd)
    expect(result.kind).toBe('command')
    expect(result.kind === 'command' && result.command.route).toBe(route)
    expect(result.kind === 'command' && result.params).toEqual(params)
  })

  it('takes --hard on reload only', () => {
    const result = parseArgv(['back', '--hard'], cwd)
    expect(result.kind === 'error' && result.message).toBe('--hard is not a flag of back')
  })

  it('takes no argument', () => {
    const result = parseArgv(['back', '2'], cwd)
    expect(result.kind === 'error' && result.message).toBe('unexpected argument 2')
  })

  it('says which panes moved and which stayed', () => {
    const render = (name: string, data: unknown): string =>
      CLI_COMMANDS.find((command) => command.name === name)!.render(data)
    expect(render('back', { step: 'back', panes: ['a', 'b'], stayed: [] })).toBe(
      'Stepped back 2 panes'
    )
    expect(render('forward', { step: 'forward', panes: ['a'], stayed: ['b'] })).toBe(
      'Stepped forward 1 pane; 1 had nowhere to go and stayed where it was'
    )
    expect(render('reload', { step: 'hardReload', panes: ['a', 'b', 'c'], stayed: [] })).toBe(
      'Hard reloaded 3 panes'
    )
  })

  it('shows --hard and --wait in the help text', () => {
    expect(helpText()).toContain('reload [--hard] [--wait]')
  })
})

describe('waiting for the panes to be ready', () => {
  const read = (argv: string[]): ReturnType<typeof parseArgv> => parseArgv(argv, '/repos/shop')

  it.each([
    ['.', 'project.open'],
    ['state', 'project.state']
  ])('takes --wait on %s, which leaves the panes loading', (name: string, route: string) => {
    const result = read([name, '--wait'])
    expect(result.kind, name).toBe('command')
    expect(result.kind === 'command' && result.command.route).toBe(route)
    expect(result.kind === 'command' && result.options.wait).toBe(true)
  })

  it('takes --wait on open, whose panes are loading when it answers', () => {
    const result = read(['open', '3000', '--wait'])
    expect(result.kind === 'command' && result.options.wait).toBe(true)
    expect(result.kind === 'command' && result.params).toEqual({ url: '3000' })
  })

  it.each(['quit', 'logs'])(
    'refuses --wait on %s, which has no panes to wait for',
    (name: string) => {
      const result = read([name, '--wait'])
      expect(result.kind, name).toBe('error')
      expect(result.kind === 'error' && result.message).toContain('--wait')
      expect(result.kind === 'error' && result.message).toContain(name)
    }
  )

  it('keeps JSON mode when it refuses the flag, so the refusal still pipes', () => {
    const result = read(['quit', '--wait', '--json'])
    expect(result.kind).toBe('error')
    expect(result.options.json).toBe(true)
  })

  it('replaces the payload with the ready snapshot only where the payload is one', () => {
    const waiting = CLI_COMMANDS.filter((command) => command.waits !== undefined)
    expect(waiting.map((command) => [command.name, command.waits])).toEqual([
      ['<path>', 'snapshot'],
      ['open', 'payload'],
      ['back', 'payload'],
      ['forward', 'payload'],
      ['reload', 'payload'],
      ['state', 'snapshot']
    ])
  })

  it('shows --wait in the help text beside each command that takes it', () => {
    const lines = helpText().split('\n')
    for (const command of CLI_COMMANDS) {
      const line = lines.find((candidate) => candidate.trim().startsWith(command.name))
      expect(line, command.name).toBeDefined()
      expect(line?.includes('[--wait]'), command.name).toBe(command.waits !== undefined)
    }
  })
})

describe('starting or handing off in the background', () => {
  it('takes --background on any command: every one of them may start the app', () => {
    for (const command of CLI_COMMANDS) {
      // A path stands in for the one command that has no name of its own.
      const name = command === PATH_COMMAND ? '.' : command.name
      const argv = command.argument ? [name, '3000'] : [name]
      // The one command with a required flag is given it.
      if (command.name === 'assert-clean') argv.push('--since', '0')
      const result = parseArgv([...argv, '--background'], '/repos/shop')
      expect(result.kind, command.name).toBe('command')
      expect(result.kind === 'command' && result.options.background).toBe(true)
    }
  })

  it('is the only thing that stops a path bringing the window forward', () => {
    const path = CLI_COMMANDS.find((command) => command.name === '<path>')
    expect(path?.activates).toBe(true)
    expect(CLI_COMMANDS.filter((command) => command.activates).map((c) => c.name)).toEqual([
      '<path>'
    ])
  })
})

describe('certificate trust on the terminal', () => {
  const trusted = {
    host: 'staging.example.com',
    fingerprint: 'sha256/AAAA',
    subject: 'staging.example.com',
    issuer: 'Acme Dev CA',
    error: 'net::ERR_CERT_AUTHORITY_INVALID',
    trustedAt: 1
  }
  const waiting = { ...trusted, url: 'https://staging.example.com/', askedAt: 2 }
  const state = CLI_COMMANDS.find((command) => command.name === 'state')
  const shop = createProject('/repos/shop')

  it('says what is trusted and what is held, with a project open and without one', () => {
    for (const project of [shop, null]) {
      const snapshot: StateSnapshot = {
        revision: 3,
        cursor: 9,
        project,
        panes: project ? paneStatusesFor(project, {}) : {},
        certificates: { trusted: [trusted], waiting: [waiting] },
        theme: DARK,
        switcher: { open: false },
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_DISPLAY,
        scrollSync: { enabled: true },
        shot: null
      }
      expect((state?.render(snapshot) ?? '').split('\n')).toContain(
        'Certificates: 1 trusted, 1 waiting'
      )
    }
  })

  it('says nothing at all when no certificate has ever been met', () => {
    const snapshot: StateSnapshot = {
      revision: 3,
      cursor: 9,
      project: null,
      panes: {},
      certificates: { trusted: [], waiting: [] },
      theme: DARK,
      switcher: { open: false },
      panel: DEFAULT_PANEL,
      console: DEFAULT_CONSOLE_DISPLAY,
      scrollSync: { enabled: true },
      shot: null
    }
    expect(state?.render(snapshot)).toBe(
      'No project is open. Run `breakpoint .` in a repo, or `breakpoint open <url>`.\nCursor 9'
    )
  })
})

describe('breakpoint shot', () => {
  function params(argv: string[]): unknown {
    const result = parseArgv(['shot', ...argv], '/work/shop')
    if (result.kind !== 'command') return result
    expect(result.command.route).toBe('shot.take')
    return result.params
  }

  it('takes the composite with no flag, or with --all', () => {
    expect(params([])).toEqual({})
    expect(params(['--all'])).toEqual({})
  })

  it('takes one pane by --pane, a path against the terminal, and a max', () => {
    expect(params(['--pane', 'mobile', '-o', 'out/m.png', '--max', '800'])).toEqual({
      pane: 'mobile',
      path: '/work/shop/out/m.png',
      max: 800
    })
    expect(params(['--output=/tmp/a.png'])).toEqual({ path: '/tmp/a.png' })
  })

  it.each([
    [['--all', '--pane', 'mobile'], '--all and --pane'],
    [['--max', '10'], '--max takes'],
    [['--max', 'big'], '--max takes'],
    [['--wait'], '--wait is not a flag of shot'],
    [['-o'], '--output needs']
  ])('refuses %j', (argv, message) => {
    const result = parseArgv(['shot', ...argv], '/work/shop')
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain(message)
  })

  it('prints the path alone, and exits 0, 2 or 3 but never 1', () => {
    const shot = CLI_COMMANDS.find((command) => command.name === 'shot')!
    expect(shot.render({ path: '/tmp/a.png', width: 1 })).toBe('/tmp/a.png')
    expect(shot.exitFor?.('APP_NOT_RUNNING')).toBe(3)
    expect(shot.exitFor?.('TIMEOUT')).toBe(3)
    for (const code of [
      'SHOT_FAILED',
      'PANE_NOT_FOUND',
      'PROJECT_NOT_OPEN',
      'INTERNAL_ERROR'
    ] as const) {
      expect(shot.exitFor?.(code)).toBe(2)
    }
  })
})

describe('checking the layout from a terminal', () => {
  const check = CLI_COMMANDS.find(
    (command): command is CliCommandSpec<'layout.check'> => command.name === 'check'
  )!

  const result: CheckResult = {
    cursor: 42,
    findings: 3,
    groups: [
      {
        kind: 'page-overflow',
        locator: ':root',
        panes: [
          {
            pane: 'm',
            name: 'Mobile',
            id: 'aaaa',
            overflow: 22,
            box: { x: 0, y: 0, width: 412, height: 844 },
            offenders: [{ locator: '.hero img', overflow: 22 }]
          }
        ]
      },
      {
        kind: 'element-overflow',
        locator: '.clip > p',
        panes: [
          {
            pane: 'm',
            name: 'Mobile',
            id: 'bbbb',
            overflow: 40,
            box: { x: 0, y: 0, width: 1, height: 1 }
          },
          {
            pane: 't',
            name: 'Tablet',
            id: 'cccc',
            overflow: 12,
            box: { x: 0, y: 0, width: 1, height: 1 }
          }
        ]
      }
    ],
    truncated: 2,
    panes: [
      { pane: 'm', name: 'Mobile', outcome: 'checked', findings: 2 },
      { pane: 't', name: 'Tablet', outcome: 'checked', findings: 1 },
      { pane: 'd', name: 'Desktop', outcome: 'skipped', reason: 'still loading' }
    ]
  }

  it('reads check as the check route, every pane and capped', () => {
    const parsed = parseArgv(['check'], '/cwd')
    expect(parsed.kind === 'command' && parsed.command.route).toBe('layout.check')
    expect(parsed.kind === 'command' && parsed.params).toEqual({})
  })

  it('narrows to one pane, and lifts the cap with --verbose', () => {
    const parsed = parseArgv(['check', '--pane', '4f1c', '--verbose'], '/cwd')
    expect(parsed.kind === 'command' && parsed.params).toEqual({ pane: '4f1c', all: true })
  })

  it('refuses --wait: check does not wait or settle', () => {
    expect(parseArgv(['check', '--wait'], '/cwd').kind).toBe('error')
  })

  it('never launches the app', () => {
    expect(check.launches).toBe(false)
  })

  it('exits 1 with findings and 0 when clean', () => {
    expect(check.exitCode?.(result)).toBe(1)
    expect(check.exitCode?.({ ...result, findings: 0, groups: [], truncated: 0 })).toBe(0)
  })

  it('groups by kind and locator, with each pane and its px', () => {
    const text = check.render(result)
    expect(text).toContain('page overflow  :root  Mobile 22px')
    expect(text).toContain('  widest in Mobile: .hero img 22px')
    expect(text).toContain('element overflow  .clip > p  Mobile 40px, Tablet 12px')
    expect(text).toContain('… and 2 more, past the first 20: --verbose lists every one')
    expect(text).toContain('skipped Desktop: still loading')
    expect(text).toContain('3 findings in 2 panes.')
    expect(text).toContain('Cursor 42')
  })

  it('lists an incomplete pane, which by itself never fails the check', () => {
    const incomplete: CheckResult = {
      cursor: 7,
      findings: 0,
      groups: [],
      truncated: 0,
      panes: [
        {
          pane: 'm',
          name: 'Mobile',
          outcome: 'incomplete',
          findings: 0,
          reason: 'the check stopped at its limit of 1000 overflowing elements, after 4312 elements'
        },
        { pane: 't', name: 'Tablet', outcome: 'checked', findings: 0 }
      ]
    }
    const text = check.render(incomplete)
    expect(text).toContain(
      'incomplete Mobile: the check stopped at its limit of 1000 overflowing elements, after 4312 elements'
    )
    expect(text).toContain('No findings in 2 panes.')
    expect(check.exitCode?.(incomplete)).toBe(0)
    expect(check.exitCode?.({ ...incomplete, findings: 1 })).toBe(1)
  })

  it('says so when it is clean', () => {
    const clean: CheckResult = { cursor: 1, findings: 0, groups: [], truncated: 0, panes: [] }
    expect(check.render(clean)).toBe('No findings in 0 panes.\nCursor 1')
  })

  it('never prints the page’s text as terminal control', () => {
    const hostile = { ...result, groups: [{ ...result.groups[1], locator: '.a\u001b[2J' }] }
    expect(check.render(hostile)).toContain('.a\\u001b[2J')
  })
})

describe('asserting a clean slate from a terminal', () => {
  const assertClean = CLI_COMMANDS.find(
    (command): command is CliCommandSpec<'project.assertClean'> => command.name === 'assert-clean'
  )!

  const clean: AssertCleanResult = {
    clean: true,
    since: 12,
    cursor: 40,
    check: {
      cursor: 40,
      findings: 0,
      groups: [],
      truncated: 0,
      panes: [
        { pane: 'm', name: 'Mobile', outcome: 'checked', findings: 0 },
        { pane: 't', name: 'Tablet', outcome: 'checked', findings: 0 }
      ]
    },
    errors: { count: 0, groups: [], truncated: 0 },
    failedRequests: { count: 0, groups: [], truncated: 0 }
  }

  const dirty: AssertCleanResult = {
    ...clean,
    clean: false,
    check: {
      ...clean.check,
      findings: 1,
      groups: [
        {
          kind: 'page-overflow',
          locator: ':root',
          panes: [
            {
              pane: 'm',
              name: 'Mobile',
              id: 'aaaa',
              overflow: 22,
              box: { x: 0, y: 0, width: 412, height: 844 }
            }
          ]
        }
      ]
    },
    errors: {
      count: 3,
      groups: [
        {
          text: 'Uncaught TypeError: x is undefined',
          url: null,
          count: 3,
          cursor: 14,
          panes: [
            { pane: 'm', name: 'Mobile', count: 2 },
            { pane: 't', name: 'Tablet', count: 1 }
          ]
        }
      ],
      truncated: 0
    },
    failedRequests: {
      count: 1,
      groups: [
        {
          text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
          url: 'http://localhost:3000/missing.png',
          count: 1,
          cursor: 15,
          panes: [{ pane: 'm', name: 'Mobile', count: 1 }]
        }
      ],
      truncated: 4
    }
  }

  it('reads assert-clean as its route, from a cursor or a window, capped unless --verbose', () => {
    const cursor = parseArgv(['assert-clean', '--since', '12'], '/cwd')
    expect(cursor.kind === 'command' && cursor.command.route).toBe('project.assertClean')
    expect(cursor.kind === 'command' && cursor.params).toEqual({ since: 12 })
    const window = parseArgv(['assert-clean', '--since', '10m', '--verbose'], '/cwd')
    expect(window.kind === 'command' && window.params).toEqual({ within: 600_000, all: true })
  })

  it('needs --since, and refuses what is not a cursor or a duration', () => {
    const missing = parseArgv(['assert-clean'], '/cwd')
    expect(missing.kind === 'error' && missing.message).toBe(
      'assert-clean needs --since <cursor|duration>'
    )
    expect(parseArgv(['assert-clean', '--since', 'soon'], '/cwd').kind).toBe('error')
    expect(parseArgv(['assert-clean', '--since', '1', '--pane', 'm'], '/cwd').kind).toBe('error')
    expect(parseArgv(['assert-clean', '--since', '1', '--wait'], '/cwd').kind).toBe('error')
  })

  it('never launches the app, and exits 1 unless the answer is clean', () => {
    expect(assertClean.launches).toBe(false)
    expect(assertClean.exitCode?.(clean)).toBe(0)
    expect(assertClean.exitCode?.(dirty)).toBe(1)
    expect(assertClean.exitCode?.(undefined)).toBe(1)
  })

  it('says it is clean, and where to read from next', () => {
    expect(assertClean.render(clean)).toBe(
      'Clean: no findings in 2 panes, and no errors or failed requests since cursor 12.\nCursor 40'
    )
    expect(assertClean.render({ ...clean, since: null })).toContain(
      'no errors or failed requests in that window.'
    )
  })

  it('names what failed, grouped, with each pane and how often', () => {
    expect(assertClean.render(dirty)).toBe(
      [
        'page overflow  :root  Mobile 22px',
        'Errors since cursor 12:',
        '  Uncaught TypeError: x is undefined  Mobile ×2, Tablet  [14]',
        'Failed requests since cursor 12:',
        '  Failed to load resource: the server responded with a status of 404 (Not Found)  http://localhost:3000/missing.png  Mobile  [15]',
        '  … and 4 more: --verbose lists every one',
        'Not clean: 1 finding, 3 errors, 1 failed request.',
        'Cursor 40'
      ].join('\n')
    )
  })

  it('stays within the ~2 KB budget at its caps', () => {
    const long = 'x'.repeat(PROBLEM_TEXT_LENGTH)
    const group = (cursor: number): AssertCleanResult['errors']['groups'][number] => ({
      text: long,
      url: 'y'.repeat(PROBLEM_TEXT_LENGTH),
      count: 1,
      cursor,
      panes: [{ pane: 'm', name: 'Mobile', count: 1 }]
    })
    const full: AssertCleanResult = {
      ...dirty,
      check: { ...clean.check },
      errors: {
        count: 9,
        groups: Array.from({ length: LOG_GROUPS_CAP }, (_, index) => group(index)),
        truncated: 9 - LOG_GROUPS_CAP
      },
      failedRequests: {
        count: 9,
        groups: Array.from({ length: LOG_GROUPS_CAP }, (_, index) => group(index + 10)),
        truncated: 9 - LOG_GROUPS_CAP
      }
    }
    expect(new TextEncoder().encode(assertClean.render(full)).length).toBeLessThan(2_048)
    full.check = dirty.check
    full.errors.groups[0].text = '界'.repeat(PROBLEM_TEXT_LENGTH)
    const capped = assertClean.render(full)
    expect(Buffer.byteLength(capped) + 1).toBeLessThanOrEqual(2048)
    expect(capped).toContain('Not clean: 1 finding, 9 errors, 9 failed requests.\nCursor 40')
    expect(capped).toContain('more details omitted')
    expect(assertClean.render(full, { verbose: true })).not.toContain('more details omitted')
  })

  it('never prints the page’s text as terminal control', () => {
    const hostile = {
      ...dirty,
      errors: { ...dirty.errors, groups: [{ ...dirty.errors.groups[0], text: 'a\u001b[2J' }] }
    }
    hostile.errors.groups[0].panes = [{ pane: 'm', name: 'Mobile\nextra line', count: 1 }]
    const text = assertClean.render(hostile)
    expect(text).toContain('a\\u001b[2J')
    expect(text).toContain('Mobile\\u000aextra line')
  })
})
