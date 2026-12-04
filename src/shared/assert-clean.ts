import type { Entry } from './event-log'
import type { CheckResult } from './layout-check'

/**
 * `assert-clean` (#112): the agent's single "done?" gate. A fresh layout check, then the
 * log after a cursor read for errors and failed requests. Clean only when the check found
 * nothing and the log holds neither (#110, decision 17).
 *
 * "Since" applies to the log alone. A finding is what the panes show now, so an overflow
 * older than the cursor still fails; an error older than it does not.
 *
 * Pure, so both the service and its tests read the one definition of what fails.
 */

/** Which of the two log problems an entry is. */
export const LOG_PROBLEM_KINDS = ['error', 'failed-request'] as const
export type LogProblemKind = (typeof LOG_PROBLEM_KINDS)[number]

/**
 * Groups of each kind past which the rest are only counted, so the answer stays within
 * PRD §10's ~2 KB beside the check's own findings. `all` lifts it.
 */
export const LOG_GROUPS_CAP = 4

/**
 * How much of an entry's first line, and of a URL, a group shows. Page text, so cut rather
 * than trusted, and short enough that every capped group fits the budget at its longest.
 */
export const PROBLEM_TEXT_LENGTH = 100

const CUT_MARKER = '…'

/** What one entry contributes, or nothing when it is neither an error nor a failed request. */
export interface LogProblem {
  kind: LogProblemKind
  /** The first line of what was said, cut to `PROBLEM_TEXT_LENGTH` and ending in `…` if it was. */
  text: string
  /** What a failed request asked for, when the browser said, cut alike; `null` otherwise. */
  url: string | null
}

/**
 * Whether an entry is an error or a failed request, as `assert-clean` counts them. A failed
 * request is the browser's own network message at error level, or a pane's page that did
 * not load. An error is everything else `logs --errors` reads: an exception, a message at
 * error level, a project that did not open.
 */
export function problemOf(entry: Entry): LogProblem | null {
  switch (entry.type) {
    case 'console.message':
      if (entry.level !== 'error') return null
      return {
        kind: entry.source === 'network' ? 'failed-request' : 'error',
        text: firstLine(entry.text),
        url: entry.url === null ? null : cut(entry.url)
      }
    case 'console.exception':
      return { kind: 'error', text: firstLine(entry.text), url: null }
    case 'pane.loadFailed':
      return {
        kind: 'failed-request',
        text: firstLine(`${entry.code} ${entry.message}`),
        url: cut(entry.url)
      }
    case 'project.openFailed':
      return {
        kind: 'error',
        text: firstLine(`could not open ${entry.path}: ${entry.code}: ${entry.message}`),
        url: null
      }
    default:
      return null
  }
}

function firstLine(text: string): string {
  const [line = ''] = text.split('\n', 1)
  return cut(line)
}

function cut(text: string): string {
  return text.length > PROBLEM_TEXT_LENGTH
    ? `${text.slice(0, PROBLEM_TEXT_LENGTH - CUT_MARKER.length)}${CUT_MARKER}`
    : text
}

/** One pane's part in a group. `pane` is `null` for the app's own entries. */
export interface ProblemPane {
  pane: string | null
  name: string
  count: number
}

/** The same thing said in one or more panes, after the cursor. */
export interface ProblemGroup {
  text: string
  url: string | null
  /** How many entries the group holds, in every pane. */
  count: number
  /** The first entry's position, for `logs --since` one before it. */
  cursor: number
  panes: ProblemPane[]
}

export interface ProblemSummary {
  /** Every entry of this kind after the cursor: what decides the exit code. */
  count: number
  /** In the order each was first said. */
  groups: ProblemGroup[]
  /** How many groups were left out by the cap. 0 when none were. */
  truncated: number
}

export interface AssertCleanResult {
  /** True only with no finding, no error and no failed request. */
  clean: boolean
  /** The cursor the log was read after; `null` when the read was a window of time alone. */
  since: number | null
  /** The log's position after the check's own entries: the next `--since`. */
  cursor: number
  /** The fresh layout check, as `layout.check` answers it. Not narrowed by `since`. */
  check: CheckResult
  errors: ProblemSummary
  failedRequests: ProblemSummary
  /**
   * Present only when entries after `since` had already been evicted, so errors among them
   * could not be counted.
   */
  droppedBefore?: number
}

/**
 * Collects the problems of a run of entries into one summary per kind. Grouped by kind,
 * text and URL; each group lists its panes in the order they first said it. `names` maps a
 * pane's id to its name; a pane it does not know is named by its id, and the app is `app`.
 */
export class ProblemCollector {
  private readonly groups: Record<LogProblemKind, Map<string, ProblemGroup>> = {
    error: new Map(),
    'failed-request': new Map()
  }

  constructor(private readonly names: ReadonlyMap<string, string>) {}

  add(entry: Entry): void {
    const problem = problemOf(entry)
    if (!problem) return
    const key = `${problem.text}\u0000${problem.url ?? ''}`
    const groups = this.groups[problem.kind]
    let group = groups.get(key)
    if (!group) {
      group = { text: problem.text, url: problem.url, count: 0, cursor: entry.cursor, panes: [] }
      groups.set(key, group)
    }
    group.count += 1
    let pane = group.panes.find((each) => each.pane === entry.pane)
    if (!pane) {
      pane = {
        pane: entry.pane,
        name: entry.pane === null ? 'app' : (this.names.get(entry.pane) ?? entry.pane),
        count: 0
      }
      group.panes.push(pane)
    }
    pane.count += 1
  }

  summary(kind: LogProblemKind, cap: number | null): ProblemSummary {
    const all = [...this.groups[kind].values()].sort((a, b) => a.cursor - b.cursor)
    const count = all.reduce((sum, group) => sum + group.count, 0)
    if (cap === null || all.length <= cap) return { count, groups: all, truncated: 0 }
    return { count, groups: all.slice(0, cap), truncated: all.length - cap }
  }
}

/** Whether a check and two summaries make a clean slate. */
export function isClean(
  check: Pick<CheckResult, 'findings'>,
  errors: Pick<ProblemSummary, 'count'>,
  failedRequests: Pick<ProblemSummary, 'count'>
): boolean {
  return check.findings === 0 && errors.count === 0 && failedRequests.count === 0
}
