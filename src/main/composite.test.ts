import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, test } from 'vitest'
import { paneRgb } from '../shared/pane-palette'
import {
  COMPOSITE_GROUND,
  COMPOSITE_MAX_DEFAULT,
  COMPOSITE_METRICS,
  compositeLayout,
  drawComposite,
  flatten,
  hexRgb,
  LABEL_HEIGHT,
  labelText,
  pixelAt,
  type CompositePane,
  type Raster
} from './composite'
import { textWidth } from './pixel-font'

/** The ad hoc project's panes: Mobile @3x, Tablet @2x, Desktop @1x. */
const DEFAULTS: CompositePane[] = [
  { name: 'Mobile', width: 390, height: 844, dpr: 3 },
  { name: 'Tablet', width: 820, height: 1180, dpr: 2 },
  { name: 'Desktop', width: 1440, height: 900, dpr: 1 }
]

const { margin, gap, border, labelPadding, textScale } = COMPOSITE_METRICS

describe('compositeLayout', () => {
  it('fits the default panes within 1,280 px on the long side, at one scale', () => {
    const layout = compositeLayout(DEFAULTS, COMPOSITE_MAX_DEFAULT)

    expect(layout.width).toBeLessThanOrEqual(1280)
    expect(layout.width).toBeGreaterThan(1270)
    expect(layout.height).toBeLessThanOrEqual(1280)
    expect(layout.scale).toBeCloseTo((1280 - (2 * margin + 6 * border + 2 * gap)) / 2650, 6)
    for (const [index, pane] of layout.panes.entries()) {
      expect(pane.image.width).toBe(Math.floor(DEFAULTS[index].width * layout.scale))
      expect(pane.image.height).toBe(Math.floor(DEFAULTS[index].height * layout.scale))
    }
  })

  it('puts the panes side by side, top-aligned, a gap apart', () => {
    const { panes } = compositeLayout(DEFAULTS, COMPOSITE_MAX_DEFAULT)

    expect(panes[0].label.x).toBe(margin)
    for (const pane of panes) {
      expect(pane.label.y).toBe(margin)
      expect(pane.frame.y).toBe(margin + LABEL_HEIGHT)
      expect(pane.image.y).toBe(margin + LABEL_HEIGHT + border)
      expect(pane.image.x).toBe(pane.frame.x + border)
      expect(pane.frame.width).toBe(pane.image.width + 2 * border)
      expect(pane.frame.height).toBe(pane.image.height + 2 * border)
    }
    expect(panes[1].frame.x).toBe(panes[0].frame.x + panes[0].frame.width + gap)
    expect(panes[2].frame.x).toBe(panes[1].frame.x + panes[1].frame.width + gap)
  })

  it('is as tall as its tallest pane, and as wide as its last', () => {
    const layout = compositeLayout(DEFAULTS, COMPOSITE_MAX_DEFAULT)
    const last = layout.panes[2]
    const tallest = Math.max(...layout.panes.map((pane) => pane.frame.height))

    expect(layout.width).toBe(last.frame.x + last.frame.width + margin)
    expect(layout.height).toBe(margin + LABEL_HEIGHT + tallest + margin)
  })

  it('never upscales panes that already fit', () => {
    const small = [{ name: 'Tiny', width: 200, height: 300, dpr: 1 }]

    const layout = compositeLayout(small, COMPOSITE_MAX_DEFAULT)

    expect(layout.scale).toBe(1)
    expect(layout.panes[0].image).toMatchObject({ width: 200, height: 300 })
  })

  it('fits a wide pane beside narrow ones even at the smallest possible width', () => {
    const panes = Array.from({ length: 15 }, (_, index) => ({
      ...DEFAULTS[0],
      width: index === 0 ? 4000 : 100
    }))
    const layout = compositeLayout(panes, 331)
    expect(layout.width).toBe(331)
    expect(layout.scale).toBeGreaterThan(0)
    expect(layout.panes.every((pane) => pane.image.width === 1)).toBe(true)
  })

  it('takes a larger max, and scales a tall pane by its height', () => {
    const tall = [{ name: 'Long', width: 400, height: 4000, dpr: 1 }]

    const layout = compositeLayout(tall, 2000)

    expect(layout.height).toBeLessThanOrEqual(2000)
    expect(layout.scale).toBeCloseTo((2000 - (2 * margin + LABEL_HEIGHT + 2 * border)) / 4000, 6)
  })

  it('labels each pane with its name over its size and DPR, at the label’s inset', () => {
    const { panes } = compositeLayout(DEFAULTS, 4000)

    expect(labelText(DEFAULTS[0])).toEqual(['Mobile', '390×844 @3x'])
    expect(panes[0].lines.map((line) => line.text)).toEqual(['Mobile', '390×844 @3x'])
    expect(panes[0].lines[0]).toMatchObject({
      x: panes[0].label.x + labelPadding,
      y: panes[0].label.y + labelPadding
    })
    expect(panes[0].lines[1].y).toBeGreaterThan(panes[0].lines[0].y)
    expect(panes[0].lines[1].y + 7 * textScale).toBeLessThanOrEqual(
      panes[0].label.y + LABEL_HEIGHT - labelPadding
    )
  })

  it('cuts a label too long for its pane, so it stays inside its own pane', () => {
    const narrow = [{ name: 'A very long pane name indeed', width: 320, height: 2000, dpr: 2 }]

    const [pane] = compositeLayout(narrow, 800).panes

    expect(pane.lines[0].text.endsWith('…')).toBe(true)
    for (const line of pane.lines) {
      expect(line.x + textWidth(line.text, textScale)).toBeLessThanOrEqual(
        pane.label.x + pane.label.width - labelPadding
      )
    }
  })

  it('lays out nothing as an empty margin', () => {
    expect(compositeLayout([], 1280)).toMatchObject({ panes: [], scale: 1 })
  })
})

/** A solid raster in one BGRA colour. */
function solid(width: number, height: number, [r, g, b]: readonly number[]): Raster {
  const data = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < data.length; offset += 4) data.set([b, g, r, 255], offset)
  return { width, height, data }
}

describe('drawComposite', () => {
  const panes: CompositePane[] = [
    { name: 'One', width: 100, height: 60, dpr: 1 },
    { name: 'Two', width: 80, height: 120, dpr: 2 }
  ]
  const layout = compositeLayout(panes, 1280)
  const images = [solid(100, 60, [255, 0, 0]), solid(80, 120, [0, 0, 255])]

  for (const theme of ['dark', 'light'] as const) {
    it(`draws each pane's image in its frame on the ${theme} ground`, () => {
      const raster = drawComposite(layout, images, theme)
      const ground = COMPOSITE_GROUND[theme]

      expect(raster.width).toBe(layout.width)
      expect(raster.data.length).toBe(layout.width * layout.height * 4)
      expect(pixelAt(raster, 0, 0)).toEqual(hexRgb(ground.canvas))
      for (const [index, pane] of layout.panes.entries()) {
        expect(pixelAt(raster, pane.image.x, pane.image.y)).toEqual(
          index === 0 ? [255, 0, 0] : [0, 0, 255]
        )
        expect(pixelAt(raster, pane.frame.x, pane.frame.y)).toEqual(paneRgb(index, theme))
        // The label's corner is chrome; its text is the pane's colour.
        expect(pixelAt(raster, pane.label.x, pane.label.y)).toEqual(hexRgb(ground.chrome))
      }
      // Below the shorter pane is canvas, not anything of the page's.
      const short = layout.panes[0]
      expect(pixelAt(raster, short.frame.x, short.frame.y + short.frame.height + 1)).toEqual(
        hexRgb(ground.canvas)
      )
    })
  }

  it('sets the label text in the pane colour, and every pixel opaque', () => {
    const raster = drawComposite(layout, images, 'dark')
    const label = layout.panes[1].label
    let coloured = 0
    for (let y = label.y; y < label.y + label.height; y += 1) {
      for (let x = label.x; x < label.x + label.width; x += 1) {
        const pixel = pixelAt(raster, x, y)
        if (pixel.every((channel, index) => channel === paneRgb(1, 'dark')[index])) coloured += 1
      }
    }
    expect(coloured).toBeGreaterThan(50)
    for (let offset = 3; offset < raster.data.length; offset += 4) {
      if (raster.data[offset] !== 255) throw new Error(`transparent at ${offset}`)
    }
  })
})

/**
 * The ground is two statements of the design tokens, like the pane palette: read the
 * stylesheets rather than trust that someone updated all three.
 */
describe('the composite ground and the design tokens', () => {
  const stylesheets = {
    'the design prototype': '../../docs/design/breakpoint-prototype/globals.css',
    'the renderer': '../renderer/src/index.css'
  } as const
  const OPENERS = { dark: [':root,\n.dark {', '.dark {', ':root {'], light: ['.light {'] }

  test.each(
    Object.entries(stylesheets).flatMap(([where, path]) =>
      (['dark', 'light'] as const).map((theme) => [where, path, theme] as const)
    )
  )('agree with %s for the %s theme', (_where, path, theme) => {
    const css = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    const opener = OPENERS[theme].find((candidate) => css.includes(candidate))
    expect(opener).toBeDefined()
    const block = css.slice(css.indexOf(opener!))
    for (const [name, value] of Object.entries(COMPOSITE_GROUND[theme])) {
      const declared = new RegExp(`--bp-${name}:\\s*([^;]+);`).exec(block)
      expect(declared, `--bp-${name} in the ${theme} block`).not.toBeNull()
      expect(declared![1].trim().toLowerCase()).toBe(value)
    }
  })
})

describe('flatten', () => {
  /** One BGRA pixel. */
  const raster = (...pixels: number[][]): Raster => ({
    width: pixels.length,
    height: 1,
    data: new Uint8Array(pixels.flat())
  })

  it('fills a transparent pixel with the ground, opaque', () => {
    expect([...flatten(raster([0, 0, 0, 0]), [255, 255, 255]).data]).toEqual([255, 255, 255, 255])
    expect([...flatten(raster([0, 0, 0, 0]), [18, 18, 18]).data]).toEqual([18, 18, 18, 255])
  })

  it('leaves an opaque pixel as it is', () => {
    expect([...flatten(raster([10, 20, 30, 255]), [255, 255, 255]).data]).toEqual([10, 20, 30, 255])
  })

  it('blends a premultiplied half-covered pixel over the ground', () => {
    // Black text's anti-aliased edge: half alpha, premultiplied black is 0.
    const [b, g, r, a] = flatten(raster([0, 0, 0, 128]), [255, 255, 255]).data
    expect(a).toBe(255)
    expect([b, g, r]).toEqual([127, 127, 127])
    // Premultiplied red at half alpha over white: pink, in BGRA order.
    expect([...flatten(raster([0, 0, 128, 128]), [255, 255, 255]).data]).toEqual([
      127, 127, 255, 255
    ])
  })

  it('leaves no pixel transparent', () => {
    const flat = flatten(raster([0, 0, 0, 0], [1, 2, 3, 40], [9, 9, 9, 255]), [255, 255, 255])
    expect([0, 1, 2].map((pixel) => flat.data[pixel * 4 + 3])).toEqual([255, 255, 255])
  })
})
