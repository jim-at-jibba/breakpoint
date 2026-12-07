import { formatDpr } from '../shared/pane-header'
import { paneRgb, type Rgb } from '../shared/pane-palette'
import type { AppTheme } from '../shared/theme'
import { fitText, glyphRows, GLYPH_ADVANCE, GLYPH_HEIGHT, GLYPH_WIDTH } from './pixel-font'

/**
 * The **Composite** ([CONTEXT.md]): every pane side by side, top-aligned, each labelled
 * with its name, size and DPR in its `--bp-pane-N` colour, scaled down so the long side is
 * at most `max` px (#110 decisions 3 and 6).
 *
 * Two halves. `compositeLayout` is the arithmetic, pure and unit-tested: where every pane
 * and every label lands, and the size of the whole. `drawComposite` is the raster, pure
 * too: it fills a BGRA bitmap from that layout and the panes' own bitmaps. Nothing here
 * touches Electron, so the shot service owns the capture, the scaling and the encoding.
 *
 * The labels sit in a strip above each pane rather than over it: chrome is only drawn on
 * ground we own (AGENTS.md), and the composite's margins are ours, the page's pixels are
 * not. Like a pane header, a label holds its size in the image whatever the scale, and is
 * clipped to its own pane's width, so a label never claims room it does not have.
 */

/** The longest side of a composite when `--max` does not say otherwise (PRD §10). */
export const COMPOSITE_MAX_DEFAULT = 1280

/**
 * The composite's metrics, in image px. Not CSS tokens, because nothing here is CSS: the
 * composite is a bitmap and these are the only numbers it is drawn from.
 */
export const COMPOSITE_METRICS = {
  /** Round the whole composite. */
  margin: 16,
  /** Between one pane's frame and the next. */
  gap: 16,
  /** The pane-colour frame round each pane's image. */
  border: 2,
  /** Glyph scale: a 5×7 glyph draws 10×14. */
  textScale: 2,
  /** Inside the label strip, round its lines. */
  labelPadding: 6,
  /** Between a label's two lines. */
  lineGap: 4
} as const

const LINE_HEIGHT = GLYPH_HEIGHT * COMPOSITE_METRICS.textScale

/** Two lines, name over size and DPR: a narrow pane cannot hold them on one. */
export const LABEL_HEIGHT =
  COMPOSITE_METRICS.labelPadding * 2 + LINE_HEIGHT * 2 + COMPOSITE_METRICS.lineGap

/**
 * The ground the composite is drawn on, per app theme: `--bp-canvas` round the panes and
 * `--bp-chrome` under each label, as the window draws them. Mirrored from the design
 * tokens, and held to them by `composite.test.ts`.
 */
export const COMPOSITE_GROUND: Readonly<Record<AppTheme, { canvas: string; chrome: string }>> = {
  dark: { canvas: '#0e0f1a', chrome: '#191b28' },
  light: { canvas: '#c9ccd9', chrome: '#eceef5' }
}

/** What the layout needs to know about a pane. */
export interface CompositePane {
  name: string
  width: number
  height: number
  dpr: number
}

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface LabelLine {
  /** Already cut to fit, so drawing it never overruns the label. */
  text: string
  x: number
  y: number
}

export interface PlacedPane {
  /** The pane's image, scaled. */
  image: Box
  /** The pane-colour frame round it, `border` px wider on every side. */
  frame: Box
  /** The strip above the frame, exactly as wide. */
  label: Box
  lines: [LabelLine, LabelLine]
}

export interface CompositeLayout {
  width: number
  height: number
  /** Image px per CSS px, the same for every pane, so their widths compare honestly. */
  scale: number
  panes: PlacedPane[]
}

/** The two lines a pane's label reads, uncut. */
export function labelText(pane: CompositePane): [string, string] {
  return [pane.name, `${pane.width}×${pane.height} ${formatDpr(pane.dpr)}`]
}

/**
 * Lays the panes out side by side, top-aligned, at one scale chosen so that neither side
 * of the whole is longer than `max`, and never above 1: a composite is never upscaled.
 *
 * The margins, gaps, borders and labels hold their size; only the panes scale. So the
 * scale is what is left of `max` once those are taken out, shared across the panes'
 * combined CSS width and their tallest height. Each pane's scaled size is floored and is
 * at least 1 px. If that minimum pushes the row over budget, reduce its scale. Too many
 * panes for `max` to hold even at 1 px each is the one case it can exceed it.
 */
export function compositeLayout(panes: readonly CompositePane[], max: number): CompositeLayout {
  const { margin, gap, border, textScale, labelPadding, lineGap } = COMPOSITE_METRICS
  const count = panes.length
  const fixedWidth = margin * 2 + border * 2 * count + gap * Math.max(0, count - 1)
  const fixedHeight = margin * 2 + LABEL_HEIGHT + border * 2
  const cssWidth = panes.reduce((total, pane) => total + pane.width, 0)
  const cssHeight = panes.reduce((tallest, pane) => Math.max(tallest, pane.height), 0)

  let scale =
    count === 0
      ? 1
      : Math.max(0, Math.min(1, (max - fixedWidth) / cssWidth, (max - fixedHeight) / cssHeight))

  const available = max - fixedWidth
  const rowWidth = (factor: number): number =>
    panes.reduce((sum, pane) => sum + Math.max(1, Math.floor(pane.width * factor)), 0)
  if (available >= count && rowWidth(scale) > available) {
    let low = 0
    let high = scale
    for (let i = 0; i < 32; i++) {
      const mid = (low + high) / 2
      if (rowWidth(mid) <= available) low = mid
      else high = mid
    }
    scale = low
  }

  let x = margin
  const placed = panes.map((pane): PlacedPane => {
    const width = Math.max(1, Math.floor(pane.width * scale))
    const height = Math.max(1, Math.floor(pane.height * scale))
    const frame = {
      x,
      y: margin + LABEL_HEIGHT,
      width: width + border * 2,
      height: height + border * 2
    }
    const label = { x, y: margin, width: frame.width, height: LABEL_HEIGHT }
    const textWidth = label.width - labelPadding * 2
    const [name, size] = labelText(pane)
    const lineX = label.x + labelPadding
    const firstY = label.y + labelPadding
    x += frame.width + gap
    return {
      image: { x: frame.x + border, y: frame.y + border, width, height },
      frame,
      label,
      lines: [
        { text: fitText(name, textWidth, textScale), x: lineX, y: firstY },
        { text: fitText(size, textWidth, textScale), x: lineX, y: firstY + LINE_HEIGHT + lineGap }
      ]
    }
  })

  const width = count === 0 ? margin * 2 : x - gap + margin
  const tallest = placed.reduce((most, pane) => Math.max(most, pane.frame.height), border * 2)
  return { width, height: margin * 2 + LABEL_HEIGHT + tallest, scale, panes: placed }
}

/** A bitmap: four bytes a pixel, blue, green, red, alpha, rows top first and unpadded. */
export interface Raster {
  width: number
  height: number
  data: Uint8Array
}

/**
 * Draws the composite. `images[i]` is pane `i`'s bitmap, already scaled to its layout
 * box, in the same byte order as the result: the shot service gets both from Electron,
 * which uses one order for reading a bitmap and for making an image from one.
 */
export function drawComposite(
  layout: CompositeLayout,
  images: readonly Raster[],
  theme: AppTheme
): Raster {
  const raster: Raster = {
    width: layout.width,
    height: layout.height,
    data: new Uint8Array(layout.width * layout.height * 4)
  }
  const ground = COMPOSITE_GROUND[theme]
  fill(raster, { x: 0, y: 0, width: raster.width, height: raster.height }, hexRgb(ground.canvas))
  layout.panes.forEach((pane, index) => {
    const colour = paneRgb(index, theme)
    fill(raster, pane.label, hexRgb(ground.chrome))
    fill(raster, pane.frame, colour)
    const image = images[index]
    if (image) blit(raster, image, pane.image)
    for (const line of pane.lines) drawText(raster, line, colour, pane.label)
  })
  return raster
}

/**
 * A capture made opaque on `ground`, in place: what the pane shows behind the page where
 * the page paints nothing (#130). `capturePage()` leaves those pixels transparent, and
 * copied as they are into an opaque raster or a PNG they come out black or see-through.
 *
 * Chromium's bitmaps are premultiplied, so each channel already carries its alpha and
 * the ground fills only what is left: `c + ground × (1 − a)`.
 */
export function flatten(raster: Raster, ground: Rgb): Raster {
  const { data } = raster
  const [r, g, b] = ground
  for (let offset = 0; offset < data.length; offset += 4) {
    const rest = 255 - data[offset + 3]
    if (rest === 0) continue
    data[offset] = Math.min(255, data[offset] + Math.round((b * rest) / 255))
    data[offset + 1] = Math.min(255, data[offset + 1] + Math.round((g * rest) / 255))
    data[offset + 2] = Math.min(255, data[offset + 2] + Math.round((r * rest) / 255))
    data[offset + 3] = 255
  }
  return raster
}

export function hexRgb(hex: string): Rgb {
  const value = parseInt(hex.slice(1), 16)
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
}

/** The colour at `x, y`, as RGB. For tests and for nothing else. */
export function pixelAt(raster: Raster, x: number, y: number): Rgb {
  const offset = (y * raster.width + x) * 4
  return [raster.data[offset + 2], raster.data[offset + 1], raster.data[offset]]
}

function setPixel(raster: Raster, x: number, y: number, [r, g, b]: Rgb): void {
  const offset = (y * raster.width + x) * 4
  raster.data[offset] = b
  raster.data[offset + 1] = g
  raster.data[offset + 2] = r
  raster.data[offset + 3] = 255
}

/** Clipped to `clip` and to the raster, so nothing drawn can land outside its own box. */
function clipped(raster: Raster, box: Box, clip?: Box): Box {
  const left = Math.max(0, box.x, clip?.x ?? 0)
  const top = Math.max(0, box.y, clip?.y ?? 0)
  const right = Math.min(raster.width, box.x + box.width, clip ? clip.x + clip.width : Infinity)
  const bottom = Math.min(raster.height, box.y + box.height, clip ? clip.y + clip.height : Infinity)
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

function fill(raster: Raster, box: Box, colour: Rgb): void {
  const area = clipped(raster, box)
  for (let y = area.y; y < area.y + area.height; y += 1) {
    for (let x = area.x; x < area.x + area.width; x += 1) setPixel(raster, x, y, colour)
  }
}

/** Copies `image` into `box` row by row; opaque, because a page's pixels are its own. */
function blit(raster: Raster, image: Raster, box: Box): void {
  const area = clipped(raster, {
    ...box,
    width: Math.min(box.width, image.width),
    height: Math.min(box.height, image.height)
  })
  for (let row = 0; row < area.height; row += 1) {
    const sourceY = area.y - box.y + row
    const sourceX = area.x - box.x
    const source = (sourceY * image.width + sourceX) * 4
    const target = ((area.y + row) * raster.width + area.x) * 4
    raster.data.set(image.data.subarray(source, source + area.width * 4), target)
    for (let x = 0; x < area.width; x += 1) raster.data[target + x * 4 + 3] = 255
  }
}

function drawText(raster: Raster, line: LabelLine, colour: Rgb, clip: Box): void {
  const scale = COMPOSITE_METRICS.textScale
  let x = line.x
  for (const character of line.text) {
    glyphRows(character).forEach((bits, row) => {
      for (let column = 0; column < GLYPH_WIDTH; column += 1) {
        if (!(bits & (1 << (GLYPH_WIDTH - 1 - column)))) continue
        const box = { x: x + column * scale, y: line.y + row * scale, width: scale, height: scale }
        const area = clipped(raster, box, clip)
        for (let y = area.y; y < area.y + area.height; y += 1) {
          for (let dx = area.x; dx < area.x + area.width; dx += 1) setPixel(raster, dx, y, colour)
        }
      }
    })
    x += GLYPH_ADVANCE * scale
  }
}
