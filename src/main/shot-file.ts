import { link, lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isInside } from '../shared/shot'

export async function writeShot(
  path: string,
  data: Buffer,
  defaultRepo?: string | null
): Promise<void> {
  const directory = dirname(path)
  if (defaultRepo !== undefined) {
    const root = dirname(directory)
    const temp = await realpath(dirname(root))
    if (
      defaultRepo !== null &&
      isInside(defaultRepo, join(temp, basename(root), basename(directory), basename(path)))
    ) {
      throw new Error("the temp directory is inside the project's repo: pass a path")
    }
    for (const part of [root, directory]) {
      await mkdir(part, { recursive: true, mode: 0o700 })
      const stat = await lstat(part)
      if (
        !stat.isDirectory() ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))
      ) {
        throw new Error(`unsafe screenshot directory: ${part}`)
      }
    }
  } else {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (existing && !existing.isFile()) throw new Error(`not a regular file: ${path}`)
  }

  const staging = await mkdtemp(join(directory, '.breakpoint-shot-'))
  try {
    const pending = join(staging, 'shot.png')
    await writeFile(pending, data, { mode: 0o600 })
    if (defaultRepo === undefined) await rename(pending, path)
    else await link(pending, path)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
