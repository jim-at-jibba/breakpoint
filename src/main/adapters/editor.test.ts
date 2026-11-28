import { shell } from 'electron'
import launchEditor from 'launch-editor'
import { afterEach, expect, it, vi } from 'vitest'
import { openInEditor } from './editor'

vi.mock('electron', () => ({ shell: { openPath: vi.fn() } }))
vi.mock('launch-editor', () => ({ default: vi.fn() }))

afterEach(() => vi.restoreAllMocks())

it('falls back once and reports a rejected system open', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(shell.openPath).mockRejectedValue(new Error('handler unavailable'))
  openInEditor('/repo/page.ts', 3, 4)
  const launch: (file: string, failed: (file: string, message: string | null) => void) => void =
    launchEditor
  const [, failed] = vi.mocked(launch).mock.calls[0]
  if (typeof failed !== 'function') throw new Error('missing editor failure callback')
  failed('/repo/page.ts', 'editor unavailable')
  failed('/repo/page.ts', 'editor exited')
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith('/repo/page.ts')
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringContaining('handler unavailable'))
  )
})
