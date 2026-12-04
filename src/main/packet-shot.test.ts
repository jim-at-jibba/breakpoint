import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NativeImage } from 'electron'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyPacket, type PacketSource } from '../shared/packet'
import { success } from '../shared/protocol'
import type { Pane, Project } from '../shared/project'
import { ShotService, type ShotGuest } from './services/shot-service'
import { writeShot } from './shot-file'

/**
 * A packet's screenshot path is the file `shot.take` wrote, so it exists on disk when the
 * packet is pasted (#117). The real service and the real writer, behind a guest that hands
 * back a fixed image.
 */

function image(width: number, height: number): NativeImage {
  return {
    getSize: () => ({ width, height }),
    resize: (to: { width: number; height: number }) => image(to.width, to.height),
    toBitmap: () => Buffer.alloc(width * height * 4, 0x80)
  } as unknown as NativeImage
}

function guest(pane: Pane): ShotGuest {
  return {
    capturePage: async () => image(pane.width, pane.height),
    displayScale: async () => 1,
    canvasFacts: async () => ({ declared: 'normal', meta: '', prefersDark: false })
  }
}

const PANES = [
  { id: 'mobile', name: 'Mobile', width: 390, height: 844, dpr: 3, colorScheme: 'dark' },
  { id: 'desktop', name: 'Desktop', width: 1440, height: 900, dpr: 1, colorScheme: 'light' }
] as Pane[]

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'breakpoint-packet-test-')))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function shots(): ShotService {
  return new ShotService({
    project: () => ({ name: 'shop', repoPath: '/work/shop', panes: PANES }) as Project,
    guestOf: (id) => {
      const pane = PANES.find((each) => each.id === id)
      return pane && guest(pane)
    },
    theme: () => 'dark',
    tmpdir: () => root,
    now: () => new Date(),
    encode: (raster) => Buffer.from(`png ${raster.width}x${raster.height}`),
    write: writeShot,
    // The in-app clipboard path (#116) is not what a packet takes its screenshot through.
    copy: async () => {},
    announce: () => {},
    notice: () => null,
    reveal: async () => false
  })
}

async function copied(source: PacketSource): Promise<string> {
  const service = shots()
  let markdown = ''
  const outcome = await copyPacket(
    { source, project: 'shop', url: 'http://localhost:3000/', panes: PANES },
    {
      shoot: async (request) => success('w', (await service.take(request)).result),
      copy: async (text) => {
        markdown = text
      }
    }
  )
  expect(outcome.ok).toBe(true)
  return markdown
}

function screenshotPath(markdown: string): string {
  const match = /^(?:Composite screenshot of every pane|Screenshot of [^:]+): `([^`]+)`$/m.exec(
    markdown
  )
  expect(match).not.toBeNull()
  return match![1]
}

describe('the screenshot path in a packet', () => {
  it("is a file on disk for a pane's packet", async () => {
    const path = screenshotPath(await copied({ kind: 'pane', pane: 'mobile', status: undefined }))

    expect(path.startsWith(join(root, 'breakpoint', 'shop'))).toBe(true)
    expect(existsSync(path)).toBe(true)
    expect((await readFile(path)).toString()).toBe('png 390x844')
  })

  it('is the composite on disk for a finding in several panes', async () => {
    const box = { x: 0, y: 0, width: 400, height: 10 }
    const markdown = await copied({
      kind: 'finding',
      checked: [],
      group: {
        kind: 'element-overflow',
        locator: '.hero',
        panes: [
          { pane: 'mobile', name: 'Mobile', id: 'a', overflow: 10, box },
          { pane: 'desktop', name: 'Desktop', id: 'b', overflow: 3, box }
        ]
      }
    })
    const path = screenshotPath(markdown)

    expect(path.endsWith('-all.png')).toBe(true)
    expect(existsSync(path)).toBe(true)
  })
})
