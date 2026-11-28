import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventLog, type ConsoleEntryBody, type SourceLocation } from '../../shared/event-log'
import { SourceService } from './source-service'

const SCRIPT = 'http://localhost:5173/src/App.tsx'

function resolved(path: string, line = 12, column = 5): SourceLocation {
  return { url: SCRIPT, line, column, resolution: 'resolved', path }
}

function message(location: SourceLocation | null): ConsoleEntryBody {
  return {
    type: 'console.message',
    level: 'error',
    source: 'console',
    text: 'boom',
    args: ['boom'],
    objects: [],
    url: null,
    location,
    stack: []
  }
}

let repo: string
let log: EventLog
let opened: [string, number, number][]
let repoPath: string | null

let sourceService: SourceService

beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), 'breakpoint-sources-')))
  await mkdir(join(repo, 'src'))
  await writeFile(join(repo, 'src', 'App.tsx'), 'export {}\n')
  log = new EventLog()
  opened = []
  repoPath = repo
  sourceService = new SourceService(
    log,
    () => repoPath,
    (file, line, column) => {
      opened.push([file, line, column])
    }
  )
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('opening an entry’s location', () => {
  it('opens the file it resolved to, in the repo, at its line and column', async () => {
    const { cursor } = log.append('mobile', message(resolved('src/App.tsx', 12, 5)))

    expect(await sourceService.open(cursor)).toEqual({ opened: true, path: 'src/App.tsx' })
    expect(opened).toEqual([[join(repo, 'src', 'App.tsx'), 12, 5]])
  })

  it('opens where an uncaught exception happened', async () => {
    const { cursor } = log.append('mobile', {
      type: 'console.exception',
      rejection: false,
      text: 'Uncaught TypeError: nope',
      error: 'TypeError: nope',
      objects: [],
      location: resolved('src/App.tsx', 3, 1),
      stack: []
    })

    expect(await sourceService.open(cursor)).toEqual({ opened: true, path: 'src/App.tsx' })
    expect(opened).toEqual([[join(repo, 'src', 'App.tsx'), 3, 1]])
  })

  it.each([
    ['an entry with no location', () => log.append('mobile', message(null)).cursor],
    [
      'a location that did not resolve to the repo',
      () =>
        log.append(
          'mobile',
          message({ url: SCRIPT, line: 1, column: 1, resolution: 'failed', path: null })
        ).cursor
    ],
    [
      'an entry that is not console output',
      () => log.append(null, { type: 'pane.removed' }).cursor
    ],
    ['a cursor the log does not hold', () => 999]
  ])('answers not opened for %s, and opens nothing', async (_, append) => {
    expect(await sourceService.open(append())).toEqual({ opened: false, path: null })
    expect(opened).toEqual([])
  })

  it('answers not opened in a project with no repo', async () => {
    const { cursor } = log.append('mobile', message(resolved('src/App.tsx')))
    repoPath = null

    expect(await sourceService.open(cursor)).toEqual({ opened: false, path: null })
    expect(opened).toEqual([])
  })

  it('answers not opened, naming the file, once the file is no longer there', async () => {
    const { cursor } = log.append('mobile', message(resolved('src/Gone.tsx')))

    expect(await sourceService.open(cursor)).toEqual({ opened: false, path: 'src/Gone.tsx' })
    expect(opened).toEqual([])
  })

  it('never opens anything outside the repo, whatever the path says', async () => {
    const escaping = log.append('mobile', message(resolved('../outside.txt'))).cursor
    const absolute = log.append('mobile', message(resolved('/etc/hosts'))).cursor

    expect(await sourceService.open(escaping)).toEqual({ opened: false, path: null })
    expect(await sourceService.open(absolute)).toEqual({ opened: false, path: null })
    expect(opened).toEqual([])
  })

  it('checks the canonical target against the active repo', async () => {
    repoPath = join(repo, 'src')
    await writeFile(join(repo, 'outside.txt'), '')
    await symlink(join(repo, 'outside.txt'), join(repoPath, 'linked.txt'))
    const { cursor } = log.append('mobile', message(resolved('linked.txt')))
    expect(await sourceService.open(cursor)).toEqual({ opened: false, path: null })
    expect(opened).toEqual([])
  })

  it('does not reinterpret a retained location under another project', async () => {
    const { cursor } = log.append('mobile', message(resolved('src/App.tsx')))
    const other = join(repo, 'other')
    await mkdir(join(other, 'src'), { recursive: true })
    await writeFile(join(other, 'src', 'App.tsx'), '')
    repoPath = other
    expect(await sourceService.open(cursor)).toEqual({ opened: false, path: null })
    expect(opened).toEqual([])
  })
})
