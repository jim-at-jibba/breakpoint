import {
  isClean,
  LOG_GROUPS_CAP,
  ProblemCollector,
  type AssertCleanResult
} from '../../shared/assert-clean'
import type { EventLog } from '../../shared/event-log'
import type { CheckResult } from '../../shared/layout-check'
import type { AssertCleanRequest, CheckRequest } from '../../shared/routes'

/**
 * `assert-clean` (#112): one answer to "am I done?". It runs a fresh layout check in every
 * pane, then reads the log after the cursor for errors and failed requests; what counts as
 * either is `assert-clean.ts`'s. "Since" narrows the log alone, so a finding that predates
 * the cursor still fails (#110, decision 17).
 *
 * Its own service rather than a method of `CheckService`, because it reads the log as well
 * as the panes; the check it runs is the same one `layout.check` runs, entries and all.
 */
export interface AssertCleanDependencies {
  check(request: CheckRequest): Promise<CheckResult>
  log: Pick<EventLog, 'read' | 'cursor'>
}

export class AssertCleanService {
  constructor(private readonly dependencies: AssertCleanDependencies) {}

  async assertClean({ since, within, all }: AssertCleanRequest = {}): Promise<AssertCleanResult> {
    const check = await this.dependencies.check(all ? { all: true } : {})
    const { log } = this.dependencies
    const head = log.cursor
    const collector = new ProblemCollector(
      new Map(check.panes.map((pane) => [pane.pane, pane.name]))
    )

    // A read stops at its own entry and byte limits, so it is repeated until it has caught
    // up with where the log was once the check had written its entries. Counting only the
    // first read would pass a page with more errors than one read can carry.
    let from = since ?? 0
    let droppedBefore: number | undefined
    for (let first = true; ; first = false) {
      const read = log.read({
        since: from,
        ...(within === undefined ? {} : { within }),
        errors: true
      })
      if (first && read.droppedBefore !== undefined) droppedBefore = read.droppedBefore
      for (const entry of read.entries) if (entry.cursor <= head) collector.add(entry)
      if (read.entries.length === 0 || read.cursor >= head || read.cursor <= from) break
      from = read.cursor
    }

    const cap = all ? null : LOG_GROUPS_CAP
    const errors = collector.summary('error', cap)
    const failedRequests = collector.summary('failed-request', cap)
    return {
      clean: isClean(check, errors, failedRequests),
      since: since ?? (within === undefined ? 0 : null),
      cursor: check.cursor,
      check,
      errors,
      failedRequests,
      ...(droppedBefore === undefined ? {} : { droppedBefore })
    }
  }
}
