import type { AppTheme } from './theme'

/**
 * Pane identity: ten colours separated by hue alone.
 *
 * One OKLCH lightness and one low chroma per app theme, so no pane can look more
 * important than another and the set survives being rasterised into a composite
 * screenshot — hue discriminates reliably at equal value where saturation does not.
 *
 * The colours are generated from one formula here rather than copied out of the design
 * tokens, because the tokens are CSS and a composite screenshot is drawn where there is
 * none. `paneColorToken` is what the window uses, so the drawn chrome still reads its
 * value off `--bp-pane-1` … `--bp-pane-10`; `paneColor` is the same colour for anything
 * that cannot. `pane-palette.test.ts` holds the two to each other.
 */

/**
 * The hues, in the order panes take them. Hand-picked for separation rather than spaced
 * evenly: equal steps round the wheel are not equal steps to the eye.
 */
export const PANE_HUES = [218, 168, 128, 82, 28, 332, 248, 196, 52, 302] as const

export const PANE_PALETTE_SIZE = PANE_HUES.length

/** Lightness and chroma hold across the set; only the hue moves. */
export interface PaneTone {
  lightness: number
  chroma: number
}

/**
 * One tone per theme: lighter and slightly less chromatic on dark chrome, darker and
 * slightly more chromatic on light, so the tab reads at the same strength on both.
 */
export const PANE_TONES: Readonly<Record<AppTheme, PaneTone>> = {
  dark: { lightness: 0.76, chroma: 0.105 },
  light: { lightness: 0.55, chroma: 0.115 }
}

/**
 * The palette position a pane at `index` in the set takes. Wraps, so an eleventh pane
 * repeats the first colour rather than having none, and a negative index is still a
 * position rather than a gap.
 */
export function paneColorIndex(index: number): number {
  const size = PANE_PALETTE_SIZE
  return ((Math.trunc(index) % size) + size) % size
}

/** The custom property holding this pane's colour: `--bp-pane-1` … `--bp-pane-10`. */
export function paneColorToken(index: number): string {
  return `--bp-pane-${paneColorIndex(index) + 1}`
}

/** What a component sets a colour to. No component picks a pane colour any other way. */
export function paneColorVar(index: number): string {
  return `var(${paneColorToken(index)})`
}

/**
 * The colour itself, for anything drawing outside CSS — the composite screenshot's pane
 * borders. Three decimal places on lightness and chroma, which is what the tokens carry.
 */
export function paneColor(index: number, theme: AppTheme): string {
  const { lightness, chroma } = PANE_TONES[theme]
  return `oklch(${lightness.toFixed(3)} ${chroma.toFixed(3)} ${PANE_HUES[paneColorIndex(index)]})`
}

/** An sRGB colour, each channel 0–255. */
export type Rgb = readonly [number, number, number]

/**
 * `paneColor` as sRGB, for drawing into a bitmap: the composite screenshot's labels and
 * borders. OKLCH to OKLab to linear sRGB by Björn Ottosson's published matrices, then the
 * sRGB transfer curve, each channel clipped to the gamut and rounded. The tones are low
 * in chroma, so nothing is near the edge of the gamut to clip.
 */
export function paneRgb(index: number, theme: AppTheme): Rgb {
  const { lightness, chroma } = PANE_TONES[theme]
  const hue = (PANE_HUES[paneColorIndex(index)] * Math.PI) / 180
  return oklchToRgb(lightness, chroma, hue)
}

function oklchToRgb(lightness: number, chroma: number, hue: number): Rgb {
  const a = chroma * Math.cos(hue)
  const b = chroma * Math.sin(hue)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    encodeSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encodeSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encodeSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
  ]
}

function encodeSrgb(linear: number): number {
  const clipped = Math.min(1, Math.max(0, linear))
  const encoded = clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * clipped ** (1 / 2.4) - 0.055
  return Math.round(encoded * 255)
}
