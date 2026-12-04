import type { NativeImage } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { Pane, Project } from '../../shared/project'
import { COMPOSITE_MAX_DEFAULT, type Raster } from '../composite'
import { RouteError } from '../route-error'
import { ShotService, type ShotDependencies, type ShotGuest } from './shot-service'

interface Size {
  width: number
  height: number
}

/** An image that records its size and becomes a PNG naming it. */
function image(size: Size): NativeImage {
  return {
    getSize: () => size,
    resize: (to: Size) => image({ width: to.width, height: to.height }),
    toBitmap: () => Buffer.alloc(size.width * size.height * 4, 0x80),
    toPNG: () => Buffer.from(`png ${size.width}x${size.height}`)
  } as unknown as NativeImage
}

/** A guest whose surface is its viewport at `displayScale`, or `surface` when given. */
function guest(viewport: Size, displayScale = 2, surface?: Size): ShotGuest {
  return {
    capturePage: async () =>
      image(
        surface ?? { width: viewport.width * displayScale, height: viewport.height * displayScale }
      ),
    displayScale: async () => displayScale
  }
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
} {
  const written = new Map<string, Buffer>()
  const encoded: Raster[] = []
  const guests = new Map(PANES.map((p) => [p.id, guest(p)]))
  const shots = new ShotService({
    project: () => project(),
    guestOf: (id) => guests.get(id),
    theme: () => 'dark',
    tmpdir: () => '/tmp',
    now: () => new Date('2026-12-04T10:15:30.123Z'),
    encode: (raster) => {
      encoded.push(raster)
      return Buffer.from(`composite ${raster.width}x${raster.height}`)
    },
    write: async (path, data) => {
      written.set(path, data)
    },
    ...overrides
  })
  return { shots, written, encoded }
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
})
