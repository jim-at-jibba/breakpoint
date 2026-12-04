import { describe, expect, it } from 'vitest'
import type { CheckResult, FindingGroup, FindingInPane } from './layout-check'
import { describeGroup, emptyMessage, highlightTargets, layoutCount } from './layout-tab'

const box = { x: 0, y: 0, width: 420, height: 800 }

function inPane(pane: string, rest: Partial<FindingInPane> = {}): FindingInPane {
  return { pane, name: pane, id: `id-${pane}`, overflow: 30, box, ...rest }
}

function result(rest: Partial<CheckResult> = {}): CheckResult {
  return { cursor: 1, findings: 0, groups: [], truncated: 0, panes: [], ...rest }
}

describe('where clicking a finding draws its highlight', () => {
  it('locates an element overflow in every pane it shows in', () => {
    const group: FindingGroup = {
      kind: 'element-overflow',
      locator: '.box > p',
      panes: [inPane('m'), inPane('t')]
    }
    expect(highlightTargets(group)).toEqual([
      { pane: 'm', locate: '.box > p', label: '.box > p' },
      { pane: 't', locate: '.box > p', label: '.box > p' }
    ])
  })

  it('draws the measured box for a locator cut for display, which cannot be located', () => {
    const group: FindingGroup = {
      kind: 'element-overflow',
      locator: 'div > div…',
      locatorTruncated: true,
      panes: [inPane('m')]
    }
    expect(highlightTargets(group)).toEqual([{ pane: 'm', box, label: 'div > div…' }])
  })

  it('locates a page overflow’s offenders, skipping cut ones, else draws the page', () => {
    const group: FindingGroup = {
      kind: 'page-overflow',
      locator: ':root',
      panes: [
        inPane('m', {
          offenders: [
            { locator: '#banner', overflow: 30 },
            { locator: 'a…', locatorTruncated: true, overflow: 10 }
          ]
        }),
        inPane('t', { offenders: [] })
      ]
    }
    expect(highlightTargets(group)).toEqual([
      { pane: 'm', locate: '#banner', label: '#banner' },
      { pane: 't', box, label: ':root' }
    ])
  })
})

describe('what the tab says', () => {
  it('describes a group by its largest overflow', () => {
    const panes = [inPane('m', { overflow: 12 }), inPane('t', { overflow: 40 })]
    expect(describeGroup({ kind: 'page-overflow', locator: ':root', panes })).toBe(
      'Page scrolls sideways by up to 40px'
    )
    expect(describeGroup({ kind: 'element-overflow', locator: '.a', panes })).toBe(
      'Overflows by up to 40px'
    )
  })

  it('counts every finding, and nothing before a check', () => {
    expect(layoutCount(null)).toBeNull()
    expect(layoutCount(result({ findings: 3 }))).toBe(3)
  })

  it('says why there is nothing to list', () => {
    expect(emptyMessage(null)).toMatch(/^Not checked yet/)
    expect(
      emptyMessage(
        result({
          panes: [
            { pane: 'm', name: 'Mobile', outcome: 'checked', findings: 0 },
            { pane: 'd', name: 'Desktop', outcome: 'skipped', reason: 'still loading' }
          ]
        })
      )
    ).toBe('No findings in 1 pane.')
    expect(
      emptyMessage(
        result({ panes: [{ pane: 'd', name: 'Desktop', outcome: 'skipped', reason: 'x' }] })
      )
    ).toBe('No pane could be checked.')
    const group: FindingGroup = { kind: 'element-overflow', locator: '.a', panes: [inPane('m')] }
    expect(emptyMessage(result({ findings: 1, groups: [group] }))).toBeNull()
  })
})
