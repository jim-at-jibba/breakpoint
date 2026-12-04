import { resolve } from 'node:path'
import { AGENT_GUIDE } from './agent-guide'
import type { AssertCleanResult, ProblemSummary } from './assert-clean'
import { focusedPaneOf } from './canvas'
import { describeCertificateTrustReason, type CertificateState } from './certificates'
import {
  CONSOLE_LEVELS,
  isConsoleLevel,
  isCursorPosition,
  type Entry,
  type LogRead,
  type SourceLocation
} from './event-log'
import type { FollowRefusal, WindowRefusal } from './following'
import {
  CHECK_PANE_TIMEOUT_MS,
  FINDINGS_CAP,
  type CheckResult,
  type FindingGroup
} from './layout-check'
import { formatDpr } from './pane-header'
import { describeDegradation, type LoadState, type Step } from './panes'
import { looksLikePath } from './paths'
import type { Project, Zoom } from './project'
import { MAX_SETTLE_TIMEOUT_MS, SETTLE_QUIET_MS, SETTLE_TIMEOUT_MS } from './settle'
import type { Navigation, RouteName, RouteParams, Stepped } from './routes'
import type { ErrorCode } from './protocol'
import { isShotMax, SHOT_MAX_RANGE, type ShotResult } from './shot'
import type { StateSnapshot } from './state'

/**
 * Everything the `breakpoint` command accepts, declared once: the parser reads it, the
 * help text is printed from it, and the Docs' CLI reference is checked against it. A
 * flag that is not in this file is a flag the CLI does not accept.
 *
 * Only what exists is declared. Commands from later phases are absent until they ship.
 */

interface CliCommandInput {
  positional: string
  /** The token after the command name, for the commands that declare one. */
  argument: string | undefined
  cwd: string
  values: ReadonlyMap<string, readonly string[]>
  /** `--verbose`, for the commands whose params it changes: `check` and `assert-clean` lift their caps. */
  verbose: boolean
}

interface CommandSpec<N extends RouteName> {
  /** What is typed. `<path>` is the one command with no name: a path stands in for it. */
  name: string
  route: N
  summary: string
  /**
   * The one positional this command takes after its name. Required where it is declared
   * and refused where it is not, so `breakpoint quit now` stays a usage error.
   */
  argument?: CliArgumentSpec
  /**
   * The flags only this command takes, which are the route's params by another
   * spelling. Given to a command that does not declare it, such a flag is a usage error
   * rather than a param the app has to refuse.
   */
  flags?: readonly CliCommandFlagSpec[]
  /**
   * Whether `--wait` is a flag of this command, and what it prints once the panes are
   * ready. `snapshot` replaces the route's payload with the snapshot the wait ended
   * on, because that payload *is* a snapshot and the one taken before the panes loaded
   * would be a lie. `payload` keeps what the route answered. Absent, `--wait` is a usage
   * error: `quit` and `logs` have no panes to wait for.
   */
  waits?: 'snapshot' | 'payload'
  /**
   * Whether this command brings the window forward when it succeeds, which `--background`
   * is the way to skip. Only opening a project does: the developer ran it to look at
   * something, and everything else is a question rather than an act.
   */
  activates?: true
  /**
   * Whether this command starts the app when it is not running. Absent, it does. `false`
   * is `--no-launch` always: a command that answers about what the panes show now has
   * nothing to say about an app it had to start, and a closed Breakpoint must never block
   * a git hook (#110, decision 16).
   */
  launches?: false
  /**
   * The exit code a successful payload means, for a command whose answer can be "no".
   * Absent, success is 0. `check` exits 1 with findings, printing them either way.
   */
  exitCode?(data: unknown): 0 | 1
  /**
   * How long the route may hold the call before it answers, for a route that blocks by
   * design. The CLI waits that long for the answer on top of its usual patience, so the
   * route's own timeout is the one that is reported rather than the connection's.
   */
  blocksFor?(params: RouteParams<N>): number
  /**
   * The exit code for a failure, for a command whose failures do not follow
   * `exitCodeFor`. Only `shot`: its exits are 0, 2 or 3 and never 1 (#110 decision 18).
   */
  exitFor?(code: ErrorCode): number
  parseParams(input: CliCommandInput): ParsedValue<RouteParams<N>>
  /** How the route's payload reads on a terminal, when `--json` was not asked for. */
  render(data: unknown, options?: Pick<CliOptions, 'verbose'>): string
}

export type CliCommandSpec<N extends RouteName = RouteName> = {
  [R in N]: CommandSpec<R>
}[N]

export type ParsedValue<T> = { ok: true; value: T } | { ok: false; message: string }

export interface CliCommandFlagSpec {
  name: string
  /** Other spellings of the same flag: `-o` for `--output`. */
  aliases?: readonly string[]
  /**
   * How the value reads in the help text: `--since <cursor|duration>`. Absent, the flag
   * takes no value — `--errors` — and is never followed by one.
   */
  placeholder?: string
}

export interface CliArgumentSpec {
  /** How it reads in the help text: `open <url>`. */
  placeholder: string
}

/** Written once, because `parseArgv` and the command's own parser can both reach it. */
function needsArgument(name: string, argument: CliArgumentSpec): string {
  return `${name} needs ${argument.placeholder}`
}

const URL_ARGUMENT: CliArgumentSpec = { placeholder: '<url>' }

const SINCE_FLAG: CliCommandFlagSpec = { name: '--since', placeholder: '<cursor|duration>' }
const PANE_FLAG: CliCommandFlagSpec = { name: '--pane', placeholder: '<pane>' }
const LEVEL_FLAG: CliCommandFlagSpec = { name: '--level', placeholder: '<level>' }
const ERRORS_FLAG: CliCommandFlagSpec = { name: '--errors' }
const TIMEOUT_FLAG: CliCommandFlagSpec = { name: '--timeout', placeholder: '<ms>' }
const HARD_FLAG: CliCommandFlagSpec = { name: '--hard' }
const ALL_FLAG: CliCommandFlagSpec = { name: '--all' }
const OUTPUT_FLAG: CliCommandFlagSpec = {
  name: '--output',
  aliases: ['-o'],
  placeholder: '<file.png>'
}
const MAX_FLAG: CliCommandFlagSpec = { name: '--max', placeholder: '<px>' }

/**
 * What cannot be reached is 3, as everywhere; everything else `shot` fails with is 2,
 * because 1 is what a finding exits and a screenshot never finds anything.
 */
const UNREACHABLE: ReadonlySet<ErrorCode> = new Set([
  'APP_NOT_RUNNING',
  'LAUNCH_FAILED',
  'TRANSPORT_ERROR',
  'TIMEOUT'
])

/**
 * A screenshot, one image px per CSS px. The composite unless `--pane` names one: an agent
 * that wants to see whether a fix holds at every width wants every width.
 */
const SHOT_COMMAND: CliCommandSpec<'shot.take'> = {
  name: 'shot',
  route: 'shot.take',
  summary: 'Screenshot every pane as one labelled composite, or one pane, and print the PNG path',
  flags: [ALL_FLAG, PANE_FLAG, OUTPUT_FLAG, MAX_FLAG],
  exitFor: (code) => (UNREACHABLE.has(code) ? 3 : 2),
  parseParams: parseShotParams,
  render: (data) => (data as Partial<ShotResult> | undefined)?.path ?? ''
}

/**
 * The command a path invokes. `breakpoint .` and `breakpoint <path>` are both this.
 * Named for the path and not for opening, because `open` is a different command that
 * opens a URL rather than a project.
 */
export const PATH_COMMAND: CliCommandSpec<'project.open'> = {
  name: '<path>',
  route: 'project.open',
  summary: 'Open the project for that repo, creating it the first time',
  waits: 'snapshot',
  activates: true,
  parseParams: ({
    cwd,
    positional
  }: CliCommandInput): ParsedValue<RouteParams<'project.open'>> => ({
    ok: true,
    value: { path: resolve(cwd, positional) }
  }),
  render: (data) => renderSnapshot(data, 'Opened')
}

/**
 * Navigation, as an agent reaches it: one URL, every pane. What was typed is sent as
 * typed — a bare port expands in the route, so the terminal and the address bar cannot
 * disagree about what `3000` means. With nothing open it opens a project with no repo
 * path pointed at the URL, rather than refusing ([ADR-0015]).
 */
const NAVIGATE_COMMAND: CliCommandSpec<'project.navigate'> = {
  name: 'open',
  route: 'project.navigate',
  summary: 'Point every pane at a URL or a local port, opening a project if none is',
  argument: URL_ARGUMENT,
  waits: 'payload',
  // A missing argument is already a usage error by the time this runs; whitespace is
  // the case only the command itself can see.
  parseParams: ({ argument }: CliCommandInput): ParsedValue<RouteParams<'project.navigate'>> =>
    argument === undefined || argument.trim() === ''
      ? { ok: false, message: needsArgument('open', URL_ARGUMENT) }
      : { ok: true, value: { url: argument } },
  render: renderNavigation
}

/**
 * Back, forward and reload: every pane takes one step through its own history, as the
 * toolbar's buttons do. `--wait` resolves on ready exactly as `open --wait` does, because
 * the route has put every pane that moved back to loading before it answers.
 */
const STEP_COMMANDS: readonly CliCommandSpec[] = [
  {
    name: 'back',
    route: 'project.back',
    summary: 'Step every pane back through its own history',
    waits: 'payload',
    parseParams: (): ParsedValue<RouteParams<'project.back'>> => ({ ok: true, value: undefined }),
    render: renderStepped
  },
  {
    name: 'forward',
    route: 'project.forward',
    summary: 'Step every pane forward through its own history',
    waits: 'payload',
    parseParams: (): ParsedValue<RouteParams<'project.forward'>> => ({
      ok: true,
      value: undefined
    }),
    render: renderStepped
  },
  {
    name: 'reload',
    route: 'project.reload',
    summary: 'Reload every pane where it is; --hard bypasses the cache',
    flags: [HARD_FLAG],
    waits: 'payload',
    parseParams: ({ values }: CliCommandInput): ParsedValue<RouteParams<'project.reload'>> => ({
      ok: true,
      value: { hard: values.has(HARD_FLAG.name) }
    }),
    render: renderStepped
  }
]

export const CLI_COMMANDS: readonly CliCommandSpec[] = [
  PATH_COMMAND,
  NAVIGATE_COMMAND,
  ...STEP_COMMANDS,
  {
    name: 'logs',
    route: 'log.read',
    summary: 'Print what the event log holds after a cursor or within a window of time',
    flags: [SINCE_FLAG, PANE_FLAG, LEVEL_FLAG, ERRORS_FLAG],
    parseParams: parseLogParams,
    render: (data) => renderLog(data, 'Nothing')
  },
  {
    name: 'changes',
    route: 'log.read',
    summary: 'Print what went wrong and where the page went, after a cursor or within a window',
    // No level: the route's definition of a change already decides which entries count.
    flags: [SINCE_FLAG, PANE_FLAG],
    parseParams: (input) => {
      const read = parseLogParams(input)
      return read.ok ? { ok: true, value: { ...read.value, changes: true } } : read
    },
    render: (data) => renderLog(data, 'No changes')
  },
  {
    name: 'state',
    route: 'project.state',
    summary: 'Print the open project: name, repo, the URL its panes are on, and the panes',
    waits: 'snapshot',
    parseParams: (): ParsedValue<RouteParams<'project.state'>> => ({ ok: true, value: undefined }),
    render: (data) => renderSnapshot(data, 'Open')
  },
  {
    name: 'settle',
    route: 'project.settle',
    summary: `Block until every pane is settled — ready, nothing in flight, ${SETTLE_QUIET_MS}ms quiet — for up to ${SETTLE_TIMEOUT_MS / 1000}s, then print the state`,
    flags: [TIMEOUT_FLAG],
    blocksFor: ({ timeout }) => timeout ?? SETTLE_TIMEOUT_MS,
    parseParams: parseSettleParams,
    render: (data) => renderSnapshot(data, 'Settled')
  },
  SHOT_COMMAND,
  {
    name: 'check',
    route: 'layout.check',
    summary: `Run the layout checks in every pane and print the findings; exits 1 with any, and never launches the app`,
    flags: [PANE_FLAG],
    launches: false,
    blocksFor: () => CHECK_PANE_TIMEOUT_MS,
    parseParams: parseCheckParams,
    render: renderCheck,
    exitCode: (data) => (((data as Partial<CheckResult> | undefined)?.findings ?? 0) > 0 ? 1 : 0)
  },
  {
    name: 'assert-clean',
    route: 'project.assertClean',
    summary: `Run the layout checks, then exit 1 on any finding, or any error or failed request since a cursor; never launches the app`,
    flags: [SINCE_FLAG],
    launches: false,
    blocksFor: () => CHECK_PANE_TIMEOUT_MS,
    parseParams: parseAssertCleanParams,
    render: renderAssertClean,
    // Anything but an explicit clean is a failure: a gate that passes on a payload it could
    // not read is no gate.
    exitCode: (data) => ((data as Partial<AssertCleanResult> | undefined)?.clean === true ? 0 : 1)
  },
  {
    name: 'quit',
    route: 'app.quit',
    summary: 'Shut the app down cleanly, releasing the single-instance lock',
    parseParams: (): ParsedValue<RouteParams<'app.quit'>> => ({ ok: true, value: undefined }),
    render: () => 'Breakpoint is quitting.'
  }
]

/**
 * The flags as the route's params. Each filter is sent rather than applied here: only the
 * log can filter before its read limit, so a filter applied to what came back would miss
 * every match past the cap and print a clean page.
 */
function parseLogParams({ values }: CliCommandInput): ParsedValue<RouteParams<'log.read'>> {
  const params: RouteParams<'log.read'> = {}
  for (const raw of values.get(SINCE_FLAG.name) ?? []) {
    const since = parseSince(raw)
    if (!since.ok) return since
    // The last one wins whichever form each took, so one never narrows the other.
    delete params.since
    delete params.within
    Object.assign(params, since.value)
  }
  const pane = values.get(PANE_FLAG.name)?.at(-1)
  if (pane !== undefined) {
    if (pane.trim() === '') return { ok: false, message: `--pane needs ${PANE_FLAG.placeholder}` }
    params.pane = pane
  }
  const level = values.get(LEVEL_FLAG.name)?.at(-1)
  if (level !== undefined) {
    if (!isConsoleLevel(level)) {
      return {
        ok: false,
        message: `--level takes one of ${CONSOLE_LEVELS.join(', ')}, not ${level}`
      }
    }
    params.level = level
  }
  if (values.has(ERRORS_FLAG.name)) {
    if (params.level !== undefined) {
      return { ok: false, message: '--errors is --level error: give one or the other' }
    }
    params.errors = true
  }
  return { ok: true, value: params }
}

/** One pane or every pane; `--verbose` lifts the cap on how many groups come back. */
function parseCheckParams({
  values,
  verbose
}: CliCommandInput): ParsedValue<RouteParams<'layout.check'>> {
  const params: RouteParams<'layout.check'> = {}
  const pane = values.get(PANE_FLAG.name)?.at(-1)
  if (pane !== undefined) {
    if (pane.trim() === '') return { ok: false, message: `--pane needs ${PANE_FLAG.placeholder}` }
    params.pane = pane
  }
  if (verbose) params.all = true
  return { ok: true, value: params }
}

/**
 * Where to read the log from, which is required: a gate with no cursor would fail on every
 * error the log has ever held. A cursor or a duration, as `logs` takes it.
 */
function parseAssertCleanParams({
  values,
  verbose
}: CliCommandInput): ParsedValue<RouteParams<'project.assertClean'>> {
  const raw = values.get(SINCE_FLAG.name)?.at(-1)
  if (raw === undefined) {
    return { ok: false, message: `assert-clean needs --since ${SINCE_FLAG.placeholder}` }
  }
  const since = parseSince(raw)
  if (!since.ok) return since
  return { ok: true, value: { ...since.value, ...(verbose ? { all: true } : {}) } }
}

/** A whole number of milliseconds; the route's default stands when it is not given. */
function parseSettleParams({
  values
}: CliCommandInput): ParsedValue<RouteParams<'project.settle'>> {
  const raw = values.get(TIMEOUT_FLAG.name)?.at(-1)
  if (raw === undefined) return { ok: true, value: {} }
  const timeout = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_SETTLE_TIMEOUT_MS) {
    return {
      ok: false,
      message: `--timeout takes a whole number of milliseconds from 1 to ${MAX_SETTLE_TIMEOUT_MS}, not ${raw}`
    }
  }
  return { ok: true, value: { timeout } }
}

function parseShotParams({ cwd, values }: CliCommandInput): ParsedValue<RouteParams<'shot.take'>> {
  const params: RouteParams<'shot.take'> = {}
  const pane = values.get(PANE_FLAG.name)?.at(-1)
  if (pane !== undefined) {
    if (values.has(ALL_FLAG.name)) {
      return { ok: false, message: '--all and --pane ask for different shots: give one' }
    }
    if (pane.trim() === '') return { ok: false, message: `--pane needs ${PANE_FLAG.placeholder}` }
    params.pane = pane
  }
  const output = values.get(OUTPUT_FLAG.name)?.at(-1)
  if (output !== undefined) {
    if (output.trim() === '')
      return { ok: false, message: `--output needs ${OUTPUT_FLAG.placeholder}` }
    // Against the terminal's directory, which the app cannot know.
    params.path = resolve(cwd, output)
  }
  const raw = values.get(MAX_FLAG.name)?.at(-1)
  if (raw !== undefined) {
    const max = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!isShotMax(max)) {
      return {
        ok: false,
        message: `--max takes a whole number of px from ${SHOT_MAX_RANGE.min} to ${SHOT_MAX_RANGE.max}, not ${raw}`
      }
    }
    params.max = max
  }
  return { ok: true, value: params }
}

const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000
}

/**
 * A bare whole number is a cursor, as it always was; a number with a unit is a window of
 * time. A cursor never has a unit, so the two forms cannot be mistaken for each other.
 */
function parseSince(raw: string): ParsedValue<Pick<RouteParams<'log.read'>, 'since' | 'within'>> {
  if (/^\d+$/.test(raw)) {
    const since = Number(raw)
    if (isCursorPosition(since)) return { ok: true, value: { since } }
  }
  const refuse = (reason: string): ParsedValue<never> => ({
    ok: false,
    message: `--since takes a cursor position or a duration, not ${raw}: ${reason}`
  })
  const match = /^(\d+)([a-z]+)$/i.exec(raw)
  if (!match) return refuse('a duration is a whole number and a unit, as in 30s')
  const [, amount, unit] = match
  const scale = DURATION_UNITS[unit]
  if (scale === undefined) return refuse(`${unit} is not a unit: use ms, s, m or h`)
  const within = Number(amount) * scale
  if (within === 0) return refuse('a duration of 0 reads nothing')
  if (!Number.isSafeInteger(within)) return refuse('that is longer than any log has run')
  return { ok: true, value: { within } }
}

/** What each kind of finding is called on a terminal. */
const FINDING_LABELS: Readonly<Record<FindingGroup['kind'], string>> = {
  'page-overflow': 'page overflow',
  'element-overflow': 'element overflow'
}

/**
 * Findings grouped by kind + locator, with each pane they show in and its px; then what
 * was left out by the cap, the panes checked only in part, and the panes that could not be
 * checked. Locators are the page's text, so they are printed and never interpreted; one
 * cut for length already ends in `…`.
 */
function renderCheck(data: unknown): string {
  const result = data as Partial<CheckResult> | undefined
  const lines = describeCheck(result)
  const findings = result?.findings ?? 0
  const across = describeChecked(result)
  lines.push(
    findings === 0
      ? `No findings in ${across}.`
      : `${findings} ${findings === 1 ? 'finding' : 'findings'} in ${across}.`
  )
  lines.push(`Cursor ${result?.cursor ?? 0}`)
  return lines.join('\n')
}

/** How many panes a check reached, as a phrase: `3 panes`. */
function describeChecked(result: Partial<CheckResult> | undefined): string {
  const checked = (result?.panes ?? []).filter((pane) => pane.outcome !== 'skipped').length
  return `${checked} ${checked === 1 ? 'pane' : 'panes'}`
}

/** A check's groups, what the cap left out, and the panes incomplete or skipped. */
function describeCheck(result: Partial<CheckResult> | undefined): string[] {
  const groups = result?.groups ?? []
  const panes = result?.panes ?? []
  const lines: string[] = []
  for (const group of groups) {
    const where = group.panes.map((pane) => `${printable(pane.name)} ${pane.overflow}px`).join(', ')
    lines.push(`${FINDING_LABELS[group.kind]}  ${printable(group.locator)}  ${where}`)
    for (const pane of group.panes) {
      if (!pane.offenders?.length) continue
      const widest = pane.offenders
        .map((offender) => `${printable(offender.locator)} ${offender.overflow}px`)
        .join(', ')
      lines.push(`  widest in ${printable(pane.name)}: ${widest}`)
    }
  }
  const truncated = result?.truncated ?? 0
  if (truncated > 0) {
    lines.push(`… and ${truncated} more, past the first ${FINDINGS_CAP}: --verbose lists every one`)
  }
  for (const pane of panes) {
    if (pane.outcome === 'incomplete') {
      lines.push(`incomplete ${printable(pane.name)}: ${pane.reason}`)
    }
    if (pane.outcome === 'skipped') lines.push(`skipped ${printable(pane.name)}: ${pane.reason}`)
  }
  return lines
}

/** `3 errors`, `1 failed request`. */
function counted(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`
}

/**
 * One line per group of errors or failed requests: what was said, the URL a request asked
 * for, then each pane it was said in with how many times. Page text, so printed and never
 * interpreted.
 */
function describeProblems(label: string, summary: ProblemSummary | undefined): string[] {
  if (!summary || summary.count === 0) return []
  const lines = [`${label}:`]
  for (const group of summary.groups) {
    const where = group.panes
      .map((pane) => `${printable(pane.name)}${pane.count > 1 ? ` ×${pane.count}` : ''}`)
      .join(', ')
    const url = group.url ? `  ${printable(group.url)}` : ''
    lines.push(`  ${printable(group.text)}${url}  ${where}  [${group.cursor}]`)
  }
  if (summary.truncated > 0) {
    lines.push(`  … and ${summary.truncated} more: --verbose lists every one`)
  }
  return lines
}

/**
 * Findings, then errors, then failed requests, each grouped; then one line saying whether
 * the slate is clean and, if not, what is on it. The cursor last, for the next `--since`.
 */
function renderAssertClean(data: unknown, options?: Pick<CliOptions, 'verbose'>): string {
  const result = data as Partial<AssertCleanResult> | undefined
  const findings = result?.check?.findings ?? 0
  const errors = result?.errors?.count ?? 0
  const failed = result?.failedRequests?.count ?? 0
  const window =
    result?.since === null || result?.since === undefined
      ? 'in that window'
      : `since cursor ${result.since}`
  const lines: string[] = []
  lines.push(...describeCheck(result?.check))
  lines.push(...describeProblems(`Errors ${window}`, result?.errors))
  lines.push(...describeProblems(`Failed requests ${window}`, result?.failedRequests))
  const footer: string[] = []
  if (result?.droppedBefore !== undefined) {
    footer.push(`Entries before cursor ${result.droppedBefore} were evicted and were not read.`)
  }
  const across = describeChecked(result?.check)
  if (result?.clean === true) {
    footer.push(`Clean: no findings in ${across}, and no errors or failed requests ${window}.`)
  } else {
    const failing = [
      ...(findings > 0 ? [counted(findings, 'finding')] : []),
      ...(errors > 0 ? [counted(errors, 'error')] : []),
      ...(failed > 0 ? [counted(failed, 'failed request')] : [])
    ]
    footer.push(`Not clean: ${failing.length > 0 ? failing.join(', ') : 'nothing could be read'}.`)
  }
  footer.push(`Cursor ${result?.cursor ?? 0}`)
  const full = [...lines, ...footer].join('\n')
  if (options?.verbose || Buffer.byteLength(full) < 2048) return full

  const omitted = '… more details omitted: --verbose lists every one'
  let remaining = 2048 - Buffer.byteLength([omitted, ...footer, ''].join('\n'))
  const details: string[] = []
  for (const line of lines) {
    remaining -= Buffer.byteLength(line) + 1
    if (remaining < 0) break
    details.push(line)
  }
  return [...details, omitted, ...footer].join('\n')
}

function renderNavigation(data: unknown): string {
  const navigation = data as Partial<Navigation> | undefined
  const panes = navigation?.panes?.length ?? 0
  return `Pointed ${panes} ${panes === 1 ? 'pane' : 'panes'} at ${navigation?.url ?? 'nothing'}`
}

/** What a step did, as the log says it: every pane that could. */
const STEP_DESCRIPTIONS: Readonly<Record<Step, string>> = {
  back: 'every pane that could stepped back',
  forward: 'every pane that could stepped forward',
  reload: 'every pane reloaded',
  hardReload: 'every pane reloaded, bypassing the cache'
}

/** Why a pane stayed behind when another led, as the log says it. */
const NOT_FOLLOWED: Readonly<Record<FollowRefusal, string>> = {
  held: 'held on a certificate decision',
  failed: 'its page had failed to load'
}

/** Why a page's request for a new window opened nothing, as the log says it. */
const WINDOW_DENIED: Readonly<Record<WindowRefusal, string>> = {
  gesture: 'it came without a user gesture',
  scheme: 'it was not for a web page',
  unattached: 'the pane has no attachment to tell whether it came with a user gesture'
}

const STEP_VERBS: Readonly<Record<Step, string>> = {
  back: 'Stepped back',
  forward: 'Stepped forward',
  reload: 'Reloaded',
  hardReload: 'Hard reloaded'
}

function renderStepped(data: unknown): string {
  const stepped = data as Partial<Stepped> | undefined
  const moved = stepped?.panes?.length ?? 0
  const stayed = stepped?.stayed?.length ?? 0
  const line = `${STEP_VERBS[stepped?.step ?? 'reload']} ${moved} ${moved === 1 ? 'pane' : 'panes'}`
  if (stayed === 0) return line
  return `${line}; ${stayed} had nowhere to go and stayed where ${stayed === 1 ? 'it was' : 'they were'}`
}

function renderSnapshot(data: unknown, verb: string): string {
  const snapshot = data as Partial<StateSnapshot> | undefined
  const project = snapshot?.project as Project | null | undefined
  // The cursor is printed either way: a failed open leaves nothing open, and that is
  // precisely when the log is the only thing with something to say.
  const cursor = `Cursor ${snapshot?.cursor ?? 0}`
  // Certificate trust is the app's and not a project's, so it is said with nothing open
  // too — and said at all only when there is something to say, because a line reading
  // "0 trusted, 0 waiting" is noise on every run that never met one.
  const certificates = describeCertificates(snapshot?.certificates)
  if (!project) {
    return [
      'No project is open. Run `breakpoint .` in a repo, or `breakpoint open <url>`.',
      ...certificates,
      cursor
    ].join('\n')
  }
  const panes = project.panes.map((pane) => {
    const status = snapshot?.panes?.[pane.id]
    let line = `  ${pane.name.padEnd(10)}${pane.width}×${pane.height} ${formatDpr(pane.dpr)}`
    // Where the pane's page got to, which is half of what `--wait` waits for. A pane
    // that has arrived says nothing, so the ones that have not are what stands out.
    line += LOAD_DESCRIPTIONS[status?.load ?? 'pending']
    // The same two things the pane's header says, for the surface that has no header.
    if (status?.errors) line += `  errors: ${status.errors}`
    const degraded = status?.degraded ?? []
    if (degraded.length === 0) return line
    return `${line}  degraded: ${degraded.map(describeDegradation).join('; ')}`
  })
  return [
    // A project with no repo path is lost on quit ([ADR-0015]), and that is worth saying
    // to the one surface that cannot see the window.
    `${verb} ${project.name} (${project.repoPath ?? 'no repo: not saved'})`,
    `  ${project.startUrl}`,
    `  ${describeLayout(project)}, zoom ${describeZoom(project.zoom)}`,
    'Panes:',
    ...panes,
    ...certificates,
    // The position to hand to `logs --since`, which is the point of printing it.
    cursor
  ].join('\n')
}

/** What a pane's line says about its page. A pane that has arrived says nothing. */
const LOAD_DESCRIPTIONS: Readonly<Record<LoadState, string>> = {
  pending: '  loading',
  loaded: '',
  failed: '  load failed'
}

/**
 * What certificate trust holds, as one line, or nothing at all. A pane held by a waiting
 * certificate is not loading and is not failing either, and a terminal that says nothing
 * about it leaves the only surface an agent has with no way to find out.
 */
function describeCertificates(certificates: CertificateState | undefined): string[] {
  const trusted = certificates?.trusted.length ?? 0
  const waiting = certificates?.waiting.length ?? 0
  if (trusted === 0 && waiting === 0) return []
  return [`Certificates: ${trusted} trusted, ${waiting} waiting`]
}

/** `Fit` where the project says Fit: what Fit draws to is the window's, and not stored. */
function describeZoom(zoom: Zoom): string {
  return zoom === 'fit' ? 'Fit' : `${zoom}%`
}

function describeLayout(project: Project): string {
  if (project.layout === 'horizontal') return 'Horizontal'
  const focused = focusedPaneOf(project.panes, project.focusedPane)
  return `Focus on ${focused?.name ?? 'no pane'}`
}

/** `emptyLabel` is what an empty read says, which names what was asked for. */
function renderLog(data: unknown, emptyLabel: string): string {
  const read = data as Partial<LogRead> | undefined
  const entries = read?.entries ?? []
  const lines: string[] = []

  if (read?.droppedBefore !== undefined) {
    lines.push(`Entries before cursor ${read.droppedBefore} were evicted and are gone.`)
  }
  for (const entry of entries) {
    const marker = entry.truncated ? ` [truncated: ${entry.truncated.join(', ')}]` : ''
    lines.push(`${entry.cursor}  ${entry.pane ?? 'app'}  ${describeEntry(entry)}${marker}`)
  }
  if (entries.length === 0) lines.push(`${emptyLabel} after cursor ${read?.cursor ?? 0}.`)

  return lines.join('\n')
}

/** How a leader moved, as a verb phrase ending in the preposition before its URL. */
function describeLeadMove({ inPage, offset }: { inPage: boolean; offset: number | null }): string {
  const how = inPage ? ' in page' : ''
  if (offset === null) return `went${how} to`
  const entries = Math.abs(offset) === 1 ? 'entry' : 'entries'
  return `stepped ${offset < 0 ? 'back' : 'forward'} ${Math.abs(offset)} ${entries}${how} to`
}

function describeEntry(entry: Entry): string {
  switch (entry.type) {
    case 'project.openFailed':
      return `could not open ${entry.path}: ${entry.code}: ${entry.message}`
    case 'pane.added':
      return `added at ${entry.width}×${entry.height}${entry.preset ? ` from the ${entry.preset} preset` : ''}`
    case 'pane.removed':
      return 'removed from the project'
    case 'pane.resized':
      return `resized to ${entry.width}×${entry.height}`
    case 'project.layoutChanged':
      return `layout ${entry.layout}${entry.focusedPane ? `, focused pane ${entry.focusedPane}` : ''}`
    case 'project.zoomChanged':
      return `zoom ${describeZoom(entry.zoom)}`
    case 'project.navigated':
      return `every pane pointed at ${entry.url}`
    case 'project.navigationRefused':
      return `refused: ${entry.url} is outside the project's allowed origins`
    case 'project.stepped':
      return STEP_DESCRIPTIONS[entry.step]
    case 'project.led':
      return `pane ${entry.leader} ${describeLeadMove(entry)} ${entry.url}; every pane that could followed`
    case 'project.originsChanged':
      return `allowed origins ${entry.origins.length === 0 ? 'none' : entry.origins.join(', ')}`
    case 'certificate.trusted':
      return `trusted ${entry.host} ${entry.fingerprint} (${describeCertificateTrustReason(entry.reason)}, ${entry.error})`
    case 'certificate.prompted':
      return `waiting on ${entry.host} ${entry.fingerprint}: ${entry.error} loading ${entry.url}`
    case 'certificate.refused':
      return `refused ${entry.host} ${entry.fingerprint}: ${entry.error}`
    case 'certificate.forgotten':
      return `forgot the decision for ${entry.host} ${entry.fingerprint}`
    case 'pane.created':
      return `created, loading ${entry.url}`
    case 'pane.attached':
      return `attached (attempt ${entry.attempt})`
    case 'pane.attachFailed':
      return `attachment failed (attempt ${entry.attempt}, ${entry.retrying ? 'retrying after load' : 'not retrying'}): ${entry.message}`
    case 'pane.detached':
      return `degraded: attachment detached: ${entry.reason}`
    case 'pane.consoleFailed':
      return `degraded: console not captured: ${entry.message}`
    case 'pane.scrollFailed':
      return `degraded: scroll sync unavailable: ${entry.message}`
    case 'pane.scrollRecovered':
      return 'scroll sync installed again'
    case 'pane.loaded':
      return `loaded ${entry.url}`
    case 'pane.loadFailed':
      return `could not load ${entry.url}: ${entry.code} ${entry.message}`
    case 'pane.notFollowed':
      return `stayed when pane ${entry.leader} went to ${entry.url}: ${NOT_FOLLOWED[entry.reason]}`
    case 'pane.windowDenied':
      return `opened no window for ${entry.url}: ${WINDOW_DENIED[entry.reason]}`
    case 'pane.geometryMismatch':
      return `degraded: ${entry.message}`
    case 'pane.geometryMatched':
      return 'drawn at its declared size again'
    case 'pane.emulationChanged':
      return `emulation set: ${Object.entries(entry.changes)
        .map(([name, value]) => `${name} ${String(value)}`)
        .join(', ')}`
    case 'pane.emulationFailed':
      return `degraded: ${entry.capability} not emulated: ${entry.message}`
    case 'pane.emulationRecovered':
      return `${entry.capability} emulated again`
    case 'pane.destroyed':
      return 'destroyed'
    case 'layout.found':
      return `layout: ${printable(entry.message)} [${entry.id}]`
    case 'layout.resolved':
      return `layout resolved: ${FINDING_LABELS[entry.kind]} ${printable(entry.locator)} [${entry.id}]`
    case 'console.message': {
      const source = entry.source === 'console' ? '' : ` [${entry.source}]`
      const about = entry.url ? ` (${printable(entry.url)})` : ''
      return `${entry.level}${source} ${indented(entry.text)}${about}${describeLocation(entry.location)}`
    }
    case 'console.exception':
      return `error ${indented(entry.text)}${describeLocation(entry.location)}`
  }
}

/** Continuation lines are indented, so every line that starts at the margin is a cursor. */
function indented(text: string): string {
  return text
    .split('\n')
    .map((line) => printable(line))
    .join('\n    ')
}

/** Resolved, the file in the repo to open; otherwise the script, as the page reported it. */
function describeLocation(location: SourceLocation | null): string {
  if (!location) return ''
  const where = location.resolution === 'resolved' ? location.path : location.url
  return ` at ${printable(where)}:${location.line}:${location.column}`
}

/** Page text may be printed, but never interpreted as terminal control. */
function printable(text: string): string {
  let result = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    result += isTerminalControl(code) ? `\\u${code.toString(16).padStart(4, '0')}` : character
  }
  return result
}

function isTerminalControl(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  )
}

/**
 * A command the CLI answers by itself, with no route and no app: it never connects, so it
 * works with Breakpoint closed and exits 0. It takes no argument and no command flag.
 */
export interface LocalCommandSpec {
  name: string
  summary: string
  /** What it prints on stdout: text, or with `--json` one JSON object. */
  print(options: Pick<CliOptions, 'json'>): string
}

export const LOCAL_COMMANDS: readonly LocalCommandSpec[] = [
  {
    name: 'agent-guide',
    summary: 'Print a short guide to the agent loop; works without the app running',
    print: ({ json }) => (json ? JSON.stringify({ guide: AGENT_GUIDE }) : AGENT_GUIDE.trimEnd())
  }
]

export interface CliOptions {
  json: boolean
  noLaunch: boolean
  verbose: boolean
  wait: boolean
  background: boolean
}

/**
 * How long `--wait` gives the panes before it reports `TIMEOUT`. Generous enough for a
 * cold dev server to compile the page, and finite because an agent blocked forever is
 * worse than one told the app never got there.
 */
export const WAIT_TIMEOUT_MS = 30_000

export interface CliFlagSpec {
  name: string
  summary: string
  aliases?: readonly string[]
  /** The option this flag turns on, or `help`, which ends the run instead. */
  sets: keyof CliOptions | 'help'
}

export const CLI_FLAGS: readonly CliFlagSpec[] = [
  {
    name: '--json',
    summary: 'Print the route payload as JSON on stdout and nothing else',
    sets: 'json'
  },
  {
    name: '--no-launch',
    summary: 'Exit 3 rather than starting the app if it is not running',
    sets: 'noLaunch'
  },
  {
    name: '--wait',
    summary: `Block until every pane has loaded and is drawn at its declared size, for up to ${WAIT_TIMEOUT_MS / 1000}s`,
    sets: 'wait'
  },
  {
    name: '--background',
    summary: 'Start or hand off without bringing the window forward',
    sets: 'background'
  },
  {
    name: '--verbose',
    summary: 'Print diagnostics on stderr, where they cannot pollute stdout',
    sets: 'verbose'
  },
  {
    name: '--help',
    aliases: ['-h'],
    summary: 'Print this help and exit 0',
    sets: 'help'
  }
]

export interface ExitCodeSpec {
  code: number
  name: string
  summary: string
  status: 'used' | 'reserved'
}

export const EXIT_CODES: readonly ExitCodeSpec[] = [
  { code: 0, name: 'success', summary: 'The command succeeded', status: 'used' },
  {
    code: 1,
    name: 'error or findings',
    summary: 'An unexpected error, `check` found something, or `assert-clean` did not pass',
    status: 'used'
  },
  {
    code: 2,
    name: 'usage',
    summary: 'The arguments could not be parsed, or shot could not take what they asked for',
    status: 'used'
  },
  {
    code: 3,
    name: 'not running',
    summary: 'The app is not running or is unreachable',
    status: 'used'
  },
  {
    code: 4,
    name: 'denied',
    summary: 'Reserved for the Phase 6 permission tiers',
    status: 'reserved'
  },
  { code: 5, name: 'paused', summary: 'Reserved for the Phase 6 stop control', status: 'reserved' }
]

export type ArgvParse =
  | {
      kind: 'command'
      command: CliCommandSpec
      options: CliOptions
      params: RouteParams<RouteName>
    }
  | { kind: 'help'; options: CliOptions }
  | { kind: 'local'; command: LocalCommandSpec; options: CliOptions }
  | { kind: 'error'; message: string; options: CliOptions }

const FLAGS_BY_NAME: ReadonlyMap<string, CliFlagSpec> = new Map(
  CLI_FLAGS.flatMap((flag) => [flag.name, ...(flag.aliases ?? [])].map((name) => [name, flag]))
)

/**
 * Every flag any command declares, which is what lets the parser know whether a flag
 * takes the token after it before it knows which command was asked for — flags are
 * allowed on either side of the command name.
 */
const COMMAND_FLAGS_BY_NAME: ReadonlyMap<string, CliCommandFlagSpec> = new Map(
  CLI_COMMANDS.flatMap((command) =>
    (command.flags ?? []).flatMap((flag) =>
      [flag.name, ...(flag.aliases ?? [])].map((name) => [name, flag] as const)
    )
  )
)

interface GivenCommandFlag {
  flag: CliCommandFlagSpec
  /** Empty for a flag that takes no value. */
  raw: string
}

/**
 * `cwd` is where relative paths resolve. The app's own working directory is not the
 * terminal's, so the path has to be made absolute here, before it leaves the process
 * that knows.
 */
export function parseArgv(argv: readonly string[], cwd: string): ArgvParse {
  const options: CliOptions = {
    json: false,
    noLaunch: false,
    verbose: false,
    wait: false,
    background: false
  }
  const given: GivenCommandFlag[] = []
  /** The command name, then its one argument. Anything further is a usage error. */
  const positionals: string[] = []
  let help = false
  let error: string | undefined

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument.startsWith('-')) {
      const separator = argument.indexOf('=')
      const name = separator === -1 ? argument : argument.slice(0, separator)
      const commandFlag = COMMAND_FLAGS_BY_NAME.get(name)
      if (commandFlag && commandFlag.placeholder === undefined) {
        if (separator !== -1) error ??= `${commandFlag.name} takes no value`
        else given.push({ flag: commandFlag, raw: '' })
        continue
      }
      if (commandFlag) {
        if (separator !== -1) {
          given.push({ flag: commandFlag, raw: argument.slice(separator + 1) })
          continue
        }
        const next = argv[index + 1]
        const nextName = next?.split('=', 1)[0]
        if (
          next === undefined ||
          (nextName !== undefined &&
            (FLAGS_BY_NAME.has(nextName) || COMMAND_FLAGS_BY_NAME.has(nextName)))
        ) {
          error ??= `${commandFlag.name} needs ${commandFlag.placeholder}`
          continue
        }
        index += 1
        given.push({ flag: commandFlag, raw: next })
        continue
      }

      const flag = FLAGS_BY_NAME.get(argument)
      if (!flag) {
        error ??= `unknown flag ${argument}`
        continue
      }
      if (flag.sets === 'help') help = true
      else options[flag.sets] = true
      continue
    }
    if (positionals.length === 2) {
      error ??= `unexpected argument ${argument}`
      continue
    }
    positionals.push(argument)
  }

  if (error !== undefined) return { kind: 'error', message: error, options }
  if (help) return { kind: 'help', options }
  const [positional, argument] = positionals
  if (positional === undefined) {
    return { kind: 'error', message: 'no command or path given', options }
  }

  const local = LOCAL_COMMANDS.find((candidate) => candidate.name === positional)
  if (local) {
    if (argument !== undefined) {
      return { kind: 'error', message: `unexpected argument ${argument}`, options }
    }
    if (given.length > 0) {
      return {
        kind: 'error',
        message: `${given[0].flag.name} is not a flag of ${local.name}`,
        options
      }
    }
    if (options.wait) {
      return { kind: 'error', message: `--wait is not a flag of ${local.name}`, options }
    }
    return { kind: 'local', command: local, options }
  }

  const command = looksLikePath(positional)
    ? PATH_COMMAND
    : CLI_COMMANDS.find((candidate) => candidate.name === positional)
  if (!command) return { kind: 'error', message: `unknown command ${positional}`, options }
  if (!command.argument && argument !== undefined) {
    return { kind: 'error', message: `unexpected argument ${argument}`, options }
  }
  if (command.argument && argument === undefined) {
    return { kind: 'error', message: needsArgument(command.name, command.argument), options }
  }

  if (options.wait && command.waits === undefined) {
    return { kind: 'error', message: `--wait is not a flag of ${command.name}`, options }
  }

  const values = readValueFlags(command, given)
  if (!values.ok) return { kind: 'error', message: values.message, options }
  const params = command.parseParams({
    cwd,
    positional,
    argument,
    values: values.value,
    verbose: options.verbose
  })
  if (!params.ok) return { kind: 'error', message: params.message, options }

  return { kind: 'command', command, options, params: params.value }
}

function readValueFlags(
  command: CliCommandSpec,
  given: readonly GivenCommandFlag[]
): ParsedValue<ReadonlyMap<string, readonly string[]>> {
  const values = new Map<string, string[]>()
  for (const { flag, raw } of given) {
    if (!command.flags?.includes(flag)) {
      return { ok: false, message: `${flag.name} is not a flag of ${command.name}` }
    }
    const previous = values.get(flag.name) ?? []
    previous.push(raw)
    values.set(flag.name, previous)
  }
  return { ok: true, value: values }
}

/** Short and example-led, per PRD 7.3. */
export function helpText(): string {
  const flagLabel = (flag: CliFlagSpec): string => [flag.name, ...(flag.aliases ?? [])].join(', ')
  const commandLabel = (command: CliCommandSpec): string =>
    [
      command.name,
      ...(command.argument ? [command.argument.placeholder] : []),
      ...(command.flags ?? []).map((flag) =>
        flag.placeholder ? `[${flag.name} ${flag.placeholder}]` : `[${flag.name}]`
      ),
      ...(command.waits ? ['[--wait]'] : [])
    ].join(' ')

  const labels = [
    ...CLI_COMMANDS.map(commandLabel),
    ...LOCAL_COMMANDS.map((command) => command.name),
    ...CLI_FLAGS.map(flagLabel)
  ]
  const width = Math.max(...labels.map((label) => label.length)) + 2
  const pad = (text: string): string => text.padEnd(width)

  return [
    'breakpoint — a multi-viewport dev browser, driven from the terminal',
    '',
    'Usage: breakpoint <path> [flags]',
    '       breakpoint <command> [flags]',
    '',
    'Commands:',
    ...CLI_COMMANDS.map((command) => `  ${pad(commandLabel(command))}${command.summary}`),
    ...LOCAL_COMMANDS.map((command) => `  ${pad(command.name)}${command.summary}`),
    '',
    'Flags:',
    ...CLI_FLAGS.map((flag) => `  ${pad(flagLabel(flag))}${flag.summary}`),
    '',
    'Examples:',
    '  breakpoint .',
    '  breakpoint . --wait --json',
    '  breakpoint open 3000',
    '  breakpoint open https://staging.example.com/cart --json',
    '  breakpoint back --wait',
    '  breakpoint reload --hard --wait --json',
    '  breakpoint state --json | jq .project.panes',
    '  breakpoint logs --since 12 --json',
    '  breakpoint logs --errors --since 5m --json',
    '  breakpoint changes --since 30s',
    '  breakpoint settle --json',
    '  breakpoint settle --timeout 30000',
    '  breakpoint check',
    '  breakpoint check --pane 4f1c --json',
    '  breakpoint assert-clean --since 12',
    '  breakpoint assert-clean --since 10m --json',
    '  breakpoint shot --all',
    '  breakpoint shot --pane <pane> -o mobile.png --json',
    '  breakpoint quit',
    '  breakpoint agent-guide',
    ''
  ].join('\n')
}
