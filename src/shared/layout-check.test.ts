import { describe, expect, it } from 'vitest'
import {
  candidateOverflow,
  chooseLocator,
  diffFindings,
  findingId,
  findingsOf,
  groupFindings,
  incompleteReason,
  LOCATOR_CUT_MARKER,
  LOCATOR_DISPLAY_LENGTH,
  locatorKeyOf,
  MAX_LOCATOR_LENGTH,
  outermost,
  overflowPast,
  PAGE_LOCATOR,
  readMeasurement,
  shortestUniquePath,
  showLocator,
  type Candidate,
  type Finding,
  type Measurement
} from './layout-check'
import { detectorExpression } from './layout-detector'

const MOBILE = { width: 390, height: 844 }

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    parent: null,
    locator: '.card',
    box: { x: 0, y: 0, width: 100, height: 100 },
    container: null,
    axes: 'x',
    ...overrides
  }
}

function measurement(overrides: Partial<Measurement> = {}): Measurement {
  return {
    viewport: MOBILE,
    scrollWidth: MOBILE.width,
    candidates: [],
    invalidSelectors: [],
    stoppedEarly: null,
    ...overrides
  }
}

describe('the geometry rules', () => {
  const bounds = { x: 0, y: 0, width: 100, height: 100 }

  it('measures the largest distance past any counted edge', () => {
    expect(overflowPast({ x: -10, y: 0, width: 130, height: 50 }, bounds, 'x')).toBe(20)
    expect(overflowPast({ x: 0, y: 0, width: 50, height: 50 }, bounds, 'both')).toBe(0)
  })

  it('counts only the horizontal axis against the viewport', () => {
    const tall = candidate({ box: { x: 0, y: 0, width: 390, height: 4000 } })
    expect(candidateOverflow(tall, MOBILE)).toBe(0)
    const wide = candidate({ box: { x: 0, y: 0, width: 420, height: 10 } })
    expect(candidateOverflow(wide, MOBILE)).toBe(30)
  })

  it('counts both axes against a container that clips both', () => {
    const below = candidate({
      box: { x: 10, y: 10, width: 50, height: 140 },
      container: bounds,
      axes: 'both'
    })
    expect(candidateOverflow(below, MOBILE)).toBe(50)
  })

  it('counts only the clipped axis of a container that clips one', () => {
    const box = { x: 10, y: 10, width: 50, height: 140 }
    expect(candidateOverflow(candidate({ box, container: bounds, axes: 'x' }), MOBILE)).toBe(0)
    expect(candidateOverflow(candidate({ box, container: bounds, axes: 'y' }), MOBILE)).toBe(50)
  })
})

describe('outermost reduction', () => {
  it('drops an offender inside another offender', () => {
    const candidates = [candidate(), candidate({ parent: 0 }), candidate({ parent: 1 })]
    expect(outermost(candidates, () => true)).toEqual([0])
  })

  it('keeps an offender whose candidate ancestors do not offend', () => {
    const candidates = [candidate(), candidate({ parent: 0 }), candidate({ parent: 1 })]
    expect(outermost(candidates, (index) => index === 2)).toEqual([2])
  })

  it('keeps siblings apart', () => {
    const candidates = [candidate(), candidate(), candidate({ parent: 1 })]
    expect(outermost(candidates, () => true)).toEqual([0, 1])
  })
})

describe('findings from a measurement', () => {
  it('finds nothing in a page that fits', () => {
    expect(findingsOf('m', measurement())).toEqual([])
  })

  it('ignores overflow within the rounding tolerance', () => {
    const slight = candidate({ box: { x: 0, y: 0, width: 390.8, height: 10 } })
    expect(findingsOf('m', measurement({ scrollWidth: 391, candidates: [slight] }))).toEqual([])
  })

  it('reports a page that scrolls sideways once, naming its widest offenders', () => {
    const candidates = [
      candidate({ locator: '.a', box: { x: 0, y: 0, width: 400, height: 10 } }),
      candidate({ locator: '.b', box: { x: 0, y: 20, width: 450, height: 10 } }),
      candidate({ locator: '.b > i', parent: 1, box: { x: 0, y: 20, width: 460, height: 10 } }),
      candidate({ locator: '.c', box: { x: 0, y: 40, width: 420, height: 10 } }),
      candidate({ locator: '.d', box: { x: 0, y: 60, width: 395, height: 10 } })
    ]
    const findings = findingsOf('m', measurement({ scrollWidth: 460, candidates }))
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      kind: 'page-overflow',
      locator: PAGE_LOCATOR,
      overflow: 70,
      offenders: [
        { locator: '.b', overflow: 60 },
        { locator: '.c', overflow: 30 },
        { locator: '.a', overflow: 10 }
      ]
    })
    expect(findings[0].description).toContain('70px wider than the 390px viewport')
  })

  it('reports an element held to the viewport when the page does not scroll', () => {
    const cut = candidate({ locator: '.cut', box: { x: 300, y: 0, width: 200, height: 10 } })
    const [finding] = findingsOf('m', measurement({ candidates: [cut] }))
    expect(finding).toMatchObject({ kind: 'element-overflow', locator: '.cut', overflow: 110 })
    expect(finding.description).toBe('.cut overflows the viewport by 110px')
  })

  it('reports an element spilling out of its clipping container beside a page overflow', () => {
    const clipped = candidate({
      locator: '.clip > p',
      box: { x: 10, y: 10, width: 200, height: 20 },
      container: { x: 10, y: 10, width: 160, height: 100 },
      axes: 'both'
    })
    const wide = candidate({ locator: '.wide', box: { x: 0, y: 200, width: 500, height: 20 } })
    const findings = findingsOf('m', measurement({ scrollWidth: 500, candidates: [clipped, wide] }))
    expect(findings.map((each) => [each.kind, each.locator, each.overflow])).toEqual([
      ['page-overflow', PAGE_LOCATOR, 110],
      ['element-overflow', '.clip > p', 40]
    ])
  })
})

describe('an offender wholly past the edge (#131)', () => {
  // The coupon row at 390px: the input sticks out 30px, the Apply button sits wholly past.
  const input = candidate({ locator: '#coupon', box: { x: 100, y: 0, width: 320, height: 40 } })
  const apply = candidate({
    locator: 'form > button',
    box: { x: 432, y: 0, width: 120, height: 40 },
    offscreen: true
  })

  it('is named as the widest offender of the page overflow it causes', () => {
    const [finding, ...rest] = findingsOf(
      'm',
      measurement({ scrollWidth: 552, candidates: [input, apply] })
    )
    expect(rest).toEqual([])
    expect(finding).toMatchObject({
      kind: 'page-overflow',
      overflow: 162,
      offenders: [
        { locator: 'form > button', overflow: 162 },
        { locator: '#coupon', overflow: 30 }
      ]
    })
  })

  it('is never a finding of its own, even in a page that does not scroll', () => {
    expect(findingsOf('m', measurement({ candidates: [apply] }))).toEqual([])
    const findings = findingsOf('m', measurement({ candidates: [input, apply] }))
    expect(findings.map((each) => [each.kind, each.locator])).toEqual([
      ['element-overflow', '#coupon']
    ])
  })

  it('does not hide an offender inside it from an element overflow', () => {
    const inside = candidate({
      parent: 0,
      locator: '.drawer .pulled-back',
      box: { x: 300, y: 0, width: 200, height: 10 }
    })
    const findings = findingsOf('m', measurement({ candidates: [apply, inside] }))
    expect(findings.map((each) => [each.kind, each.locator])).toEqual([
      ['element-overflow', '.drawer .pulled-back']
    ])
  })

  it('stands for the offenders inside it in a page overflow', () => {
    const label = candidate({
      parent: 0,
      locator: 'form > button > span',
      box: { x: 440, y: 0, width: 100, height: 20 },
      offscreen: true
    })
    const [finding] = findingsOf('m', measurement({ scrollWidth: 552, candidates: [apply, label] }))
    expect(finding.offenders?.map((each) => each.locator)).toEqual(['form > button'])
  })
})

describe('locator choice', () => {
  const escape = (value: string): string => value.replace(/ /g, '\\ ')

  it('prefers the id, then the test id, then the path', () => {
    expect(chooseLocator({ id: 'hero', testId: 'banner', path: 'main > div' }, escape)).toBe(
      '#hero'
    )
    expect(chooseLocator({ id: null, testId: 'banner', path: 'main > div' }, escape)).toBe(
      '[data-testid="banner"]'
    )
    expect(chooseLocator({ id: null, testId: null, path: 'main > div' }, escape)).toBe('main > div')
  })

  it('escapes what the page wrote', () => {
    expect(chooseLocator({ id: 'a b', testId: null, path: '' }, escape)).toBe('#a\\ b')
  })

  it('takes the shortest suffix of the path that names one element', () => {
    const unique = new Set(['section > p', 'main > section > p'])
    expect(shortestUniquePath(['p', 'section', 'main'], (selector) => unique.has(selector))).toBe(
      'section > p'
    )
    expect(shortestUniquePath(['p', 'div'], () => false)).toBe('div > p')
  })
})

describe('finding identity', () => {
  it('is the same for the same kind, pane and locator', () => {
    expect(findingId('element-overflow', 'm', '.a')).toBe(findingId('element-overflow', 'm', '.a'))
    expect(findingId('element-overflow', 'm', '.a')).toMatch(/^[0-9a-f]{16}$/)
  })

  it('differs when any of the three does', () => {
    const ids = new Set([
      findingId('element-overflow', 'm', '.a'),
      findingId('page-overflow', 'm', '.a'),
      findingId('element-overflow', 't', '.a'),
      findingId('element-overflow', 'm', '.b')
    ])
    expect(ids.size).toBe(4)
  })

  it('survives the overflow changing', () => {
    const at = (width: number): string =>
      findingsOf(
        'm',
        measurement({
          candidates: [candidate({ locator: '.x', box: { x: 300, y: 0, width, height: 10 } })]
        })
      )[0].id
    expect(at(200)).toBe(at(150))
  })
})

describe('found and resolved', () => {
  function made(locator: string, overflow = 10): Finding {
    return {
      id: findingId('element-overflow', 'm', locator),
      kind: 'element-overflow',
      pane: 'm',
      locator,
      locatorKey: locatorKeyOf(locator),
      box: { x: 0, y: 0, width: 1, height: 1 },
      overflow,
      description: ''
    }
  }

  it('reports what is new and what is gone', () => {
    const diff = diffFindings([made('.a'), made('.b')], [made('.b', 30), made('.c')])
    expect(diff.found.map((each) => each.locator)).toEqual(['.c'])
    expect(diff.resolved.map((each) => each.locator)).toEqual(['.a'])
  })

  it('reports everything as found on a first run, and nothing on a repeat', () => {
    expect(diffFindings([], [made('.a')]).found).toHaveLength(1)
    expect(diffFindings([made('.a')], [made('.a')])).toEqual({ found: [], resolved: [] })
  })
})

describe('grouping', () => {
  const panes = [
    { id: 'm', name: 'Mobile' },
    { id: 't', name: 'Tablet' }
  ]
  function made(pane: string, locator: string, overflow: number): Finding {
    return {
      id: findingId('element-overflow', pane, locator),
      kind: 'element-overflow',
      pane,
      locator,
      locatorKey: locatorKeyOf(locator),
      box: { x: 0, y: 0, width: 1, height: 1 },
      overflow,
      description: ''
    }
  }

  it('groups by kind and locator, in pane order, largest first', () => {
    const { groups, truncated } = groupFindings(
      [made('t', '.a', 5), made('m', '.b', 40), made('m', '.a', 12)],
      panes,
      20
    )
    expect(truncated).toBe(0)
    expect(groups.map((group) => [group.locator, group.panes.map((pane) => pane.name)])).toEqual([
      ['.b', ['Mobile']],
      ['.a', ['Mobile', 'Tablet']]
    ])
    expect(groups[1].panes[0].id).toBe(findingId('element-overflow', 'm', '.a'))
  })

  it('caps the groups and counts the rest', () => {
    const many = Array.from({ length: 25 }, (_, index) => made('m', `.n${index}`, index + 2))
    const capped = groupFindings(many, panes, 20)
    expect(capped.groups).toHaveLength(20)
    expect(capped.truncated).toBe(5)
    expect(groupFindings(many, panes, null).groups).toHaveLength(25)
  })
})

describe('reading what the page answered', () => {
  it('reads a measurement', () => {
    const value = measurement({ candidates: [candidate()] })
    expect(readMeasurement(JSON.parse(JSON.stringify(value)))).toEqual(value)
  })

  it.each([
    ['nothing', undefined],
    ['a string', 'clean'],
    ['no viewport', { scrollWidth: 1, candidates: [], invalidSelectors: [] }],
    ['a parent after its child', measurement({ candidates: [candidate({ parent: 0 })] })],
    ['an empty locator', measurement({ candidates: [candidate({ locator: '' })] })],
    [
      'an offscreen flag that is not true',
      measurement({ candidates: [{ ...candidate(), offscreen: false as unknown as true }] })
    ],
    [
      'an offscreen candidate held to a container',
      measurement({
        candidates: [
          candidate({ offscreen: true, container: { x: 0, y: 0, width: 10, height: 10 } })
        ]
      })
    ]
  ])('refuses %s', (_name, value) => {
    expect(readMeasurement(value)).toBeNull()
  })

  it('reads an offscreen candidate', () => {
    const value = measurement({ candidates: [candidate({ offscreen: true }), candidate()] })
    expect(readMeasurement(JSON.parse(JSON.stringify(value)))).toEqual(value)
  })

  it('keeps a long locator whole, and cuts only an absurd one', () => {
    const long = measurement({ candidates: [candidate({ locator: 'x'.repeat(500) })] })
    expect(readMeasurement(long)?.candidates[0].locator).toHaveLength(500)
    const absurd = measurement({
      candidates: [candidate({ locator: 'x'.repeat(MAX_LOCATOR_LENGTH * 2) })]
    })
    expect(readMeasurement(absurd)?.candidates[0].locator).toHaveLength(MAX_LOCATOR_LENGTH)
  })

  it('reads how far a detector that stopped early got', () => {
    const value = measurement({ stoppedEarly: { visited: 4312 } })
    expect(readMeasurement(JSON.parse(JSON.stringify(value)))?.stoppedEarly).toEqual({
      visited: 4312
    })
  })

  it.each([
    ['missing', undefined],
    ['true', true],
    ['a negative count', { visited: -1 }],
    ['a fraction', { visited: 1.5 }],
    ['a string', { visited: '12' }]
  ])('refuses a stop that is %s', (_name, stoppedEarly) => {
    const value = { ...measurement(), stoppedEarly }
    expect(readMeasurement(value)).toBeNull()
  })
})

describe('long locators', () => {
  const prefix = 'main > ' + 'div.wrapper > '.repeat(30)
  const first = prefix + 'p.first'
  const second = prefix + 'p.second'

  it('shows a short locator whole and unflagged', () => {
    expect(showLocator('.card')).toEqual({ locator: '.card' })
  })

  it('cuts what is shown, ending in the marker and flagged', () => {
    const shown = showLocator(first)
    expect(shown.locatorTruncated).toBe(true)
    expect(shown.locator).toHaveLength(LOCATOR_DISPLAY_LENGTH)
    expect(shown.locator.endsWith(LOCATOR_CUT_MARKER)).toBe(true)
    expect(first.startsWith(shown.locator.slice(0, -1))).toBe(true)
  })

  it('never cuts a surrogate pair in half', () => {
    const shown = showLocator('a'.repeat(LOCATOR_DISPLAY_LENGTH - 2) + '😀'.repeat(10))
    expect(shown.locator).toBe('a'.repeat(LOCATOR_DISPLAY_LENGTH - 2) + LOCATOR_CUT_MARKER)
  })

  it('gives two locators that differ only past the cut different IDs and groups', () => {
    expect(showLocator(first)).toEqual(showLocator(second))
    const clipped = (locator: string): Candidate =>
      candidate({
        locator,
        box: { x: 0, y: 0, width: 200, height: 10 },
        container: { x: 0, y: 0, width: 100, height: 100 },
        axes: 'both'
      })
    const measured = measurement({ candidates: [clipped(first), clipped(second)] })
    const mobile = findingsOf('m', measured)
    expect(mobile).toHaveLength(2)
    expect(mobile[0].id).not.toBe(mobile[1].id)
    expect(mobile.every((each) => each.locatorTruncated === true)).toBe(true)
    expect(mobile[0].locator).toBe(mobile[1].locator)
    expect(mobile[0].description.length).toBeLessThan(LOCATOR_DISPLAY_LENGTH + 60)

    const tablet = findingsOf('t', measured)
    const { groups } = groupFindings(
      [...mobile, ...tablet],
      [
        { id: 'm', name: 'Mobile' },
        { id: 't', name: 'Tablet' }
      ],
      20
    )
    expect(groups).toHaveLength(2)
    expect(groups.map((group) => group.panes.map((pane) => pane.pane))).toEqual([
      ['m', 't'],
      ['m', 't']
    ])
    expect(groups.map((group) => group.panes[0].id)).toEqual([
      findingId('element-overflow', 'm', first),
      findingId('element-overflow', 'm', second)
    ])
    expect(groups[0]).toMatchObject({ locator: showLocator(first).locator, locatorTruncated: true })
  })

  it('shows a page overflow’s offenders cut and flagged too', () => {
    const [page] = findingsOf(
      'm',
      measurement({
        scrollWidth: MOBILE.width + 30,
        candidates: [candidate({ locator: first, box: { x: 0, y: 0, width: 420, height: 10 } })]
      })
    )
    expect(page.offenders).toEqual([
      { locator: showLocator(first).locator, locatorTruncated: true, overflow: 30 }
    ])
  })
})

describe('a detector that stopped early', () => {
  it('is incomplete, saying how far it got', () => {
    const stopped = measurement({
      candidates: [candidate(), candidate()],
      stoppedEarly: { visited: 4312 }
    })
    expect(incompleteReason(stopped)).toBe(
      'the check stopped at its limit of 2 overflowing elements, after 4312 elements; the rest of the page was not checked'
    )
    expect(incompleteReason(measurement())).toBeNull()
  })
})

describe('the detector', () => {
  it('is an expression that compiles, carrying the ignore list as data', () => {
    const expression = detectorExpression(['.carousel', '[data-x="1"]'])
    expect(() => new Function(`return ${expression}`)).not.toThrow()
    expect(expression).toContain(JSON.stringify(['.carousel', '[data-x="1"]']))
  })
})
