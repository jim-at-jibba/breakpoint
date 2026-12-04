import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { writeShot } from './shot-file'

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'breakpoint-shot-test-')))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('refuses a temp directory aliased to a descendant before creating directories', async () => {
  const child = join(root, '..cache')
  await mkdir(child)
  const alias = join(root, 'alias')
  await symlink(child, alias, 'junction')
  await expect(
    writeShot(join(alias, 'breakpoint/shop/shot.png'), Buffer.from('png'), root)
  ).rejects.toThrow('inside')
  expect(await readdir(child)).toEqual([])
})

it('does not overwrite an existing default screenshot', async () => {
  const path = join(root, 'breakpoint/shop/shot.png')
  await writeShot(path, Buffer.from('first'), null)
  await expect(writeShot(path, Buffer.from('second'), null)).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe('first')
})

it('privately replaces an explicit destination', async () => {
  const path = join(root, 'shot.png')
  await writeFile(path, 'old')
  await chmod(path, 0o644)
  await writeShot(path, Buffer.from('new'))
  expect(await readFile(path, 'utf8')).toBe('new')
  if (process.getuid) expect((await stat(path)).mode & 0o777).toBe(0o600)
})
