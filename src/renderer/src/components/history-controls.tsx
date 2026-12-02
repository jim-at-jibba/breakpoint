import { Button } from '@renderer/components/ui/button'
import { ArrowLeftIcon, ArrowRightIcon, RotateCwIcon } from 'lucide-react'
import type { PaneStatus, Step } from '../../../shared/panes'
import type { Project } from '../../../shared/project'

/**
 * Back, forward and reload, beside the address bar, and like it acting on every pane at
 * once. Each pane takes one step through its own history: there is no project history,
 * so back is offered while any pane has somewhere to go back to, and a pane with nowhere
 * stays where it is while the others move.
 *
 * Shift-click reloads hard, bypassing the cache, as it does in a browser. Every button is
 * a route ([ADR-0005]) and none is held to the allowed origins: the developer is never
 * bound by them ([ADR-0013]).
 */
export function HistoryControls({
  project,
  panes,
  onStep
}: {
  project: Project | null
  panes: Readonly<Record<string, PaneStatus>>
  onStep(step: Step): void
}): React.JSX.Element {
  const statuses = (project?.panes ?? []).map((pane) => panes[pane.id]).filter(Boolean)
  const canGoBack = statuses.some((status) => status.history.back)
  const canGoForward = statuses.some((status) => status.history.forward)
  const canReload = (project?.panes.length ?? 0) > 0

  return (
    <div className="flex flex-none items-center gap-[var(--bp-space-2)]" data-testid="history">
      <Button
        size="icon-sm"
        variant="outline"
        title="Back, in every pane"
        aria-label="Back"
        data-testid="history-back"
        disabled={!canGoBack}
        onClick={() => onStep('back')}
      >
        <ArrowLeftIcon />
      </Button>
      <Button
        size="icon-sm"
        variant="outline"
        title="Forward, in every pane"
        aria-label="Forward"
        data-testid="history-forward"
        disabled={!canGoForward}
        onClick={() => onStep('forward')}
      >
        <ArrowRightIcon />
      </Button>
      <Button
        size="icon-sm"
        variant="outline"
        title="Reload every pane (Shift-click: hard reload, bypassing the cache)"
        aria-label="Reload"
        data-testid="history-reload"
        disabled={!canReload}
        onClick={(event) => onStep(event.shiftKey ? 'hardReload' : 'reload')}
      >
        <RotateCwIcon />
      </Button>
    </div>
  )
}
