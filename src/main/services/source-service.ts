import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { Entry, EventLog } from '../../shared/event-log'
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
  private readonly repos = new WeakMap<Entry, string>()

  constructor(
    private readonly log: EventLog,
    private readonly repoPath: () => string | null,
    private readonly opener: SourceOpener
  ) {
    log.subscribe(({ entry }) => {
      if (entry.type !== 'console.message' && entry.type !== 'console.exception') return
      if (entry.location?.resolution !== 'resolved') return
      const repo = repoPath()
      if (repo !== null) this.repos.set(entry, repo)
    })
  }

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
    if (
      !entry ||
      location?.resolution !== 'resolved' ||
      repo === null ||
      this.repos.get(entry) !== repo
    ) {
      return { opened: false, path: null }
    }
    const file = resolve(repo, location.path)
    if (!inRepo(repo, file)) return { opened: false, path: null }
    try {
      const [root, target] = await Promise.all([realpath(repo), realpath(file)])
      if (!inRepo(root, target)) return { opened: false, path: null }
      if (!(await stat(target)).isFile()) return { opened: false, path: location.path }
      if (this.repoPath() !== repo) return { opened: false, path: null }
      this.opener(target, location.line, location.column)
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      ) {
        return { opened: false, path: location.path }
      }
      throw error
    }
    return { opened: true, path: location.path }
  }
}

function inRepo(repo: string, file: string): boolean {
  const path = relative(repo, file)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}
