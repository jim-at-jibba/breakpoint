import type { ScrollSyncState } from '../../../shared/scroll-sync'

/**
 * The prototype's Sync toggle, for scroll: on, scrolling one pane scrolls the others to the
 * same share of their height. The app's setting, not the project's, so it goes through
 * `app.setScrollSync` like a terminal would ([ADR-0005]) and is drawn from the snapshot.
 */
export function ScrollSyncToggle({
  scrollSync,
  onToggle
}: {
  scrollSync: ScrollSyncState
  onToggle: (enabled: boolean) => void
}): React.JSX.Element {
  const { enabled } = scrollSync
  return (
    <button
      type="button"
      data-testid="scroll-sync"
      aria-pressed={enabled}
      title={
        enabled
          ? 'Scroll sync on: panes scroll together'
          : 'Scroll sync off: panes scroll on their own'
      }
      onClick={() => onToggle(!enabled)}
      className="flex h-[var(--bp-row-md)] cursor-pointer items-center gap-[var(--bp-space-2)] rounded-[var(--bp-radius-sm)] border border-[color:var(--bp-border)] bg-[var(--bp-chrome-sunken)] px-[var(--bp-space-3)] text-[length:var(--bp-text-sm)] text-[color:var(--bp-ink-muted)] aria-pressed:border-[color:var(--bp-accent)] aria-pressed:bg-[var(--bp-accent-wash)] aria-pressed:text-[color:var(--bp-accent-ink)]"
    >
      <span aria-hidden>⇄</span>
      <span>Sync</span>
    </button>
  )
}
