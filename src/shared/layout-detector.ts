import {
  chooseLocator,
  OVERFLOW_TOLERANCE_PX,
  overflowPast,
  shortestUniquePath,
  type Axes,
  type Box,
  type Candidate,
  type Measurement
} from './layout-check'

/**
 * The script the layout checks run in a pane's page (#111). It runs in an isolated world,
 * never the page's own, and adds nothing to the page: it reads the DOM and computed styles
 * and answers with a `Measurement` by value (§8.8).
 *
 * It reports every element that sticks out of what bounds it at all, and decides only what
 * needs the DOM to decide: what bounds an element, what is not on screen, and what is
 * ignored. Whether a candidate is a bug is `findingsOf`'s, in `layout-check.ts`.
 *
 * - What bounds an element is its nearest ancestor that clips — `overflow: hidden | clip`,
 *   on the axes that clip — or the viewport, horizontally. A fixed element is bound by the
 *   viewport, and an absolutely positioned one by the ancestors of its containing block.
 *   Inside a `scroll` or `auto` ancestor nothing is reported: a scroll area is deliberate.
 *   `html` and `body` never bound anything: their overflow is the viewport's.
 * - `display: none` skips the element and everything in it; `visibility: hidden`, a zero
 *   size, or no overlap with the page skips the element alone. The one exception is an
 *   element wholly past the edge the page scrolls towards — the right, or the left in a
 *   right-to-left page — that is held to the viewport and neither fixed nor inside
 *   something fixed: it widens the document, so it is reported `offscreen`, to be named
 *   as an offender of the page overflow and nothing more (#131).
 * - A page whose `html`, or `body` where `html`'s overflow is visible, hides horizontal
 *   overflow does not scroll sideways, so its scroll width is reported as the viewport's.
 *   What it cuts off is an element overflowing the viewport instead.
 * - `data-breakpoint-ignore`, and the project's `layout.ignore` selectors, skip the element
 *   and everything in it.
 *
 * The helpers it shares with the pure module are passed in as source, so each rule is
 * written once. Each is self-contained for that reason.
 */

/**
 * The most candidates one page reports. Past it a page is more overflow than layout, and
 * the detector stops and says how far it got, so the pane is `incomplete` rather than a pass.
 */
export const MAX_CANDIDATES = 1_000

/** The isolated world the detector runs in, named so it is recognisable in DevTools. */
export const LAYOUT_WORLD = '__breakpoint_layout'

interface DetectorInput {
  ignore: readonly string[]
  maxCandidates: number
  tolerance: number
}

/** What bounds descendants outside scroll areas: the viewport (null) or a clipping box. */
type Bound = { box: Box; axes: Axes } | null

/** Runs in the page. Refers to nothing outside itself and its parameters. */
function detect(
  input: DetectorInput,
  choose: typeof chooseLocator,
  shortest: typeof shortestUniquePath,
  past: typeof overflowPast
): Measurement {
  const doc = document
  const root = doc.documentElement
  const viewport = { width: root.clientWidth, height: root.clientHeight }
  const scrollTop = window.scrollY
  const pageHeight = Math.max(root.scrollHeight, viewport.height)
  const invalidSelectors: string[] = []
  const ignore: string[] = []
  for (const selector of input.ignore) {
    try {
      doc.querySelector(selector)
      ignore.push(selector)
    } catch {
      invalidSelectors.push(selector)
    }
  }
  const ignored = (element: Element): boolean =>
    element.hasAttribute('data-breakpoint-ignore') ||
    ignore.some((selector) => element.matches(selector))
  const unique = (selector: string): boolean => {
    try {
      return doc.querySelectorAll(selector).length === 1
    } catch {
      return false
    }
  }
  const segment = (element: Element): string => {
    let base = element.localName
    for (const name of Array.from(element.classList).slice(0, 2)) base += '.' + CSS.escape(name)
    const parent = element.parentElement
    if (!parent) return base
    const alike = Array.from(parent.children).filter(
      (sibling) => sibling.localName === element.localName
    )
    if (alike.length > 1 && parent.querySelectorAll(':scope > ' + base).length > 1) {
      base += ':nth-of-type(' + (alike.indexOf(element) + 1) + ')'
    }
    return base
  }
  const locate = (element: Element): string => {
    const id = element.id && unique('#' + CSS.escape(element.id)) ? element.id : null
    const raw = element.getAttribute('data-testid')
    const testId = raw && unique('[data-testid="' + CSS.escape(raw) + '"]') ? raw : null
    if (id || testId) return choose({ id, testId, path: '' }, CSS.escape)
    const segments: string[] = []
    for (let at: Element | null = element; at && at !== root; at = at.parentElement) {
      segments.push(segment(at))
    }
    return choose({ id: null, testId: null, path: shortest(segments, unique) }, CSS.escape)
  }
  const clipOf = (element: Element, style: CSSStyleDeclaration): Bound | 'scroll' | undefined => {
    if (element === root || element === doc.body) return undefined
    const clips = (value: string): boolean => value === 'hidden' || value === 'clip'
    const scrolls = (value: string): boolean => value === 'scroll' || value === 'auto'
    if (scrolls(style.overflowX) || scrolls(style.overflowY)) return 'scroll'
    const x = clips(style.overflowX)
    const y = clips(style.overflowY)
    if (!x && !y) return undefined
    const rect = element.getBoundingClientRect()
    const box = {
      x: rect.x + element.clientLeft,
      y: rect.y + element.clientTop,
      width: element.clientWidth,
      height: element.clientHeight
    }
    return { box, axes: x && y ? 'both' : x ? 'x' : 'y' }
  }

  const candidates: Candidate[] = []
  interface Visit {
    element: Element
    /** What bounds an element in flow, and what bounds an absolutely positioned one. */
    flow: Bound
    absolute: Bound
    parent: number | null
    canWiden: boolean
  }
  const rootStyle = getComputedStyle(root)
  const rtl = rootStyle.direction === 'rtl'
  // The viewport takes body's overflow only when the root's is visible.
  const viewportX =
    rootStyle.overflowX === 'visible' && doc.body
      ? getComputedStyle(doc.body).overflowX
      : rootStyle.overflowX
  const scrollWidth =
    viewportX === 'hidden' || viewportX === 'clip' ? viewport.width : root.scrollWidth
  const pageOverflows = scrollWidth - viewport.width > input.tolerance
  const stack: Visit[] = [
    { element: root, flow: null, absolute: null, parent: null, canWiden: pageOverflows }
  ]
  let visited = 0
  while (stack.length > 0 && candidates.length < input.maxCandidates) {
    const { element, flow, absolute, parent, canWiden } = stack.pop()!
    visited += 1
    if (ignored(element)) continue
    const style = getComputedStyle(element)
    if (style.display === 'none') continue
    const position = style.position
    const bound: Bound = position === 'fixed' ? null : position === 'absolute' ? absolute : flow
    let nearest = parent
    const canWidenPage = canWiden && position !== 'fixed'
    const rect = element.getBoundingClientRect()
    const drawn =
      style.display !== 'contents' &&
      style.visibility !== 'hidden' &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > -scrollTop &&
      rect.top < pageHeight - scrollTop
    const across = rect.right > 0 && rect.left < viewport.width
    // Wholly past the edge the document scrolls towards, and able to widen it.
    const offscreen =
      canWidenPage &&
      !across &&
      bound === null &&
      (rtl ? rect.right <= 0 : rect.left >= viewport.width)
    if (drawn && (across || offscreen) && element !== root && element !== doc.body) {
      const box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      const overflow =
        bound === null
          ? past(box, { x: 0, y: 0, width: viewport.width, height: viewport.height }, 'x')
          : past(box, bound.box, bound.axes)
      if (overflow > 0.5) {
        candidates.push({
          parent,
          locator: locate(element),
          box,
          container: bound === null ? null : bound.box,
          axes: bound === null ? 'x' : bound.axes,
          ...(offscreen ? { offscreen: true as const } : {})
        })
        nearest = candidates.length - 1
      }
    }
    const own = clipOf(element, style)
    if (own === 'scroll') continue
    const childFlow = own === undefined ? bound : own
    const contains = position !== 'static' || style.transform !== 'none'
    // An absolutely positioned descendant escapes every box between it and its containing
    // block, so a clip that is not one passes it by.
    const childAbsolute = contains ? childFlow : absolute
    const children = Array.from(element.children)
    const childrenCanWiden = canWidenPage && !/\b(paint|strict|content)\b/.test(style.contain)
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({
        element: children[index],
        flow: childFlow,
        absolute: childAbsolute,
        parent: nearest,
        canWiden: childrenCanWiden
      })
    }
  }
  // Anything left to visit is what the limit kept the detector from checking.
  const stoppedEarly = stack.length > 0 ? { visited } : null
  return { viewport, scrollWidth, candidates, invalidSelectors, stoppedEarly }
}

/**
 * The expression a pane's isolated world evaluates: the detector, called with the
 * project's ignore list and the helpers it shares with the pure module.
 */
export function detectorExpression(ignore: readonly string[]): string {
  const input: DetectorInput = {
    ignore,
    maxCandidates: MAX_CANDIDATES,
    tolerance: OVERFLOW_TOLERANCE_PX
  }
  return `(${detect.toString()})(${JSON.stringify(input)}, ${chooseLocator.toString()}, ${shortestUniquePath.toString()}, ${overflowPast.toString()})`
}

/**
 * Runs in the page: where the one element `locator` names is now, in the viewport's
 * coordinates, or null when it names nothing, more than one thing, or something not drawn.
 * A selector the page cannot parse names nothing. Refers to nothing outside itself.
 */
function locate(locator: string): Box | null {
  let found: NodeListOf<Element>
  try {
    found = document.querySelectorAll(locator)
  } catch {
    return null
  }
  if (found.length !== 1) return null
  const rect = found[0].getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

/**
 * The expression `layout.locate` evaluates in a pane's isolated world: where the element a
 * finding names is now, which is what the Layout tab's highlight is drawn at (#114). The
 * locator came from the page, so it travels as JSON and never as source.
 */
export function locateExpression(locator: string): string {
  return `(${locate.toString()})(${JSON.stringify(locator)})`
}
