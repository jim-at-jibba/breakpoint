import { CopyAsMarkdown } from '@renderer/components/copy-as-markdown'
import { Button } from '@renderer/components/ui/button'
import { readHighlightDuration, showHighlights } from '@renderer/lib/highlight-store'
import { RefreshCwIcon } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import type { CheckResult, FindingGroup } from '../../../shared/layout-check'
import {
  describeGroup,
  emptyMessage,
  highlightTargets,
  type Highlight,
  type LayoutState
} from '../../../shared/layout-tab'
import { describeOutcome, type PacketOutcome } from '../../../shared/packet'
import { paneColorVar } from '../../../shared/pane-palette'
import type { Pane } from '../../../shared/project'

/**
 * The Layout tab (#114): the findings of the last check, grouped by finding, with a chip
 * per pane it shows in, in that pane's colour.
 *
 * Refresh is `layout.check`, the route `breakpoint check` takes, with the same params, so
 * what it lists is what `breakpoint check --json` prints for the same state. Nothing runs
 * a check by itself: not opening the tab, not a load, not a reload (#110, decision 13).
 *
 * Clicking a finding asks each pane where the element is now (`layout.locate`) and draws
 * the transient inspect highlight there, which goes away on its own. Its context menu copies
 * it as Markdown (#117): a **Packet** with its locator, each affected pane's box, the panes
 * it is not in, and the composite's path when it is in several.
 */
export function LayoutView({
  panes,
  state,
  onRefresh
}: {
  panes: readonly Pane[]
  state: LayoutState
  onRefresh: () => void
}): React.JSX.Element {
  const { result, running, error } = state
  const [selected, setSelected] = useState<string | null>(null)
  /** What the last Copy as Markdown came to. */
  const [copied, setCopied] = useState<PacketOutcome | null>(null)
  const selection = useRef(0)
  useLayoutEffect(() => {
    return () => {
      selection.current++
    }
  }, [])

  async function select(group: FindingGroup, key: string): Promise<void> {
    setSelected(key)
    const request = ++selection.current
    const highlights = await locateHighlights(group)
    if (selection.current === request) {
      showHighlights(highlights, readHighlightDuration(document.documentElement))
    }
  }
  const empty = emptyMessage(result)
  const notes = result?.panes.filter((pane) => pane.outcome !== 'checked') ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="layout-view">
      <div
        className="flex flex-none items-center gap-[var(--bp-space-3)] border-b border-[var(--bp-border)] px-[var(--bp-space-4)]"
        style={{ height: 'var(--bp-row)' }}
      >
        <Button
          size="xs"
          variant="ghost"
          onClick={onRefresh}
          disabled={running}
          data-testid="layout-refresh"
          title="Run the layout checks in every pane"
        >
          <RefreshCwIcon className={running ? 'animate-spin' : undefined} />
          {running ? 'Checking…' : 'Refresh'}
        </Button>
        {result && !running && (
          <span
            className="truncate text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-faint)]"
            data-testid="layout-summary"
          >
            {describeResult(result)}
          </span>
        )}
        {copied !== null && (
          <span
            role={copied.ok ? 'status' : 'alert'}
            className={`truncate text-[length:var(--bp-text-sm)] ${
              copied.ok ? 'text-[color:var(--bp-ink-faint)]' : 'text-[color:var(--bp-error)]'
            }`}
            data-testid="layout-copied"
          >
            {describeOutcome(copied)}
          </span>
        )}
        {error !== null && (
          <span
            role="alert"
            className="truncate text-[length:var(--bp-text-sm)] text-[color:var(--bp-error)]"
            data-testid="layout-error"
          >
            {error}
          </span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto" data-testid="layout-findings">
        {empty !== null && (
          <p
            className="px-[var(--bp-space-4)] py-[var(--bp-space-3)] text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-faint)]"
            data-testid="layout-empty"
          >
            {empty}
          </p>
        )}
        {result?.groups.map((group) => {
          const key = `${group.kind} ${group.panes[0]?.id ?? group.locator}`
          return (
            <CopyAsMarkdown
              key={key}
              source={() => ({ kind: 'finding', group, checked: result.panes })}
              onCopied={setCopied}
            >
              <GroupRow
                group={group}
                panes={panes}
                selected={selected === key}
                onSelect={() => void select(group, key)}
              />
            </CopyAsMarkdown>
          )
        })}
        {result !== null && result.truncated > 0 && (
          <p
            className="flex items-center px-[var(--bp-space-4)] text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-faint)]"
            style={{ height: 'var(--bp-row)' }}
            data-testid="layout-truncated"
          >
            {result.truncated} more not shown
          </p>
        )}
        {notes.map((pane) => (
          <p
            key={pane.pane}
            className="flex items-center gap-[var(--bp-space-3)] border-b border-[var(--bp-border)] px-[var(--bp-space-4)] text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-muted)]"
            style={{ minHeight: 'var(--bp-row)' }}
            data-testid="layout-pane-note"
            data-outcome={pane.outcome}
            data-pane={pane.pane}
          >
            <PaneChip pane={pane.pane} name={pane.name} panes={panes} />
            <span className="min-w-0 flex-1">
              {pane.outcome === 'skipped' ? 'Skipped' : 'Checked in part'}: {pane.reason}
            </span>
          </p>
        ))}
      </div>
    </div>
  )
}

function GroupRow({
  group,
  panes,
  selected,
  onSelect
}: {
  group: FindingGroup
  panes: readonly Pane[]
  selected: boolean
  onSelect: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`flex w-full items-center gap-[var(--bp-space-3)] border-b border-[var(--bp-border)] px-[var(--bp-space-4)] text-left text-[length:var(--bp-text-sm)] ${
        selected ? 'bg-[var(--bp-selected)]' : 'hover:bg-[var(--bp-hover)]'
      }`}
      style={{ minHeight: 'var(--bp-row)' }}
      title="Highlight it in each pane"
      data-testid="layout-finding"
      data-kind={group.kind}
      data-locator={group.locator}
      data-panes={group.panes.map((pane) => pane.pane).join(' ')}
    >
      <span
        className="w-[var(--bp-console-level-w)] flex-none text-center text-[length:var(--bp-text-micro)] text-[color:var(--bp-warn)]"
        aria-hidden
      >
        !
      </span>
      <span className="flex flex-none flex-wrap gap-[var(--bp-space-1)]">
        {group.panes.map((pane) => (
          <PaneChip
            key={pane.pane}
            pane={pane.pane}
            name={`${pane.name} ${pane.overflow}px`}
            panes={panes}
          />
        ))}
      </span>
      <span className="min-w-0 flex-1 truncate text-[color:var(--bp-ink)]">
        {describeGroup(group)}
      </span>
      {/* From the page, so shown as text and nothing else (§7.8). */}
      <span
        className="max-w-[50%] flex-none truncate font-mono text-[length:var(--bp-text-micro)] text-[color:var(--bp-ink-faint)]"
        title={group.locator}
      >
        {group.locator}
      </span>
    </button>
  )
}

/** A pane's chip, in the pane's palette colour: the one way a pane is coloured. */
function PaneChip({
  pane,
  name,
  panes
}: {
  pane: string
  name: string
  panes: readonly Pane[]
}): React.JSX.Element {
  const index = panes.findIndex((each) => each.id === pane)
  return (
    <span
      className="inline-flex h-[var(--bp-badge-h)] flex-none items-center rounded-[var(--bp-radius-xs)] px-[var(--bp-space-2)] font-mono text-[length:var(--bp-text-micro)] font-medium whitespace-nowrap text-[color:var(--bp-pane-ink)]"
      style={{ background: index < 0 ? 'var(--bp-border-strong)' : paneColorVar(index) }}
      data-testid="layout-pane-chip"
      data-pane={pane}
    >
      {name}
    </span>
  )
}

function describeResult(result: CheckResult): string {
  const checked = result.panes.filter((pane) => pane.outcome !== 'skipped').length
  const findings = `${result.findings} ${result.findings === 1 ? 'finding' : 'findings'}`
  return `${findings} in ${checked} ${checked === 1 ? 'pane' : 'panes'} checked`
}

/**
 * Asks each pane where the group's elements are now and draws the highlight there. A pane
 * that cannot say, or whose element is gone, draws nothing: a box from an earlier check
 * would be a highlight of where something used to be.
 */
async function locateHighlights(group: FindingGroup): Promise<Map<string, Highlight[]>> {
  const targets = highlightTargets(group)
  const found = await Promise.all(
    targets.map(async (target): Promise<[string, Highlight | null]> => {
      if ('box' in target) return [target.pane, { box: target.box, label: target.label }]
      try {
        const response = await window.breakpoint.invoke('layout.locate', {
          pane: target.pane,
          locator: target.locate
        })
        const box = response.ok ? response.data.box : null
        return [target.pane, box === null ? null : { box, label: target.label }]
      } catch {
        return [target.pane, null]
      }
    })
  )
  const panes = new Map<string, Highlight[]>()
  for (const [pane, each] of found) {
    if (each === null) continue
    panes.set(pane, [...(panes.get(pane) ?? []), each])
  }
  return panes
}
