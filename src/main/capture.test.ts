import type { NativeImage } from 'electron'
import { describe, expect, it } from 'vitest'
import {
  canvasScheme,
  capturePane,
  type CanvasFacts,
  type CaptureSource,
  type Viewport
} from './capture'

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

    const result = await capturePane(source, MOBILE, 2)

    expect(result.ok && result.image.getSize()).toEqual(MOBILE)
    expect(result.ok && result.scale).toBe(2)
    expect(captured[0].resizedTo).toEqual(MOBILE)
  })

  it('refuses a proportional crop even when its size matches the CSS viewport', async () => {
    const { source } = guest(MOBILE)

    expect(await capturePane(source, MOBILE, 2)).toMatchObject({ ok: false, reason: 'partial' })
  })

  it('takes a fractional display scale, allowing a px of rounding', async () => {
    const viewport = { width: 201, height: 1000 }
    const { source } = guest({ width: 322, height: 1600 })

    const result = await capturePane(source, viewport, 1.6)

    expect(result.ok && result.image.getSize()).toEqual(viewport)
  })

  it('returns a surface already at the viewport as it is', async () => {
    const { source, captured } = guest(MOBILE)

    const result = await capturePane(source, MOBILE, 1)

    expect(result).toMatchObject({ ok: true, scale: 1 })
    expect(captured[0].resizedTo).toBeUndefined()
  })

  it('refuses a surface cropped by the window rather than stretching it', async () => {
    // Measured on #2: a 1440×900 pane mostly outside a 2× window gave 2408×1800.
    const { source, captured } = guest({ width: 2408, height: 1800 })

    const result = await capturePane(source, { width: 1440, height: 900 }, 2)

    expect(result).toEqual({ ok: false, reason: 'partial', surface: { width: 2408, height: 1800 } })
    expect(captured[0].resizedTo).toBeUndefined()
  })

  it('refuses a surface cropped in height', async () => {
    const { source } = guest({ width: 1640, height: 1800 })

    expect(await capturePane(source, { width: 820, height: 1180 }, 2)).toMatchObject({
      ok: false,
      reason: 'partial'
    })
  })

  it('refuses an empty surface', async () => {
    const { source } = guest({ width: 0, height: 0 })

    expect(await capturePane(source, MOBILE, 2)).toMatchObject({ ok: false, reason: 'partial' })
  })
})

describe('canvasScheme', () => {
  const facts = (declared: string, meta = '', prefersDark = false): CanvasFacts => ({
    declared,
    meta,
    prefersDark
  })

  it('is light for a page that declares no color-scheme, whatever it prefers', () => {
    expect(canvasScheme(facts('normal'))).toBe('light')
    expect(canvasScheme(facts('normal', '', true))).toBe('light')
  })

  it('is dark for a page declaring dark alone', () => {
    expect(canvasScheme(facts('dark'))).toBe('dark')
    expect(canvasScheme(facts('only dark'))).toBe('dark')
  })

  it('follows the preference when the page supports both', () => {
    expect(canvasScheme(facts('light dark'))).toBe('light')
    expect(canvasScheme(facts('light dark', '', true))).toBe('dark')
  })

  it('takes the first listed when the preference is not among them', () => {
    expect(canvasScheme(facts('light', '', true))).toBe('light')
  })

  it('reads the meta tag only when the property is normal', () => {
    expect(canvasScheme(facts('normal', 'dark'))).toBe('dark')
    expect(canvasScheme(facts('normal', 'light dark', true))).toBe('dark')
    expect(canvasScheme(facts('light', 'dark'))).toBe('light')
    expect(canvasScheme(facts('custom', 'dark'))).toBe('light')
  })
})
