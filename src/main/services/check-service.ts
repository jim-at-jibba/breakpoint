import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { EventLog } from '../../shared/event-log'
import {
  CHECK_PANE_TIMEOUT_MS,
  diffFindings,
  FINDINGS_CAP,
  findingsOf,
  groupFindings,
  incompleteReason,
  readBox,
  readMeasurement,
  type Box,
  type CheckedPane,
  type CheckResult,
  type Finding
} from '../../shared/layout-check'
import { detectorExpression, locateExpression } from '../../shared/layout-detector'
import {
  EMPTY_REPO_CONFIG,
  parseRepoConfig,
  REPO_CONFIG_FILE,
  type RepoConfig
} from '../../shared/repo-config'
import type { CheckRequest, LocateRequest } from '../../shared/routes'
import type { StateSnapshot } from '../../shared/state'
import { RouteError } from '../route-error'

/**
 * `check` (#111): runs the layout checks in each pane's page and reports what they found.
 * What a finding is lives in `layout-check.ts`; this gathers the measurements, decides
 * which panes can be asked, and writes what changed to the log.
 *
 * Each run is compared with the previous run of the same pane, so the log says what is
 * new (`layout.found`) and what is gone (`layout.resolved`). A skipped pane keeps its
 * previous findings: not being able to look is not the same as finding nothing. An
 * incomplete pane, whose detector stopped at its limit, reports what it found and resolves
 * nothing, because what it did not reach was not looked at either.
 */

/** What asking a pane's page to evaluate the detector came to. */
export type ProbeResult = { ok: true; value: unknown } | { ok: false; reason: string }

export interface CheckDependencies {
  snapshot(): StateSnapshot
  /** Evaluates `expression` in an isolated world of the pane's page, by value. */
  probe(pane: string, expression: string): Promise<ProbeResult>
  /** The repo's `.breakpoint.json`, or the empty config when it has none or no repo. */
  config(): Promise<RepoConfig>
  log: Pick<EventLog, 'append' | 'cursor'>
  timeout?: number
}

/**
 * The repo's `.breakpoint.json`, read per call so an edit is the one the next check sees.
 * No repo, or no file, is the empty config; a file this build will not use is
 * `CONFIG_UNREADABLE`, with the path in `details.file`.
 */
export async function loadRepoConfig(repoPath: string | null): Promise<RepoConfig> {
  if (repoPath === null) return EMPTY_REPO_CONFIG
  const file = join(repoPath, REPO_CONFIG_FILE)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_REPO_CONFIG
    const message = error instanceof Error ? error.message : String(error)
    throw new RouteError('CONFIG_UNREADABLE', `${REPO_CONFIG_FILE} could not be read: ${message}`, {
      file
    })
  }
  const parsed = parseRepoConfig(text)
  if (!parsed.ok) throw new RouteError('CONFIG_UNREADABLE', parsed.message, { file })
  return parsed.config
}

export class CheckService {
  /** The findings of each pane's last run, by pane id. */
  private readonly previous = new Map<string, { run: number; findings: Finding[] }>()
  private nextRun = 0

  constructor(private readonly dependencies: CheckDependencies) {}

  /**
   * Where the element a finding names is now in one pane (#114), or null when it names no
   * one element or the pane could not be asked. Writes nothing: locating is not a check.
   */
  async locate({ pane, locator }: LocateRequest): Promise<{ box: Box | null }> {
    const snapshot = this.dependencies.snapshot()
    const { project } = snapshot
    if (!project)
      throw new RouteError('PROJECT_NOT_OPEN', 'no project is open, so nothing can be located')
    if (!project.panes.some((each) => each.id === pane)) {
      throw new RouteError('PANE_NOT_FOUND', `the open project has no pane ${pane}`)
    }
    const probed = await this.ask(pane, snapshot, locateExpression(locator))
    return { box: probed.ok ? readBox(probed.value) : null }
  }

  async check({ pane, all }: CheckRequest = {}): Promise<CheckResult> {
    const snapshot = this.dependencies.snapshot()
    const { project } = snapshot
    if (!project)
      throw new RouteError('PROJECT_NOT_OPEN', 'no project is open, so nothing can be checked')
    if (pane !== undefined && !project.panes.some((each) => each.id === pane)) {
      throw new RouteError('PANE_NOT_FOUND', `the open project has no pane ${pane}`)
    }
    for (const id of this.previous.keys()) {
      if (!project.panes.some((each) => each.id === id)) this.previous.delete(id)
    }

    const runNumber = ++this.nextRun
    const config = await this.dependencies.config()
    const expression = detectorExpression(config.layout.ignore)
    const asked = project.panes.filter((each) => pane === undefined || each.id === pane)
    const runs = await Promise.all(
      asked.map(async (each) => ({
        pane: each,
        run: await this.run(each.id, snapshot, expression)
      }))
    )

    const invalid = [...new Set(runs.flatMap(({ run }) => (run.ok ? run.invalidSelectors : [])))]
    if (invalid.length > 0) {
      throw new RouteError(
        'CONFIG_UNREADABLE',
        `.breakpoint.json: layout.ignore has ${invalid.length === 1 ? 'a selector' : 'selectors'} no page can parse: ${invalid.join(', ')}`,
        {
          ...(project.repoPath === null ? {} : { file: join(project.repoPath, REPO_CONFIG_FILE) }),
          selectors: invalid
        }
      )
    }

    const findings: Finding[] = []
    const panes: CheckedPane[] = runs.map(({ pane: { id, name }, run }) => {
      if (!run.ok) return { pane: id, name, outcome: 'skipped', reason: run.reason }
      this.record(id, run.findings, runNumber, run.incomplete !== null)
      findings.push(...run.findings)
      if (run.incomplete !== null) {
        return {
          pane: id,
          name,
          outcome: 'incomplete',
          findings: run.findings.length,
          reason: run.incomplete
        }
      }
      return { pane: id, name, outcome: 'checked', findings: run.findings.length }
    })
    const { groups, truncated } = groupFindings(findings, project.panes, all ? null : FINDINGS_CAP)
    return {
      cursor: this.dependencies.log.cursor,
      findings: findings.length,
      groups,
      truncated,
      panes
    }
  }

  /**
   * Writes what changed in one pane since its last run, and remembers this one. A partial
   * run resolves nothing and keeps what it did not see, as a skipped one does.
   */
  private record(pane: string, findings: Finding[], run: number, partial: boolean): void {
    const previous = this.previous.get(pane)
    if (previous && previous.run > run) return
    const diff = diffFindings(previous?.findings ?? [], findings)
    const found = diff.found
    const resolved = partial ? [] : diff.resolved
    const kept = partial ? [...findings, ...diff.resolved] : findings
    for (const each of resolved) {
      this.dependencies.log.append(pane, {
        type: 'layout.resolved',
        id: each.id,
        kind: each.kind,
        locator: each.locator,
        ...(each.locatorTruncated ? { locatorTruncated: true as const } : {})
      })
    }
    for (const each of found) {
      this.dependencies.log.append(pane, {
        type: 'layout.found',
        id: each.id,
        kind: each.kind,
        locator: each.locator,
        ...(each.locatorTruncated ? { locatorTruncated: true as const } : {}),
        overflow: each.overflow,
        message: each.description
      })
    }
    this.previous.set(pane, { run, findings: kept })
  }

  private async run(
    pane: string,
    snapshot: StateSnapshot,
    expression: string
  ): Promise<
    | {
        ok: true
        findings: Finding[]
        invalidSelectors: string[]
        /** Why the check of this pane is incomplete, or null when it is not. */
        incomplete: string | null
      }
    | { ok: false; reason: string }
  > {
    const probed = await this.ask(pane, snapshot, expression)
    if (!probed.ok) return probed
    const measurement = readMeasurement(probed.value)
    if (!measurement)
      return { ok: false, reason: 'the check answered with something it could not read' }
    return {
      ok: true,
      findings: findingsOf(pane, measurement),
      invalidSelectors: measurement.invalidSelectors,
      incomplete: incompleteReason(measurement)
    }
  }

  /**
   * Evaluates `expression` in one pane's isolated world, within the pane timeout. A pane
   * still loading, whose page failed, that threw or that did not answer in time answers why.
   */
  private async ask(
    pane: string,
    snapshot: StateSnapshot,
    expression: string
  ): Promise<ProbeResult> {
    const status = snapshot.panes[pane]
    if (!status || status.load === 'pending') return { ok: false, reason: 'still loading' }
    if (status.load === 'failed') return { ok: false, reason: 'its page failed to load' }

    const timeout = this.dependencies.timeout ?? CHECK_PANE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<ProbeResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: `its page did not answer within ${timeout / 1000}s` }),
        timeout
      )
    })
    try {
      return await Promise.race([this.dependencies.probe(pane, expression), deadline])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, reason: `the check could not run: ${message}` }
    } finally {
      clearTimeout(timer)
    }
  }
}
