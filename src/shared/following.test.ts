import { describe, expect, it } from 'vitest'
import {
  followFate,
  historyStep,
  openInPlace,
  planFollow,
  type FollowCandidate,
  type HistoryPosition
} from './following'
import { isWebUrl } from './urls'

const at = (
  pane: string,
  url: string | null,
  more: Partial<FollowCandidate> = {}
): FollowCandidate => ({ pane, url, heading: null, load: 'loaded', held: false, ...more })

describe('planFollow', () => {
  const url = 'http://localhost:3000/next'

  it('sends every other pane to where the leader landed', () => {
    expect(
      planFollow('mobile', url, [
        at('mobile', url),
        at('tablet', 'http://localhost:3000/'),
        at('desktop', 'http://localhost:3000/')
      ])
    ).toEqual({ follow: ['tablet', 'desktop'], step: [], stayed: [] })
  })

  it('leaves a pane already there, or already on its way, out of it altogether', () => {
    // Every pane reloading itself at once, as a dev server's full reload does: nobody follows.
    expect(
      planFollow('mobile', url, [
        at('mobile', url),
        at('tablet', url),
        at('desktop', 'http://localhost:3000/', { heading: url, load: 'pending' })
      ])
    ).toEqual({ follow: [], step: [], stayed: [] })
  })

  it('keeps a held pane and a failed one where they are, saying why', () => {
    expect(
      planFollow('mobile', url, [
        at('mobile', url),
        at('tablet', 'https://staging.test/', { held: true, load: 'pending' }),
        at('desktop', 'http://localhost:3000/gone', { load: 'failed' }),
        at('watch', 'http://localhost:3000/', { load: 'pending' })
      ])
    ).toEqual({
      follow: ['watch'],
      step: [],
      stayed: [
        { pane: 'tablet', reason: 'held' },
        { pane: 'desktop', reason: 'failed' }
      ]
    })
  })

  it('follows from a pane with no page yet', () => {
    expect(planFollow('mobile', url, [at('tablet', null, { load: 'pending' })])).toEqual({
      follow: ['tablet'],
      step: [],
      stayed: []
    })
  })

  it('supersedes a pending departure even when the new lead returns to the current page', () => {
    expect(planFollow('mobile', url, [at('tablet', url, { heading: '/away' })])).toEqual({
      follow: ['tablet'],
      step: [],
      stayed: []
    })
  })

  it('reports blocked followers even when their target or last URL matches the lead', () => {
    expect(
      planFollow('mobile', url, [
        at('tablet', null, { heading: url, held: true }),
        at('desktop', url, { load: 'failed' })
      ])
    ).toEqual({
      follow: [],
      step: [],
      stayed: [
        { pane: 'tablet', reason: 'held' },
        { pane: 'desktop', reason: 'failed' }
      ]
    })
  })
})

describe('planFollow, when the leader stepped through its own history', () => {
  const url = 'http://localhost:3000/one'

  it('steps a pane whose same step lands on the URL, and loads it in one whose does not', () => {
    expect(
      planFollow('mobile', url, [
        at('mobile', url),
        at('tablet', 'http://localhost:3000/two', { landing: url }),
        at('desktop', 'http://localhost:3000/two', { landing: 'http://localhost:3000/zero' }),
        at('watch', 'http://localhost:3000/two', { landing: null })
      ])
    ).toEqual({ follow: ['desktop', 'watch'], step: ['tablet'], stayed: [] })
  })

  it('moves nobody already there, and never steps a held or failed pane', () => {
    expect(
      planFollow('mobile', url, [
        at('tablet', url, { landing: url }),
        at('desktop', '/two', { landing: url, held: true }),
        at('watch', '/two', { landing: url, load: 'failed' })
      ])
    ).toEqual({
      follow: [],
      step: [],
      stayed: [
        { pane: 'desktop', reason: 'held' },
        { pane: 'watch', reason: 'failed' }
      ]
    })
  })
})

describe('followFate', () => {
  const redirect = 'http://localhost:3000/redirect'
  const landed = 'http://localhost:3000/about?via=redirect'

  it('drops a follow the pane reached by itself before it was carried out', () => {
    // Decided while the pane was on its way to the redirect; by the time that load is done,
    // the pane's own router has replaced it with where the leader landed.
    expect(followFate(landed, landed, false)).toBe('drop')
  })

  it('cancels a follow the pane reached by itself after it was carried out, before it lands', () => {
    // Sent alongside an earlier load that committed anyway; the pane's own router then
    // took it there, so the load still on its way would only load it a second time.
    expect(followFate(landed, landed, true)).toBe('cancel')
  })

  it('carries out a follow for a pane that is genuinely elsewhere', () => {
    expect(followFate(landed, redirect, false)).toBe('load')
    expect(followFate(landed, null, false)).toBe('load')
    expect(followFate(landed, redirect, true)).toBe('keep')
  })
})

describe('historyStep', () => {
  const position = (
    index: number,
    length: number,
    forwardUrl: string | null = null
  ): HistoryPosition => ({
    index,
    length,
    forwardUrl
  })

  it('is the offset when the active entry moved and no entry was added or dropped', () => {
    expect(historyStep(position(3, 4), position(2, 4), '/two')).toBe(-1)
    expect(historyStep(position(3, 4), position(1, 4), '/one')).toBe(-2)
    expect(historyStep(position(1, 4), position(3, 4), '/three')).toBe(2)
    expect(historyStep(position(2, 4, '/three'), position(3, 4), '/three')).toBe(1)
  })

  it('is null for a new entry, a replaced one, and a reload', () => {
    // pushState, a link or a hash change at the end of history.
    expect(historyStep(position(2, 3), position(3, 4), '/new')).toBeNull()
    // The same from the middle, dropping two entries that were ahead.
    expect(historyStep(position(0, 3), position(1, 2), '/new')).toBeNull()
    expect(historyStep(position(1, 3, '/discarded'), position(2, 3), '/new')).toBeNull()
    // replaceState, location.replace, a reload.
    expect(historyStep(position(2, 3), position(2, 3), '/two')).toBeNull()
  })
})

describe('openInPlace', () => {
  it('opens a web page asked for with a user gesture in the same pane', () => {
    expect(openInPlace('http://localhost:3000/new', true, isWebUrl)).toEqual({ open: true })
  })

  it('refuses one asked for without a gesture, whatever it is for', () => {
    expect(openInPlace('http://localhost:3000/new', false, isWebUrl)).toEqual({
      open: false,
      reason: 'gesture'
    })
  })

  it('refuses anything but an http: or https: page, gesture or not', () => {
    expect(openInPlace('about:blank', true, isWebUrl)).toEqual({ open: false, reason: 'scheme' })
    expect(openInPlace('file:///etc/passwd', true, isWebUrl)).toEqual({
      open: false,
      reason: 'scheme'
    })
  })
})
