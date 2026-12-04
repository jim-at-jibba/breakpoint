/**
 * The Layout tab (#114): what it shows of a check's result, and where clicking a finding
 * draws the transient inspect highlight. Pure, so it is the same rule whichever pane it is
 * drawn over and testable without a window.
 */

import type { Box, CheckResult, FindingGroup } from './layout-check'
import { PAGE_LOCATOR } from './layout-check'

/**
 * One thing to highlight in one pane: an element to find where it is now, by its locator,
 * or a box to draw as the check measured it. A locator is located rather than trusted to
 * the check's box, because the page may have scrolled since; a box is used only where
 * nothing can be located, which is a locator cut for display.
 */
export type HighlightTarget =
  { pane: string; locate: string; label: string } | { pane: string; box: Box; label: string }

/**
 * Where clicking a group draws its highlight, in every pane it shows in. An element
 * overflow is that element. A page overflow is the widest elements causing it, which are
 * what there is to fix; with none of them to name, it is the page's own box.
 */
export function highlightTargets(group: FindingGroup): HighlightTarget[] {
  return group.panes.flatMap((pane): HighlightTarget[] => {
    if (group.kind === 'page-overflow') {
      const offenders = (pane.offenders ?? []).filter((each) => !each.locatorTruncated)
      if (offenders.length > 0) {
        return offenders.map((each) => ({
          pane: pane.pane,
          locate: each.locator,
          label: each.locator
        }))
      }
      return [{ pane: pane.pane, box: pane.box, label: PAGE_LOCATOR }]
    }
    if (group.locatorTruncated) return [{ pane: pane.pane, box: pane.box, label: group.locator }]
    return [{ pane: pane.pane, locate: group.locator, label: group.locator }]
  })
}

/** A box ready to draw, in one pane's CSS pixels. */
export interface Highlight {
  box: Box
  label: string
}

/** The count the tab's badge shows: every finding in every pane, as `check` counts them. */
export function layoutCount(result: CheckResult | null): number | null {
  return result === null ? null : result.findings
}

/** What a group says in one line, for a person: what kind of bug, and how far at most. */
export function describeGroup(group: FindingGroup): string {
  const most = Math.max(...group.panes.map((pane) => pane.overflow))
  return group.kind === 'page-overflow'
    ? `Page scrolls sideways by up to ${most}px`
    : `Overflows by up to ${most}px`
}

/**
 * What the tab says when it has no group to list: not checked yet, or checked and clean.
 * Null when there are groups to show.
 */
export function emptyMessage(result: CheckResult | null): string | null {
  if (result === null) return 'Not checked yet. Refresh to run the layout checks in every pane.'
  if (result.groups.length > 0) return null
  const checked = result.panes.filter((pane) => pane.outcome !== 'skipped').length
  if (checked === 0) return 'No pane could be checked.'
  return `No findings in ${checked} ${checked === 1 ? 'pane' : 'panes'}.`
}

/** What the Layout tab holds between renders: the last check it ran, and how that went. */
export interface LayoutState {
  result: CheckResult | null
  running: boolean
  error: string | null
}

export const INITIAL_LAYOUT: LayoutState = { result: null, running: false, error: null }
