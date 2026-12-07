import type { NativeImage } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { Pane, Project } from '../../shared/project'
import type { CanvasFacts } from '../capture'
import { COMPOSITE_MAX_DEFAULT, compositeLayout, pixelAt, type Raster } from '../composite'
import { RouteError } from '../route-error'
import type { ShotNotice } from '../../shared/shot'
import { ShotService, type ShotDependencies, type ShotGuest } from './shot-service'

interface Size {
  width: number
  height: number
}

/**
 * An image that records its size, every pixel `pixel` (BGRA, premultiplied). Opaque grey
 * unless a test says otherwise.
 */
function image(size: Size, pixel: readonly number[] = [0x80, 0x80, 0x80, 0xff]): NativeImage {
  return {
    getSize: () => size,
    resize: (to: Size) => image({ width: to.width, height: to.height }, pixel),
    toBitmap: () => {
      const data = Buffer.alloc(size.width * size.height * 4)
      for (let offset = 0; offset < data.length; offset += 4) data.set(pixel, offset)
      return data
    }
  } as unknown as NativeImage
}

const NO_SCHEME: CanvasFacts = { declared: 'normal', meta: '', prefersDark: false }

/** A guest whose surface is its viewport at `displayScale`, or `surface` when given. */
function guest(
  viewport: Size,
  displayScale = 2,
  surface?: Size,
  pixel?: readonly number[],
  facts: CanvasFacts = NO_SCHEME
): ShotGuest {
  return {
    capturePage: async () =>
      image(
        surface ?? { width: viewport.width * displayScale, height: viewport.height * displayScale },
        pixel
      ),
    displayScale: async () => displayScale,
    canvasFacts: async () => facts
  }
}

/** The BGRA bytes of a raster's first pixel. */
function firstPixel(raster: Raster): number[] {
  return [...raster.data.subarray(0, 4)]
}

function pane(id: string, name: string, width: number, height: number, dpr: number): Pane {
  return {
    id,
    name,
    width,
    height,
    dpr,
    mobile: false,
    touch: false,
    userAgent: null,
    colorScheme: 'system',
    session: 's',
    preset: null
  } as unknown as Pane
}

const PANES = [
  pane('mobile', 'Mobile', 390, 844, 3),
  pane('tablet', 'Tablet', 820, 1180, 2),
  pane('desktop', 'Desktop', 1440, 900, 1)
]

function project(overrides: Partial<Project> = {}): Project {
  return { name: 'shop', repoPath: '/work/shop', panes: PANES, ...overrides } as Project
}

function service(overrides: Partial<ShotDependencies> = {}): {
  shots: ShotService
  written: Map<string, Buffer>
  encoded: Raster[]
  copied: Buffer[]
  notices: ShotNotice[]
  revealed: string[]
} {
  const written = new Map<string, Buffer>()
  const encoded: Raster[] = []
  const copied: Buffer[] = []
  const notices: ShotNotice[] = []
  const revealed: string[] = []
  const guests = new Map(PANES.map((p) => [p.id, guest(p)]))
  const shots = new ShotService({
    project: () => project(),
    guestOf: (id) => guests.get(id),
    theme: () => 'dark',
    tmpdir: () => '/tmp',
    now: () => new Date('2026-12-04T10:15:30.123Z'),
    encode: (raster) => {
      encoded.push(raster)
      return Buffer.from(`png ${raster.width}x${raster.height}`)
    },
    write: async (path, data) => {
      written.set(path, data)
    },
    copy: async (png) => {
      copied.push(png)
    },
    announce: (outcome) => {
      notices.push({ ...outcome, id: notices.length + 1 })
    },
    notice: () => notices.at(-1) ?? null,
    reveal: async (path) => {
      revealed.push(path)
      return written.has(path)
    },
    ...overrides
  })
  return { shots, written, encoded, copied, notices, revealed }
}

async function refusal(promise: Promise<unknown>): Promise<RouteError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown
  )
  expect(error).toBeInstanceOf(RouteError)
  return error as RouteError
}

describe('ShotService', () => {
  it('captures one pane at its CSS size, whatever its DPR, to the temp directory', async () => {
    const { shots, written } = service()

    const { result, png } = await shots.take({ pane: 'mobile' })

    expect(result).toEqual({
      path: '/tmp/breakpoint/shop/2026-12-04T10-15-30-123Z-mobile.png',
      target: 'mobile',
      width: 390,
      height: 844,
      scale: 1,
      panes: [{ pane: 'mobile', name: 'Mobile', width: 390, height: 844, dpr: 3 }]
    })
    expect(png.toString()).toBe('png 390x844')
    expect(written.get(result.path)).toBe(png)
  })

  it('scales a single pane down to max, and only when asked', async () => {
    const { shots } = service()

    const { result, png } = await shots.take({ pane: 'desktop', max: 720 })

    expect(result).toMatchObject({ width: 720, height: 450, scale: 0.5 })
    expect(png.toString()).toBe('png 720x450')
  })

  describe('flattening onto the page canvas (#130)', () => {
    const TRANSPARENT = [0, 0, 0, 0]
    function transparentGuests(facts?: CanvasFacts): Partial<ShotDependencies> {
      const guests = new Map(PANES.map((p) => [p.id, guest(p, 2, undefined, TRANSPARENT, facts)]))
      return { guestOf: (id) => guests.get(id) }
    }

    it('writes a page with no background as opaque white, not transparent', async () => {
      const { shots, encoded } = service(transparentGuests())

      const { png } = await shots.take({ pane: 'mobile' })

      expect(png.toString()).toBe('png 390x844')
      expect(encoded).toHaveLength(1)
      expect(firstPixel(encoded[0])).toEqual([255, 255, 255, 255])
      expect(encoded[0].data.every((byte) => byte === 255)).toBe(true)
    })

    it("writes it on Chromium's dark canvas when the page's color-scheme is dark", async () => {
      const facts = { declared: 'dark', meta: '', prefersDark: false }
      const { shots, encoded } = service(transparentGuests(facts))

      await shots.take({ pane: 'mobile', max: 200 })

      expect(firstPixel(encoded[0])).toEqual([18, 18, 18, 255])
    })

    it('falls back to white when the page cannot say', async () => {
      const failing = guest(PANES[0], 2, undefined, TRANSPARENT)
      failing.canvasFacts = async () => {
        throw new Error('navigating')
      }
      const { shots, encoded } = service({ guestOf: () => failing })

      await shots.take({ pane: 'mobile' })

      expect(firstPixel(encoded[0])).toEqual([255, 255, 255, 255])
    })

    it('leaves a page with its own background unchanged', async () => {
      const { shots, encoded } = service()

      await shots.take({ pane: 'mobile' })

      expect(firstPixel(encoded[0])).toEqual([0x80, 0x80, 0x80, 0xff])
    })

    it('draws a page with no background white in the composite, not black', async () => {
      const { shots, encoded } = service(transparentGuests())

      await shots.take()

      const layout = compositeLayout(PANES, COMPOSITE_MAX_DEFAULT)
      for (const { image: box } of layout.panes) {
        expect(pixelAt(encoded[0], box.x + 1, box.y + 1)).toEqual([255, 255, 255])
      }
    })
  })

  it('composites every pane within 1,280 px by default', async () => {
    const { shots, encoded } = service()

    const { result } = await shots.take()

    expect(result.target).toBe('all')
    expect(result.path).toBe('/tmp/breakpoint/shop/2026-12-04T10-15-30-123Z-all.png')
    expect(result.panes.map((p) => p.pane)).toEqual(['mobile', 'tablet', 'desktop'])
    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(COMPOSITE_MAX_DEFAULT)
    expect(result.scale).toBeLessThan(1)
    expect(encoded[0]).toMatchObject({ width: result.width, height: result.height })
  })

  it('composites at a max it is given', async () => {
    const { shots } = service()

    const { result } = await shots.take({ max: 2000 })

    expect(result.width).toBeLessThanOrEqual(2000)
    expect(result.width).toBeGreaterThan(1280)
  })

  it('writes where it is told', async () => {
    const { shots, written } = service()

    const { result } = await shots.take({ path: '/work/shop/out.png' })

    expect(result.path).toBe('/work/shop/out.png')
    expect([...written.keys()]).toEqual(['/work/shop/out.png'])
  })

  it('refuses an impossible composite max before capturing or writing', async () => {
    const panes = Array.from({ length: 15 }, (_, index) => ({ ...PANES[0], id: String(index) }))
    const guestOf = vi.fn()
    const { shots, written } = service({ project: () => project({ panes }), guestOf })
    expect(await refusal(shots.take({ max: 320 }))).toMatchObject({
      code: 'SHOT_FAILED',
      message: expect.stringContaining('15 panes within 320 px')
    })
    expect(guestOf).not.toHaveBeenCalled()
    expect(written.size).toBe(0)
  })

  it('never writes inside the repo unasked, even when the temp directory is there', async () => {
    const write = vi.fn()
    const { shots } = service({ tmpdir: () => '/work/shop/.tmp', write })

    const error = await refusal(shots.take())

    expect(error.code).toBe('SHOT_FAILED')
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses a pane not drawn whole, rather than stretch it or leave it out', async () => {
    const write = vi.fn()
    const guests = new Map(PANES.map((p) => [p.id, guest(p)]))
    guests.set('desktop', guest(PANES[2], 2, { width: 2408, height: 1800 }))
    const { shots } = service({ guestOf: (id) => guests.get(id), write })

    const error = await refusal(shots.take())

    expect(error.code).toBe('SHOT_FAILED')
    expect(error.message).toContain('Desktop')
    expect(error.message).toContain('Fit')
    expect(error.details).toEqual({
      panes: [{ pane: 'desktop', name: 'Desktop', reason: expect.stringContaining('2408×1800') }]
    })
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses a pane with no page', async () => {
    const { shots } = service({ guestOf: () => undefined })

    const error = await refusal(shots.take({ pane: 'mobile' }))

    expect(error.code).toBe('SHOT_FAILED')
    expect(error.message).toContain('no page')
  })

  it('reports a capture rejection alongside other pane failures', async () => {
    const { shots, written } = service({
      guestOf: (id) =>
        id === 'mobile'
          ? {
              displayScale: async () => 2,
              canvasFacts: async () => NO_SCHEME,
              capturePage: async () => {
                throw new Error('guest destroyed')
              }
            }
          : undefined
    })
    expect(await refusal(shots.take())).toMatchObject({
      code: 'SHOT_FAILED',
      details: {
        panes: [
          { pane: 'mobile', reason: 'guest destroyed' },
          { pane: 'tablet', reason: 'it has no page to capture' },
          { pane: 'desktop', reason: 'it has no page to capture' }
        ]
      }
    })
    expect(written.size).toBe(0)
  })

  it('names an unknown pane, and nothing open', async () => {
    expect((await refusal(service().shots.take({ pane: 'watch' }))).code).toBe('PANE_NOT_FOUND')
    const closed = service({ project: () => null }).shots
    expect((await refusal(closed.take())).code).toBe('PROJECT_NOT_OPEN')
  })

  it('says so when the file cannot be written', async () => {
    const { shots } = service({
      write: async () => {
        throw new Error('EACCES: permission denied')
      }
    })

    const error = await refusal(shots.take({ pane: 'mobile', path: '/root/a.png' }))

    expect(error).toMatchObject({ code: 'SHOT_FAILED', details: { path: '/root/a.png' } })
    expect(error.message).toContain('EACCES')
  })

  describe('to the clipboard (#116)', () => {
    it('copies the very PNG it wrote, and announces where it went', async () => {
      const { shots, written, copied, notices } = service()

      const { result, png } = await shots.take({ pane: 'mobile', clipboard: true })

      expect(written.get(result.path)).toBe(png)
      expect(copied).toEqual([png])
      expect(notices).toEqual([{ id: 1, outcome: 'copied', path: result.path, target: 'mobile' }])
    })

    it('copies the composite under the same temp path shot would use', async () => {
      const { shots, copied, notices } = service()

      const { result } = await shots.take({ clipboard: true })

      expect(result.path).toBe('/tmp/breakpoint/shop/2026-12-04T10-15-30-123Z-all.png')
      expect(copied).toHaveLength(1)
      expect(notices.at(-1)).toMatchObject({ outcome: 'copied', target: 'all' })
    })

    it('neither copies nor announces without clipboard', async () => {
      const { shots, copied, notices } = service()

      await shots.take({ pane: 'mobile' })

      expect(copied).toEqual([])
      expect(notices).toEqual([])
    })

    it('announces a failure as well as throwing it, and copies nothing', async () => {
      const { shots, copied, notices } = service({ guestOf: () => undefined })

      const error = await refusal(shots.take({ pane: 'mobile', clipboard: true }))

      expect(error.code).toBe('SHOT_FAILED')
      expect(copied).toEqual([])
      expect(notices).toEqual([
        { id: 1, outcome: 'failed', target: 'mobile', message: error.message }
      ])
    })

    it('announces a clipboard that would not take the image', async () => {
      const { shots, notices } = service({
        copy: async () => {
          throw new Error('clipboard unavailable')
        }
      })

      const error = await refusal(shots.take({ clipboard: true }))
      expect(error.code).toBe('SHOT_FAILED')
      expect(error.details).toEqual({ path: expect.stringMatching(/-all\.png$/) })
      expect(error.message).toContain('clipboard unavailable')
      expect(notices.at(-1)).toMatchObject({ outcome: 'failed', message: error.message })
    })
  })

  describe('reveal', () => {
    it('shows the last copied file, and only that one', async () => {
      const { shots, revealed } = service()
      await shots.take({ pane: 'mobile', clipboard: true })
      const { result } = await shots.take({ pane: 'desktop', clipboard: true })

      expect(await shots.reveal()).toEqual({ revealed: true, path: result.path })
      expect(revealed).toEqual([result.path])
    })

    it('reveals nothing before anything is copied', async () => {
      const { shots, revealed } = service()
      await shots.take({ pane: 'mobile' })

      expect(await shots.reveal()).toEqual({ revealed: false, path: null })
      expect(revealed).toEqual([])
    })

    it('reveals nothing once a later screenshot failed', async () => {
      let page = true
      const guests = new Map(PANES.map((p) => [p.id, guest(p)]))
      const { shots, revealed } = service({ guestOf: (id) => (page ? guests.get(id) : undefined) })
      await shots.take({ pane: 'mobile', clipboard: true })
      page = false
      await shots.take({ pane: 'mobile', clipboard: true }).catch(() => undefined)

      expect(await shots.reveal()).toEqual({ revealed: false, path: null })
      expect(revealed).toEqual([])
    })

    it('says so when the file has gone', async () => {
      const { shots, written } = service()
      const { result } = await shots.take({ pane: 'mobile', clipboard: true })
      written.delete(result.path)

      expect(await shots.reveal()).toEqual({ revealed: false, path: result.path })
    })
  })
})
