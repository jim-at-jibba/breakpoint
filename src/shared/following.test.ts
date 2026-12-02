import { describe, expect, it } from 'vitest'
import { planFollow, type FollowCandidate } from './following'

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
    ).toEqual({ follow: ['tablet', 'desktop'], stayed: [] })
  })

  it('leaves a pane already there, or already on its way, out of it altogether', () => {
    // Every pane reloading itself at once, as a dev server's full reload does: nobody follows.
    expect(
      planFollow('mobile', url, [
        at('mobile', url),
        at('tablet', url),
        at('desktop', 'http://localhost:3000/', { heading: url, load: 'pending' })
      ])
    ).toEqual({ follow: [], stayed: [] })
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
      stayed: [
        { pane: 'tablet', reason: 'held' },
        { pane: 'desktop', reason: 'failed' }
      ]
    })
  })

  it('follows from a pane with no page yet', () => {
    expect(planFollow('mobile', url, [at('tablet', null, { load: 'pending' })])).toEqual({
      follow: ['tablet'],
      stayed: []
    })
  })

  it('supersedes a pending departure even when the new lead returns to the current page', () => {
    expect(planFollow('mobile', url, [at('tablet', url, { heading: '/away' })])).toEqual({
      follow: ['tablet'],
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
      stayed: [
        { pane: 'tablet', reason: 'held' },
        { pane: 'desktop', reason: 'failed' }
      ]
    })
  })
})
