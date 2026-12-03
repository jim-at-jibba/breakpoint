import type { NativeImage } from 'electron'
import { describe, expect, it } from 'vitest'
import { capturePane, type CaptureSource, type Viewport } from './capture'

interface FakeImage {
  size: Viewport
  resizedTo?: Viewport
}

/** A guest whose surface is `surface` px, and an image that records what it was resized to. */
function guest(surface: Viewport): { source: CaptureSource; captured: FakeImage[] } {
  const captured: FakeImage[] = []
  const image = (size: Viewport, from?: FakeImage): NativeImage => {
    const fake: FakeImage = { size }
    if (from) from.resizedTo = size
    else captured.push(fake)
    return {
      getSize: () => size,
      resize: ({ width, height }: Viewport) => image({ width, height }, fake)
    } as unknown as NativeImage
  }
  return { source: { capturePage: async () => image(surface) }, captured }
}

const MOBILE = { width: 390, height: 844 }

describe('capturePane', () => {
  it('scales a surface at the display scale down to the CSS viewport', async () => {
    const { source, captured } = guest({ width: 780, height: 1688 })

    const result = await capturePane(source, MOBILE)

    expect(result.ok && result.image.getSize()).toEqual(MOBILE)
    expect(result.ok && result.scale).toBe(2)
    expect(captured[0].resizedTo).toEqual(MOBILE)
  })

  it('reads the scale off the surface, so a pane at @3x on a 2× display is still 2', async () => {
    // The surface is the same whatever DPR the pane emulates: that is the point (#2).
    const { source } = guest({ width: 780, height: 1688 })

    expect(await capturePane(source, MOBILE)).toMatchObject({ ok: true, scale: 2 })
  })

  it('takes a fractional display scale, allowing a px of rounding', async () => {
    // 1.6×: 390 × 1.6 = 624, 844 × 1.6 = 1350.4, rounded by the compositor.
    const { source } = guest({ width: 624, height: 1350 })

    const result = await capturePane(source, MOBILE)

    expect(result.ok && result.image.getSize()).toEqual(MOBILE)
  })

  it('returns a surface already at the viewport as it is', async () => {
    const { source, captured } = guest(MOBILE)

    const result = await capturePane(source, MOBILE)

    expect(result).toMatchObject({ ok: true, scale: 1 })
    expect(captured[0].resizedTo).toBeUndefined()
  })

  it('refuses a surface cropped by the window rather than stretching it', async () => {
    // Measured on #2: a 1440×900 pane mostly outside a 2× window gave 2408×1800.
    const { source, captured } = guest({ width: 2408, height: 1800 })

    const result = await capturePane(source, { width: 1440, height: 900 })

    expect(result).toEqual({ ok: false, reason: 'partial', surface: { width: 2408, height: 1800 } })
    expect(captured[0].resizedTo).toBeUndefined()
  })

  it('refuses a surface cropped in height', async () => {
    const { source } = guest({ width: 1640, height: 1800 })

    expect(await capturePane(source, { width: 820, height: 1180 })).toMatchObject({
      ok: false,
      reason: 'partial'
    })
  })

  it('refuses an empty surface', async () => {
    const { source } = guest({ width: 0, height: 0 })

    expect(await capturePane(source, MOBILE)).toMatchObject({ ok: false, reason: 'partial' })
  })
})
