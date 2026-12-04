/**
 * The layout checks (#111): what a **Finding** is, and the rules that turn what a pane's
 * page measured into findings. Two checks only (#110, decision 7): the page scrolling
 * sideways, and an element overflowing its clipping container or the viewport.
 *
 * The page is measured by `layout-detector.ts`, in an isolated world, and reports every
 * element that sticks out of what bounds it at all. Everything that decides whether that
 * is a bug is here, pure, so it is the same in every pane and testable without a page:
 *
 * - against the viewport only horizontal overflow counts; against an ancestor both axes
 *   count, and only an ancestor that clips. A scroll area is deliberate and never reported.
 * - an element is reported only when it overflows by more than `OVERFLOW_TOLERANCE_PX`, so
 *   sub-pixel rounding is not a bug.
 * - only the outermost offender is reported: one bug, one finding.
 * - a finding's identity is kind + pane + locator, hashed into an ID that survives runs.
 *   The hash is of the whole locator; only what is shown of it is cut.
 *
 * Skipping what is not on screen, `data-breakpoint-ignore` and the project's ignore list
 * are the detector's, because they need the page's DOM to decide.
 */

/** A box in CSS pixels, in the viewport's coordinates. */
export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface Viewport {
  width: number
  height: number
}

/** Which edges of what bounds an element count against it. */
export type Axes = 'x' | 'y' | 'both'

/**
 * One element the detector found sticking out of what bounds it, in document order.
 * `container` is null when what bounds it is the viewport, and then only `x` counts.
 */
export interface Candidate {
  /** The index of the nearest ancestor that is also a candidate, or null. */
  parent: number | null
  locator: string
  box: Box
  container: Box | null
  axes: Axes
  /**
   * True when the element is wholly past the viewport's scrolling edge yet widens the
   * document: in flow, not fixed or inside something fixed, and held to the viewport
   * (#131). Only ever an offender of a page overflow, never a finding of its own, so an
   * off-canvas drawer stays quiet (#110, decision 9). Absent otherwise.
   */
  offscreen?: true
}

/** What the detector answers with from one pane's page. */
export interface Measurement {
  viewport: Viewport
  /**
   * How wide the page scrolls: the document's scroll width, or the viewport's own when the
   * page hides its horizontal overflow. Wider than the viewport is a page that scrolls
   * sideways.
   */
  scrollWidth: number
  candidates: Candidate[]
  /** Ignore selectors the page could not parse. A config error rather than a finding. */
  invalidSelectors: string[]
  /**
   * Null when the detector walked the whole page. Otherwise it reached its limit of
   * candidates and stopped, after visiting `visited` elements: the candidates are from
   * that part of the page only, and the rest was not checked.
   */
  stoppedEarly: { visited: number } | null
}

/** Less than this is rounding, not overflow. */
export const OVERFLOW_TOLERANCE_PX = 1

/** How many of the widest offenders a page overflow names. */
export const PAGE_OFFENDERS = 3

/** The locator a page overflow is known by: the page itself. */
export const PAGE_LOCATOR = ':root'

/** How many groups `check` returns unless asked for all of them (#110, decision 15). */
export const FINDINGS_CAP = 20

/** How long one pane's page has to answer a check before it is skipped. */
export const CHECK_PANE_TIMEOUT_MS = 5_000

/**
 * The longest locator a finding shows. Past it what is shown is cut, ending in
 * `LOCATOR_CUT_MARKER` and flagged `locatorTruncated`; the identity is the whole locator.
 */
export const LOCATOR_DISPLAY_LENGTH = 200

/** What ends a locator that was cut for display. */
export const LOCATOR_CUT_MARKER = '…'

/**
 * The longest locator read from a page at all, which is untrusted (§7.8). Far past any
 * real CSS path; a longer one is cut to it before anything is hashed, so two locators
 * alike for their first 8,192 characters are one identity.
 */
export const MAX_LOCATOR_LENGTH = 8_192

export const FINDING_KINDS = ['page-overflow', 'element-overflow'] as const
export type FindingKind = (typeof FINDING_KINDS)[number]

/** A locator as output shows it: cut to `LOCATOR_DISPLAY_LENGTH`, and flagged when it was. */
export interface ShownLocator {
  locator: string
  /** Present, and true, only when `locator` was cut and ends in `LOCATOR_CUT_MARKER`. */
  locatorTruncated?: true
}

export interface Offender extends ShownLocator {
  /** CSS px past the viewport's right or left edge. */
  overflow: number
}

/**
 * One layout bug in one pane. Never a judgement of how bad it is: there are no severity
 * levels (#110, decision 11).
 */
export interface Finding extends ShownLocator {
  /** Stable across runs: `findingId(kind, pane, locator)`, of the whole locator. */
  id: string
  kind: FindingKind
  pane: string
  /**
   * Built from the page's own ids and classes, so untrusted text (§7.8). As shown: cut to
   * `LOCATOR_DISPLAY_LENGTH`, with `locatorTruncated` when it was.
   */
  locator: string
  /**
   * A hash of the whole locator, which is what groups a finding with the same element's in
   * other panes. Two locators shown alike because both were cut still group apart.
   */
  locatorKey: string
  box: Box
  /** CSS px by which it overflows, rounded. */
  overflow: number
  /** One line, for a person. */
  description: string
  /** For a page overflow, up to `PAGE_OFFENDERS` of the widest elements causing it. */
  offenders?: Offender[]
}

/**
 * How far `box` sticks out of `bounds` on the axes that count, in CSS px: the largest
 * distance past any one counted edge, and 0 when it is inside.
 *
 * Self-contained, because the detector carries it into the page as source.
 */
export function overflowPast(box: Box, bounds: Box, axes: Axes): number {
  let overflow = 0
  if (axes !== 'y') {
    const left = bounds.x - box.x
    const right = box.x + box.width - (bounds.x + bounds.width)
    overflow = Math.max(overflow, left, right)
  }
  if (axes !== 'x') {
    const top = bounds.y - box.y
    const bottom = box.y + box.height - (bounds.y + bounds.height)
    overflow = Math.max(overflow, top, bottom)
  }
  return overflow
}

/** The viewport as a box, which is what an element with no clipping ancestor is held to. */
export function viewportBox({ width, height }: Viewport): Box {
  return { x: 0, y: 0, width, height }
}

/** How far a candidate overflows what bounds it: the viewport horizontally, or its container. */
export function candidateOverflow(candidate: Candidate, viewport: Viewport): number {
  return candidate.container === null
    ? overflowPast(candidate.box, viewportBox(viewport), 'x')
    : overflowPast(candidate.box, candidate.container, candidate.axes)
}

/**
 * The offenders no other offender contains (#110, decision 10). `offends` says which
 * candidates are offenders; a candidate under one that is not is still outermost when
 * nothing above it offends, so the chain is followed to the top.
 */
export function outermost(
  candidates: readonly Candidate[],
  offends: (index: number) => boolean
): number[] {
  const kept: number[] = []
  candidates.forEach((_candidate, index) => {
    if (!offends(index)) return
    let parent = candidates[index].parent
    const seen = new Set<number>()
    while (parent !== null && !seen.has(parent)) {
      if (offends(parent)) return
      seen.add(parent)
      parent = candidates[parent]?.parent ?? null
    }
    kept.push(index)
  })
  return kept
}

/**
 * Every finding one pane's measurement shows. A page that scrolls sideways is one finding
 * naming its widest offenders, and those offenders are not reported again on their own.
 * An element held to the viewport is a finding of its own only when the page does not
 * scroll, which is content cut off by a page that hides its horizontal overflow.
 *
 * An `offscreen` candidate, wholly past the edge but widening the document, can be named
 * as an offender of a page overflow and is never a finding of its own (#131).
 */
export function findingsOf(pane: string, measurement: Measurement): Finding[] {
  const { viewport, candidates } = measurement
  const overflows = candidates.map((candidate) => candidateOverflow(candidate, viewport))
  const offends = (index: number): boolean => overflows[index] > OVERFLOW_TOLERANCE_PX
  const widening = outermost(candidates, offends)
  const kept = outermost(candidates, (index) => offends(index) && !candidates[index].offscreen)
  const pageOverflow = measurement.scrollWidth - viewport.width
  const scrolls = pageOverflow > OVERFLOW_TOLERANCE_PX
  const findings: Finding[] = []

  if (scrolls) {
    const offenders = widening
      .filter((index) => candidates[index].container === null)
      .sort((a, b) => overflows[b] - overflows[a])
      .slice(0, PAGE_OFFENDERS)
      .map((index) => ({
        ...showLocator(candidates[index].locator),
        overflow: px(overflows[index])
      }))
    findings.push(
      finding('page-overflow', pane, PAGE_LOCATOR, {
        box: { x: 0, y: 0, width: measurement.scrollWidth, height: viewport.height },
        overflow: px(pageOverflow),
        description: describePageOverflow(px(pageOverflow), viewport.width, offenders),
        offenders
      })
    )
  }

  for (const index of kept) {
    const candidate = candidates[index]
    if (candidate.container === null && scrolls) continue
    const overflow = px(overflows[index])
    const shown = showLocator(candidate.locator).locator
    findings.push(
      finding('element-overflow', pane, candidate.locator, {
        box: roundBox(candidate.box),
        overflow,
        description: `${shown} overflows ${candidate.container === null ? 'the viewport' : 'its clipping container'} by ${overflow}px`
      })
    )
  }
  // Two elements the page could only tell apart past `MAX_LOCATOR_LENGTH` would be one
  // identity twice; the first, the outermost in document order, stands for both.
  const ids = new Set<string>()
  return findings.filter((each) => !ids.has(each.id) && ids.add(each.id))
}

function finding(
  kind: FindingKind,
  pane: string,
  locator: string,
  rest: Omit<Finding, 'id' | 'kind' | 'pane' | 'locator' | 'locatorKey' | 'locatorTruncated'>
): Finding {
  return {
    id: findingId(kind, pane, locator),
    kind,
    pane,
    ...showLocator(locator),
    locatorKey: locatorKeyOf(locator),
    ...rest
  }
}

/**
 * A locator as output shows it: whole when it fits in `LOCATOR_DISPLAY_LENGTH`, else its
 * start and `LOCATOR_CUT_MARKER`, flagged `locatorTruncated` (§7.1). Never cuts a
 * surrogate pair in half. Only for showing: identity is always the whole locator.
 */
export function showLocator(locator: string): ShownLocator {
  if (locator.length <= LOCATOR_DISPLAY_LENGTH) return { locator }
  let end = LOCATOR_DISPLAY_LENGTH - LOCATOR_CUT_MARKER.length
  const last = locator.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return { locator: locator.slice(0, end) + LOCATOR_CUT_MARKER, locatorTruncated: true }
}

/**
 * Why a pane whose detector stopped early is `incomplete`: how far it got. Its findings
 * are still reported; what it did not reach was not checked.
 */
export function incompleteReason(measurement: Measurement): string | null {
  if (measurement.stoppedEarly === null) return null
  const { visited } = measurement.stoppedEarly
  const found = measurement.candidates.length
  return `the check stopped at its limit of ${found} overflowing elements, after ${visited} ${visited === 1 ? 'element' : 'elements'}; the rest of the page was not checked`
}

function describePageOverflow(overflow: number, width: number, offenders: Offender[]): string {
  const line = `the page scrolls sideways: ${overflow}px wider than the ${width}px viewport`
  if (offenders.length === 0) return line
  const widest = offenders.map((each) => `${each.locator} (${each.overflow}px)`).join(', ')
  return `${line}; widest: ${widest}`
}

function px(value: number): number {
  return Math.round(value)
}

function roundBox({ x, y, width, height }: Box): Box {
  return { x: px(x), y: px(y), width: px(width), height: px(height) }
}

/**
 * The locator an element is known by (#110, decision 12): its id, else its test id, else
 * the shortest unique CSS path. The detector passes an id or test id only when it is
 * unique in the page, because a locator that names two elements names neither. `escape`
 * is `CSS.escape` in the page.
 *
 * Self-contained, because the detector carries it into the page as source.
 */
export function chooseLocator(
  options: { id: string | null; testId: string | null; path: string },
  escape: (value: string) => string
): string {
  if (options.id) return '#' + escape(options.id)
  if (options.testId) return '[data-testid="' + escape(options.testId) + '"]'
  return options.path
}

/**
 * The shortest suffix of `segments` — the element's own selector, then each ancestor's —
 * that names only the element. `segments` runs from the element up to the root; the last
 * resort is the whole path, which is unique by construction.
 *
 * Self-contained, because the detector carries it into the page as source.
 */
export function shortestUniquePath(
  segments: readonly string[],
  isUnique: (selector: string) => boolean
): string {
  for (let length = 1; length <= segments.length; length += 1) {
    const selector = segments.slice(0, length).reverse().join(' > ')
    if (isUnique(selector)) return selector
  }
  return segments.slice().reverse().join(' > ')
}

/**
 * The stable ID of a finding: kind + pane + locator, hashed. The same bug in the same pane
 * keeps it across runs, and the same locator in another pane is another finding. Not a
 * secret, only a name: FNV-1a twice, with two offsets, for 64 bits without `crypto`.
 */
export function findingId(kind: FindingKind, pane: string, locator: string): string {
  return hash64(`${kind}\u0000${pane}\u0000${locator}`)
}

/** What groups findings of one element across panes: a hash of its whole locator. */
export function locatorKeyOf(locator: string): string {
  return hash64(locator)
}

function hash64(text: string): string {
  return `${fnv1a(text, 0x811c9dc5)}${fnv1a(text, 0x01000193 ^ 0x5bd1e995)}`
}

function fnv1a(text: string, offset: number): string {
  let hash = offset >>> 0
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** What one run changed for one pane, against that pane's previous run. */
export interface FindingDiff {
  found: Finding[]
  resolved: Finding[]
}

/**
 * The findings that are new since the previous run and the ones that are gone. Compared by
 * ID alone: a finding whose overflow moved by a few pixels is the same bug, not a new one.
 */
export function diffFindings(
  previous: readonly Finding[],
  current: readonly Finding[]
): FindingDiff {
  const before = new Set(previous.map((each) => each.id))
  const now = new Set(current.map((each) => each.id))
  return {
    found: current.filter((each) => !before.has(each.id)),
    resolved: previous.filter((each) => !now.has(each.id))
  }
}

// ---------------------------------------------------------------------------------------
// The route's payload
// ---------------------------------------------------------------------------------------

/** One pane's part in a group: how far it overflows there, and that pane's finding ID. */
export interface FindingInPane {
  pane: string
  /** The pane's name, for a reader who does not know its id. */
  name: string
  id: string
  overflow: number
  box: Box
  offenders?: Offender[]
}

/**
 * One bug across the panes that show it: kind + locator, with each pane and its px. The
 * locator is as shown, with `locatorTruncated` when it was cut.
 */
export interface FindingGroup extends ShownLocator {
  kind: FindingKind
  panes: FindingInPane[]
}

/**
 * A pane that was checked; checked only in part, with its findings from that part and why;
 * or skipped and why. Neither an incomplete nor a skipped pane is itself a finding, and
 * neither changes the exit code: only findings do (#110, decision 14).
 */
export type CheckedPane =
  | { pane: string; name: string; outcome: 'checked'; findings: number }
  | { pane: string; name: string; outcome: 'incomplete'; findings: number; reason: string }
  | { pane: string; name: string; outcome: 'skipped'; reason: string }

export interface CheckResult {
  /** The log's position after this run's entries, for `changes --since`. */
  cursor: number
  /** How many findings there are in all, across every pane: what decides the exit code. */
  findings: number
  /** Grouped by kind + locator, page overflow first, then the largest overflow first. */
  groups: FindingGroup[]
  /** How many groups were left out by the cap. 0 when none were. */
  truncated: number
  panes: CheckedPane[]
}

/**
 * Groups findings by kind + locator, keeping the project's pane order inside each group,
 * and caps the groups at `cap` (null for no cap) with the rest counted in `truncated`.
 */
export function groupFindings(
  findings: readonly Finding[],
  paneOrder: readonly { id: string; name: string }[],
  cap: number | null
): { groups: FindingGroup[]; truncated: number } {
  const order = new Map(paneOrder.map((pane, index) => [pane.id, index]))
  const names = new Map(paneOrder.map((pane) => [pane.id, pane.name]))
  const groups = new Map<string, FindingGroup>()
  for (const each of findings) {
    const key = `${each.kind}\u0000${each.locatorKey}`
    let group = groups.get(key)
    if (!group) {
      group = {
        kind: each.kind,
        locator: each.locator,
        ...(each.locatorTruncated ? { locatorTruncated: true as const } : {}),
        panes: []
      }
      groups.set(key, group)
    }
    group.panes.push({
      pane: each.pane,
      name: names.get(each.pane) ?? each.pane,
      id: each.id,
      overflow: each.overflow,
      box: each.box,
      ...(each.offenders ? { offenders: each.offenders } : {})
    })
  }
  const largest = (group: FindingGroup): number =>
    Math.max(...group.panes.map((pane) => pane.overflow))
  const sorted = [...groups.values()]
    .map((group) => ({
      ...group,
      panes: group.panes.sort(
        (a, b) => (order.get(a.pane) ?? Infinity) - (order.get(b.pane) ?? Infinity)
      )
    }))
    .sort(
      (a, b) =>
        FINDING_KINDS.indexOf(a.kind) - FINDING_KINDS.indexOf(b.kind) || largest(b) - largest(a)
    )
  if (cap === null || sorted.length <= cap) return { groups: sorted, truncated: 0 }
  return { groups: sorted.slice(0, cap), truncated: sorted.length - cap }
}

/**
 * Whether a value is a measurement the detector could have made. The page shares the DOM
 * the detector reads, so what comes back is checked before anything is built from it.
 */
export function readMeasurement(value: unknown): Measurement | null {
  if (typeof value !== 'object' || value === null) return null
  const { viewport, scrollWidth, candidates, invalidSelectors, stoppedEarly } = value as Record<
    string,
    unknown
  >
  if (!isSize(viewport) || !isFiniteNumber(scrollWidth)) return null
  if (stoppedEarly !== null && !isStop(stoppedEarly)) return null
  if (!Array.isArray(candidates) || !Array.isArray(invalidSelectors)) return null
  if (!invalidSelectors.every((each) => typeof each === 'string')) return null
  const read: Candidate[] = []
  for (const [index, raw] of candidates.entries()) {
    if (typeof raw !== 'object' || raw === null) return null
    const { parent, locator, box, container, axes, offscreen } = raw as Record<string, unknown>
    if (parent !== null && !(Number.isInteger(parent) && (parent as number) < index)) return null
    if (typeof locator !== 'string' || locator.length === 0) return null
    if (!isBox(box) || (container !== null && !isBox(container))) return null
    if (axes !== 'x' && axes !== 'y' && axes !== 'both') return null
    if (offscreen !== undefined && offscreen !== true) return null
    if (offscreen === true && container !== null) return null
    read.push({
      parent: parent as number | null,
      locator: locator.slice(0, MAX_LOCATOR_LENGTH),
      box,
      container: container as Box | null,
      axes,
      ...(offscreen === true ? { offscreen: true as const } : {})
    })
  }
  return {
    viewport,
    scrollWidth,
    candidates: read,
    invalidSelectors: invalidSelectors as string[],
    stoppedEarly: stoppedEarly === null ? null : { visited: stoppedEarly.visited }
  }
}

function isStop(value: unknown): value is { visited: number } {
  if (typeof value !== 'object' || value === null) return false
  const { visited } = value as Record<string, unknown>
  return Number.isInteger(visited) && (visited as number) >= 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isSize(value: unknown): value is Viewport {
  if (typeof value !== 'object' || value === null) return false
  const { width, height } = value as Record<string, unknown>
  return isFiniteNumber(width) && isFiniteNumber(height)
}

function isBox(value: unknown): value is Box {
  if (!isSize(value)) return false
  const { x, y } = value as unknown as Record<string, unknown>
  return isFiniteNumber(x) && isFiniteNumber(y)
}

/** A box read from a page, or null when what came back is not one. */
export function readBox(value: unknown): Box | null {
  if (!isBox(value)) return null
  const { x, y, width, height } = value
  return { x, y, width, height }
}
