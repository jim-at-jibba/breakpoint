import { describe, expect, it } from 'vitest'
import {
  ELLIPSIS,
  fitText,
  glyphRows,
  GLYPH_HEIGHT,
  GLYPH_WIDTH,
  hasGlyph,
  textWidth
} from './pixel-font'

describe('the pixel font', () => {
  it('draws every printable ASCII character, ×, and the ellipsis', () => {
    const characters = [
      ...Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)),
      '×',
      ELLIPSIS
    ]
    for (const character of characters) {
      expect(hasGlyph(character), character).toBe(true)
      const rows = glyphRows(character)
      expect(rows).toHaveLength(GLYPH_HEIGHT)
      for (const row of rows) expect(row).toBeLessThan(1 << GLYPH_WIDTH)
    }
  })

  it('gives distinct characters distinct glyphs', () => {
    const shapes = new Set(
      ['0', 'O', '1', 'l', 'I', 'x', '×', '@', 'M', 'W'].map((c) => glyphRows(c).join())
    )
    expect(shapes.size).toBe(10)
  })

  it('draws a character it does not have as ?', () => {
    expect(glyphRows('é')).toEqual(glyphRows('?'))
    expect(glyphRows('‮')).toEqual(glyphRows('?'))
  })

  it('measures text without its trailing gap', () => {
    expect(textWidth('', 2)).toBe(0)
    expect(textWidth('A', 2)).toBe(10)
    expect(textWidth('AB', 2)).toBe(22)
  })

  it('leaves text that fits, and cuts text that does not to end in an ellipsis', () => {
    expect(fitText('Mobile', 100, 2)).toBe('Mobile')
    const cut = fitText('Mobile landscape', 100, 2)
    expect(cut.endsWith(ELLIPSIS)).toBe(true)
    expect(textWidth(cut, 2)).toBeLessThanOrEqual(100)
    expect(fitText('Mobile', 5, 2)).toBe('')
    expect(fitText(`📱 ${'x'.repeat(10000)}`, 34, 2)).toBe('📱…')
  })
})
