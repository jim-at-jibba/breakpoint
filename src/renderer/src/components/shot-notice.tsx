import { useEffect, useState } from 'react'
import type { ShotNotice } from '../../../shared/shot'
import { parseCssTime } from '../lib/highlight-store'

/**
 * The toolbar's confirmation of an in-app screenshot (#116): "Copied · Reveal", or that it
 * failed and why. Drawn in the toolbar, on ground we own, never over a page.
 *
 * It renders the snapshot's shot notice rather than the reply to a click, because ⌘⇧S is a
 * menu accelerator that fires in the main process and the window never made that call
 * ([ADR-0016]). Each notice is shown for `--bp-dur-notice` and then gone; a notice the
 * window already held when it mounted is old news and is not shown again on a reload.
 */
export function ShotNoticeView({
  notice
}: {
  notice: ShotNotice | null
}): React.JSX.Element | null {
  const [seen, setSeen] = useState(() => notice?.id ?? 0)
  const [revealError, setRevealError] = useState<{ id: number; message: string } | null>(null)
  const showing = notice !== null && notice.id > seen

  useEffect(() => {
    if (!showing) return
    const id = notice.id
    const duration = readNoticeDuration(document.documentElement)
    const timer = setTimeout(() => setSeen(id), duration)
    return () => clearTimeout(timer)
  }, [showing, notice])

  if (!showing) return null

  if (notice.outcome === 'failed') {
    return (
      <span
        role="alert"
        data-testid="shot-notice"
        data-outcome="failed"
        title={notice.message}
        className="min-w-0 truncate text-[length:var(--bp-text-sm)] text-[color:var(--bp-error)]"
      >
        Screenshot failed: {notice.message}
      </span>
    )
  }

  const reveal = async (): Promise<void> => {
    try {
      const response = await window.breakpoint.invoke('shot.reveal', undefined)
      if (!response.ok) throw new Error(response.error.message)
      if (!response.data.revealed) {
        const message = response.data.path === null ? 'no screenshot to reveal' : 'file is gone'
        setRevealError({ id: notice.id, message })
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      setRevealError({ id: notice.id, message: `could not reveal: ${reason}` })
    }
  }

  return (
    <span
      role="status"
      data-testid="shot-notice"
      data-outcome="copied"
      title={notice.path}
      className="flex flex-none items-center gap-[var(--bp-space-2)] text-[length:var(--bp-text-sm)] whitespace-nowrap text-[color:var(--bp-ink-muted)]"
    >
      {revealError?.id === notice.id ? `Copied · ${revealError.message}` : 'Copied'}
      {revealError?.id !== notice.id && (
        <>
          <span aria-hidden>·</span>
          <button
            type="button"
            data-testid="shot-reveal"
            onClick={() => void reveal()}
            className="rounded-[var(--bp-radius-xs)] text-[color:var(--bp-accent-ink)] hover:underline"
          >
            Reveal
          </button>
        </>
      )}
    </span>
  )
}

/** How long a notice stays, read off `--bp-dur-notice` rather than written down here. */
function readNoticeDuration(element: Element): number {
  return parseCssTime(getComputedStyle(element).getPropertyValue('--bp-dur-notice'))
}
