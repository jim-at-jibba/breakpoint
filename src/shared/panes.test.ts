import { describe, expect, it } from 'vitest'
import {
  compareGeometry,
  describeDegradation,
  foldPaneStatus,
  initialPaneStatus,
  isPaneDimension,
  isPaneReady,
  PANE_DIMENSION_RANGE,
  PANE_PREFERENCE,
  paneIdFromPreferences,
  type PaneObservation,
  paneWebPreferences,
  reconcilePaneStatuses,
  rotateSize
} from './panes'
import type { EmulationResult } from './emulation'

describe('compareGeometry', () => {
  it('passes a pane drawn at its declared size times the zoom', () => {
    expect(compareGeometry({ width: 195, height: 422 }, { width: 195, height: 422 })).toEqual({
      ok: true
    })
  })

  it('forgives sub-pixel rounding from a fractional zoom', () => {
    expect(
      compareGeometry({ width: 167.7, height: 362.92 }, { width: 167.5, height: 363.4 })
    ).toEqual({ ok: true })
  })

  it('fails the Phase 0 collapse: full width, 150px tall', () => {
    const result = compareGeometry({ width: 390, height: 844 }, { width: 390, height: 150 })
    expect(result).toEqual({
      ok: false,
      message: 'drawn 390×150, declared 390×844 at this zoom'
    })
  })

  it('fails a pane that is too wide as well as one that is too short', () => {
    expect(compareGeometry({ width: 390, height: 844 }, { width: 392, height: 844 }).ok).toBe(false)
  })
})

describe('a pane status', () => {
  const mismatch = compareGeometry({ width: 390, height: 844 }, { width: 390, height: 150 })

  it('starts waiting for its attachment, its page, unchecked, unemulated, and not degraded', () => {
    expect(initialPaneStatus()).toEqual({
      attachment: 'pending',
      load: 'pending',
      geometry: 'unchecked',
      emulation: {
        viewport: 'pending',
        userAgent: 'pending',
        touch: 'pending',
        colorScheme: 'pending'
      },
      degraded: [],
      errors: 0,
      history: { back: false, forward: false }
    })
  })

  it("holds where the pane's own history can step, and forgets it with the guest", () => {
    const stepped = foldPaneStatus(initialPaneStatus(), {
      type: 'history',
      history: { back: true, forward: false }
    })
    expect(stepped.history).toEqual({ back: true, forward: false })
    // A load leaves it alone; a new guest has no history at all.
    expect(foldPaneStatus(stepped, { type: 'loading' }).history).toEqual(stepped.history)
    expect(foldPaneStatus(stepped, { type: 'guestCreated' }).history).toEqual({
      back: false,
      forward: false
    })
  })

  it('counts a failed load as an error against the pane without degrading it', () => {
    const failed = foldPaneStatus(initialPaneStatus(), { type: 'loadFailed' })
    expect(failed.errors).toBe(1)
    expect(failed.degraded).toEqual([])
  })

  it('counts every error heard of the page', () => {
    const erred = foldPaneStatus(foldPaneStatus(initialPaneStatus(), { type: 'errorHeard' }), {
      type: 'errorHeard'
    })
    expect(erred.errors).toBe(2)
    expect(erred.degraded).toEqual([])
  })

  it('gives one error back when the page handles a rejection it had left unhandled', () => {
    const erred = foldPaneStatus(foldPaneStatus(initialPaneStatus(), { type: 'errorHeard' }), {
      type: 'errorHeard'
    })
    const revoked = foldPaneStatus(erred, { type: 'errorRevoked' })
    expect(revoked.errors).toBe(1)
    // Never below none, whatever order the page's events arrive in.
    expect(foldPaneStatus(initialPaneStatus(), { type: 'errorRevoked' }).errors).toBe(0)
  })

  it('starts the count again when the page is replaced', () => {
    const erred = foldPaneStatus(foldPaneStatus(initialPaneStatus(), { type: 'errorHeard' }), {
      type: 'errorHeard'
    })
    expect(foldPaneStatus(erred, { type: 'pageReplaced' }).errors).toBe(0)
  })

  it('counts a failed load as the one error of the error page it leaves on screen', () => {
    const erred = foldPaneStatus(initialPaneStatus(), { type: 'errorHeard' })
    // Chromium clears the page's contexts on both sides of a failure, so either order holds.
    const cleared = foldPaneStatus(foldPaneStatus(erred, { type: 'loading' }), {
      type: 'pageReplaced'
    })
    const failed = foldPaneStatus(cleared, { type: 'loadFailed' })
    expect(failed.errors).toBe(1)
    expect(foldPaneStatus(failed, { type: 'pageReplaced' }).errors).toBe(1)
    // A second failure in a row is a second error page, not a second error on one.
    expect(foldPaneStatus(failed, { type: 'loadFailed' }).errors).toBe(1)
  })

  it('keeps the count through everything else observed of the same page', () => {
    const erred = foldPaneStatus(initialPaneStatus(), { type: 'errorHeard' })
    const observations: PaneObservation[] = [
      { type: 'attached' },
      { type: 'attachFailed', message: 'refused' },
      { type: 'consoleFailed', message: 'refused' },
      { type: 'scrollFailed', message: 'no install report' },
      { type: 'scrollInstalled' },
      { type: 'geometryChecked', result: mismatch },
      // A frame inside the page loading is the pane loading, and not another page.
      { type: 'loading' },
      { type: 'loaded' },
      { type: 'emulationPending', capabilities: ['viewport'] },
      { type: 'emulated', results: [{ capability: 'viewport', ok: true }] }
    ]
    for (const observation of observations) {
      expect(foldPaneStatus(erred, observation).errors).toBe(1)
    }
  })

  // A new guest loads its page afresh, so replacing the guest replaces the page (#64).
  it.each(['guestCreated', 'guestDestroyed'] as const)(
    'starts the count again on %s, since the old guest was a page no longer on screen',
    (type) => {
      const failed = foldPaneStatus(initialPaneStatus(), { type: 'loadFailed' })
      const erred = foldPaneStatus(failed, { type: 'errorHeard' })
      expect(erred.errors).toBe(2)
      expect(foldPaneStatus(erred, { type }).errors).toBe(0)
    }
  )

  it('follows its page from loading to loaded and back again', () => {
    const loaded = foldPaneStatus(foldPaneStatus(initialPaneStatus(), { type: 'loading' }), {
      type: 'loaded'
    })
    expect(loaded.load).toBe('loaded')
    // A navigation starts another load: what the pane finished is no longer what it is on.
    expect(foldPaneStatus(loaded, { type: 'loading' }).load).toBe('pending')
  })

  it('marks a page that could not be loaded as failed rather than as still loading', () => {
    const failed = foldPaneStatus(initialPaneStatus(), { type: 'loadFailed' })
    expect(failed.load).toBe('failed')
    expect(failed.degraded).toEqual([])
  })

  it('forgets what a replaced guest had loaded', () => {
    const loaded = foldPaneStatus(initialPaneStatus(), { type: 'loaded' })
    expect(foldPaneStatus(loaded, { type: 'guestCreated' }).load).toBe('pending')
    expect(foldPaneStatus(loaded, { type: 'guestDestroyed' }).load).toBe('pending')
  })

  it('is degraded, still attached, when its attachment will not carry the console', () => {
    const attached = foldPaneStatus(initialPaneStatus(), { type: 'attached' })
    const deaf = foldPaneStatus(attached, {
      type: 'consoleFailed',
      message: 'Runtime.enable: Runtime.enable refused'
    })
    expect(deaf).toEqual({
      ...attached,
      degraded: [{ cause: 'console', message: 'Runtime.enable: Runtime.enable refused' }]
    })
    // A new guest is a new attachment, and says nothing about the old one's console.
    expect(foldPaneStatus(deaf, { type: 'guestCreated' }).degraded).toEqual([])
  })

  it('is degraded with the reason when its attachment fails, and still has geometry of its own', () => {
    const failed = foldPaneStatus(initialPaneStatus(), {
      type: 'attachFailed',
      message: 'Debugger is already attached to the target'
    })
    expect(failed).toEqual({
      ...initialPaneStatus(),
      attachment: 'failed',
      degraded: [{ cause: 'attachment', message: 'Debugger is already attached to the target' }]
    })

    const checked = foldPaneStatus(failed, { type: 'geometryChecked', result: { ok: true } })
    expect(checked.geometry).toBe('ok')
    expect(checked.degraded).toEqual(failed.degraded)
  })

  it('stops being degraded by its attachment once a retry attaches, but keeps a geometry mismatch', () => {
    let status = foldPaneStatus(initialPaneStatus(), { type: 'attachFailed', message: 'refused' })
    status = foldPaneStatus(status, { type: 'geometryChecked', result: mismatch })
    status = foldPaneStatus(status, { type: 'attached' })

    expect(status.attachment).toBe('attached')
    expect(status.degraded).toEqual([
      { cause: 'geometry', message: 'drawn 390×150, declared 390×844 at this zoom' }
    ])
  })

  it('reports each cause once, however often it is observed', () => {
    let status = foldPaneStatus(initialPaneStatus(), { type: 'geometryChecked', result: mismatch })
    status = foldPaneStatus(status, {
      type: 'geometryChecked',
      result: { ok: false, message: 'drawn 390×100, declared 390×844 at this zoom' }
    })
    expect(status.degraded).toEqual([
      { cause: 'geometry', message: 'drawn 390×100, declared 390×844 at this zoom' }
    ])
  })

  it('clears a geometry mismatch when a later check passes', () => {
    let status = foldPaneStatus(initialPaneStatus(), { type: 'geometryChecked', result: mismatch })
    status = foldPaneStatus(status, { type: 'geometryChecked', result: { ok: true } })
    expect(status).toEqual({ ...initialPaneStatus(), geometry: 'ok' })
  })

  it('starts over when its guest is replaced, since nothing observed of the old one holds', () => {
    let status = foldPaneStatus(initialPaneStatus(), { type: 'attachFailed', message: 'refused' })
    status = foldPaneStatus(status, { type: 'geometryChecked', result: mismatch })
    expect(foldPaneStatus(status, { type: 'guestCreated' })).toEqual(initialPaneStatus())
    expect(foldPaneStatus(status, { type: 'guestDestroyed' })).toEqual(initialPaneStatus())
  })
})

describe('a pane status under emulation', () => {
  const allApplied: EmulationResult[] = [
    { capability: 'viewport', ok: true },
    { capability: 'userAgent', ok: true },
    { capability: 'touch', ok: true },
    { capability: 'colorScheme', ok: true }
  ]
  const schemeRefused: EmulationResult[] = [
    ...allApplied.slice(0, 3),
    { capability: 'colorScheme', ok: false, message: 'Invalid feature' }
  ]

  it('reads applied, capability by capability, once every override is accepted', () => {
    const status = foldPaneStatus(initialPaneStatus(), { type: 'emulated', results: allApplied })
    expect(status.emulation).toEqual({
      viewport: 'applied',
      userAgent: 'applied',
      touch: 'applied',
      colorScheme: 'applied'
    })
    expect(status.degraded).toEqual([])
  })

  it('degrades only the capability that was refused, with the reason, and keeps the rest applied', () => {
    const status = foldPaneStatus(initialPaneStatus(), { type: 'emulated', results: schemeRefused })
    expect(status.emulation).toEqual({
      viewport: 'applied',
      userAgent: 'applied',
      touch: 'applied',
      colorScheme: 'failed'
    })
    expect(status.degraded).toEqual([{ cause: 'colorScheme', message: 'Invalid feature' }])
    expect(describeDegradation(status.degraded[0])).toBe('colorScheme: Invalid feature')
  })

  it('recovers a capability a later application gets through', () => {
    let status = foldPaneStatus(initialPaneStatus(), { type: 'emulated', results: schemeRefused })
    status = foldPaneStatus(status, { type: 'emulated', results: allApplied })
    expect(status.emulation.colorScheme).toBe('applied')
    expect(status.degraded).toEqual([])
  })

  it('keeps an emulation failure alongside other causes', () => {
    let status = foldPaneStatus(initialPaneStatus(), {
      type: 'geometryChecked',
      result: { ok: false, message: 'drawn 390×150, declared 390×844 at this zoom' }
    })
    status = foldPaneStatus(status, { type: 'emulated', results: schemeRefused })
    expect(status.degraded.map((degradation) => degradation.cause)).toEqual([
      'geometry',
      'colorScheme'
    ])
  })

  it('forgets what was emulated when its guest is replaced', () => {
    const status = foldPaneStatus(initialPaneStatus(), { type: 'emulated', results: schemeRefused })
    expect(foldPaneStatus(status, { type: 'guestCreated' })).toEqual(initialPaneStatus())
  })
})

describe('reconcilePaneStatuses', () => {
  it('keeps what is known about surviving panes, starts new ones, and forgets removed ones', () => {
    const attached = foldPaneStatus(initialPaneStatus(), { type: 'attached' })
    const next = reconcilePaneStatuses({ a: attached, gone: attached }, ['a', 'b'])
    expect(next).toEqual({ a: attached, b: initialPaneStatus() })
  })
})

describe('the pane a guest is for', () => {
  const id = '0b7c9f64-1d2e-4c55-9a51-6f1d0f1b8e11'

  it('travels in the webpreferences attribute and is read back off the parsed preferences', () => {
    expect(paneWebPreferences(id)).toBe(`${PANE_PREFERENCE}=${id}`)
    expect(paneIdFromPreferences({ sandbox: true, [PANE_PREFERENCE]: id })).toBe(id)
  })

  it('is absent from a guest nobody asked for', () => {
    expect(paneIdFromPreferences({ sandbox: true })).toBeNull()
    expect(paneIdFromPreferences({ [PANE_PREFERENCE]: true })).toBeNull()
  })

  it('refuses an id the attribute syntax could not carry intact', () => {
    expect(() => paneWebPreferences('a,sandbox=no')).toThrow()
    expect(() => paneWebPreferences('a=b')).toThrow()
  })
})

describe('isPaneDimension', () => {
  it('accepts a whole number of CSS pixels inside the range a pane may be drawn at', () => {
    expect(isPaneDimension(PANE_DIMENSION_RANGE.min)).toBe(true)
    expect(isPaneDimension(390)).toBe(true)
    expect(isPaneDimension(PANE_DIMENSION_RANGE.max)).toBe(true)
  })

  it('refuses a fraction, a number outside the range, and anything that is not one', () => {
    expect(isPaneDimension(390.5)).toBe(false)
    expect(isPaneDimension(0)).toBe(false)
    expect(isPaneDimension(-390)).toBe(false)
    expect(isPaneDimension(PANE_DIMENSION_RANGE.max + 1)).toBe(false)
    expect(isPaneDimension(Number.NaN)).toBe(false)
    expect(isPaneDimension(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isPaneDimension('390')).toBe(false)
    expect(isPaneDimension(undefined)).toBe(false)
  })
})

describe('rotateSize', () => {
  it('swaps a pane\u2019s dimensions, and twice is where it started', () => {
    expect(rotateSize({ width: 390, height: 844 })).toEqual({ width: 844, height: 390 })
    expect(rotateSize(rotateSize({ width: 390, height: 844 }))).toEqual({
      width: 390,
      height: 844
    })
  })
})

describe('isPaneReady', () => {
  const loaded = foldPaneStatus(initialPaneStatus(), { type: 'loaded' })
  const checked = foldPaneStatus(loaded, { type: 'geometryChecked', result: { ok: true } })

  it('is ready once the page has loaded and the pane is drawn at its declared size', () => {
    expect(isPaneReady(checked)).toBe(true)
  })

  it('is not ready while the page is still loading', () => {
    const loading = foldPaneStatus(checked, { type: 'loading' })
    expect(isPaneReady(loading)).toBe(false)
  })

  it('is not ready when the page could not be loaded', () => {
    expect(isPaneReady(foldPaneStatus(checked, { type: 'loadFailed' }))).toBe(false)
  })

  it('is not ready for a pane that has loaded but is not the size it claims', () => {
    const mismatched = foldPaneStatus(checked, {
      type: 'geometryChecked',
      result: compareGeometry({ width: 390, height: 844 }, { width: 390, height: 150 })
    })
    expect(mismatched.load).toBe('loaded')
    expect(isPaneReady(mismatched)).toBe(false)
  })

  it('is not ready before the pane has been measured at all', () => {
    expect(isPaneReady(loaded)).toBe(false)
  })

  it('says nothing about emulation: a degraded pane that is loaded and drawn right is ready', () => {
    const degraded = foldPaneStatus(checked, { type: 'attachFailed', message: 'no debugger' })
    expect(degraded.degraded).toHaveLength(1)
    expect(isPaneReady(degraded)).toBe(true)
  })
})
