import { describe, expect, it } from 'vitest'
import { parseRepoConfig } from './repo-config'

describe('.breakpoint.json', () => {
  it('reads layout.ignore', () => {
    expect(parseRepoConfig('{ "layout": { "ignore": [".carousel", "#drawer"] } }')).toEqual({
      ok: true,
      config: { layout: { ignore: ['.carousel', '#drawer'] } }
    })
  })

  it('reads an empty file object as nothing ignored', () => {
    expect(parseRepoConfig('{}')).toEqual({ ok: true, config: { layout: { ignore: [] } } })
    expect(parseRepoConfig('{ "layout": {} }')).toEqual({
      ok: true,
      config: { layout: { ignore: [] } }
    })
  })

  it.each([
    ['not JSON', '{ layout', 'is not JSON'],
    ['not an object', '[]', 'must be a JSON object'],
    ['an unknown key', '{ "layuot": {} }', 'unknown key layuot'],
    ['an unknown layout key', '{ "layout": { "ignored": [] } }', 'unknown key layout.ignored'],
    ['ignore that is not a list', '{ "layout": { "ignore": ".a" } }', 'must be an array'],
    ['a selector that is not a string', '{ "layout": { "ignore": [1] } }', 'layout.ignore[0]'],
    ['an empty selector', '{ "layout": { "ignore": [" "] } }', 'layout.ignore[0]']
  ])('refuses %s', (_name, text, message) => {
    const parsed = parseRepoConfig(text)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.message).toContain(message)
  })
})
