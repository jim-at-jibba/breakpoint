import { stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import type { EventLog } from '../../shared/event-log'
import type { SourceOpened } from '../../shared/routes'

/**
 * Sources: getting from a console row to the file it names ([ADR-0027]).
 *
 * The route takes an entry's cursor rather than a path, so what it can open is exactly
 * what the log says happened: a resolved location, in the open project's repo. A caller
 * on the socket cannot use it to open anything else on the machine.
 */

/**
 * Opens one file at a line and column in the developer's editor, or failing that with
 * the system's default handler for it. Bound to Electron and the process table in the
 * adapter; a test hands in a recorder.
 */
export type SourceOpener = (file: string, line: number, column: number) => void

export class SourceService {
  constructor(
    private readonly log: EventLog,
    private readonly repoPath: () => string | null,
    private readonly opener: SourceOpener
  ) {}

  /**
   * Opens the file an entry's location names, at its line. `opened` is false, rather than
   * an error, whenever there is nothing to open: the entry has been evicted or has no
   * location, its location did not resolve to the repo ([ADR-0020]), the project has no
   * repo, or the file is no longer there.
   */
  async open(cursor: number): Promise<SourceOpened> {
    const entry = this.log.at(cursor)
    const location =
      entry && (entry.type === 'console.message' || entry.type === 'console.exception')
        ? entry.location
        : null
    const repo = this.repoPath()
    if (!location || location.resolution !== 'resolved' || repo === null) {
      return { opened: false, path: null }
    }
    const file = resolve(repo, location.path)
    const within = relative(repo, file)
    if (within === '' || within.startsWith('..') || isAbsolute(within)) {
      return { opened: false, path: null }
    }
    if (!(await isFile(file))) return { opened: false, path: location.path }
    this.opener(file, location.line, location.column)
    return { opened: true, path: location.path }
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
