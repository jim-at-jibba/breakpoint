import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import {
  PANE_HUES,
  PANE_PALETTE_SIZE,
  paneColor,
  paneColorIndex,
  paneColorToken,
  paneColorVar,
  paneRgb
} from './pane-palette'
import type { AppTheme } from './theme'

describe('the pane palette', () => {
  test('is ten colours separated by hue alone', () => {
    expect(PANE_PALETTE_SIZE).toBe(10)
    expect(new Set(PANE_HUES).size).toBe(10)

    for (const theme of ['light', 'dark'] as const) {
      const tones = new Set(
        Array.from({ length: PANE_PALETTE_SIZE }, (_, index) =>
          paneColor(index, theme).replace(/ \d+\)$/, ')')
        )
      )
      expect(tones.size).toBe(1)
    }
  })

  test('gives every pane in the set its own colour', () => {
    const colours = Array.from({ length: PANE_PALETTE_SIZE }, (_, index) =>
      paneColor(index, 'dark')
    )
    expect(new Set(colours).size).toBe(PANE_PALETTE_SIZE)
  })

  test('wraps rather than running out, so an eleventh pane has a colour', () => {
    expect(paneColorIndex(10)).toBe(0)
    expect(paneColorIndex(23)).toBe(3)
    expect(paneColorToken(10)).toBe('--bp-pane-1')
    expect(paneColor(10, 'dark')).toBe(paneColor(0, 'dark'))
  })

  test('treats a position before the first as a position, not a gap', () => {
    expect(paneColorIndex(-1)).toBe(9)
    expect(paneColorToken(-1)).toBe('--bp-pane-10')
  })

  test('names the token the window reads the colour off', () => {
    expect(paneColorToken(0)).toBe('--bp-pane-1')
    expect(paneColorToken(9)).toBe('--bp-pane-10')
    expect(paneColorVar(2)).toBe('var(--bp-pane-3)')
  })
})

/**
 * The formula and the tokens are two statements of one palette, and a screenshot whose
 * borders disagreed with the headers beside them would be worse than no border at all.
 * This is the only thing holding them together, so it reads the stylesheets rather than
 * trusting that someone updated all three.
 *
 * Both are read: the design prototype's `globals.css` is the source of truth (AGENTS.md)
 * and the renderer's `index.css` is mirrored from it, so a mirror that has drifted is a
 * failure here rather than a colour nobody notices is wrong.
 */
describe('the generated palette and the design tokens', () => {
  const stylesheets = {
    'the design prototype': '../../docs/design/breakpoint-prototype/globals.css',
    'the renderer': '../renderer/src/index.css'
  } as const

  /** Where each theme's block starts, as either stylesheet opens it. */
  const OPENERS: Readonly<Record<AppTheme, readonly string[]>> = {
    dark: [':root,\n.dark {', '.dark {', ':root {'],
    light: ['.light {']
  }

  test.each(
    Object.entries(stylesheets).flatMap(([where, path]) =>
      (['dark', 'light'] as const).map((theme) => [where, path, theme] as const)
    )
  )('agree with %s for the %s theme', (_where, path, theme) => {
    const css = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    const opener = OPENERS[theme].find((candidate) => css.includes(candidate))
    expect(opener, `a ${theme} block`).toBeDefined()
    const block = css.slice(css.indexOf(opener!))

    for (let index = 0; index < PANE_PALETTE_SIZE; index += 1) {
      const token = paneColorToken(index)
      const declared = new RegExp(`${token}:\\s*([^;]+);`).exec(block)
      expect(declared, `${token} is declared in the ${theme} block`).not.toBeNull()
      expect(declared![1].trim()).toBe(paneColor(index, theme))
    }
  })
})

describe('paneRgb', () => {
  test('gives each pane a distinct sRGB colour in the gamut', () => {
    for (const theme of ['dark', 'light'] as const) {
      const colours = Array.from({ length: PANE_PALETTE_SIZE }, (_, index) => paneRgb(index, theme))
      expect(new Set(colours.map((colour) => colour.join())).size).toBe(PANE_PALETTE_SIZE)
      for (const colour of colours) {
        for (const channel of colour) {
          expect(Number.isInteger(channel)).toBe(true)
          expect(channel).toBeGreaterThanOrEqual(0)
          expect(channel).toBeLessThanOrEqual(255)
        }
      }
    }
  })

  test('is the hue the token names: blue is blue, rust is red', () => {
    const [blueR, , blueB] = paneRgb(0, 'dark')
    const [rustR, , rustB] = paneRgb(4, 'dark')
    expect(blueB).toBeGreaterThan(blueR)
    expect(rustR).toBeGreaterThan(rustB)
  })

  test('is lighter on dark chrome than on light', () => {
    const sum = (colour: readonly number[]): number => colour.reduce((a, b) => a + b, 0)
    expect(sum(paneRgb(0, 'dark'))).toBeGreaterThan(sum(paneRgb(0, 'light')))
  })
})
