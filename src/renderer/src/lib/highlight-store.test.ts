import { describe, expect, it } from 'vitest'
import { parseCssTime } from './highlight-store'

describe('parseCssTime', () => {
  it('reads milliseconds as written', () => {
    expect(parseCssTime('1600ms')).toBe(1600)
    expect(parseCssTime(' 1600ms ')).toBe(1600)
  })

  it('reads seconds, as the minified build writes the token, in milliseconds', () => {
    expect(parseCssTime('1.6s')).toBe(1600)
    expect(parseCssTime('.5s')).toBe(500)
    expect(parseCssTime('2S')).toBe(2000)
  })

  it('gives 0 for anything that is not a time', () => {
    expect(parseCssTime('')).toBe(0)
    expect(parseCssTime('1600')).toBe(0)
    expect(parseCssTime('1600px')).toBe(0)
    expect(parseCssTime('-1s')).toBe(0)
    expect(parseCssTime('var(--x)')).toBe(0)
  })
})
