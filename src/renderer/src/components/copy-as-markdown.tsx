import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@renderer/components/ui/context-menu'
import { ClipboardCopyIcon } from 'lucide-react'
import { PacketProject } from '@renderer/lib/packet-project'
import { use } from 'react'
import {
  COPY_AS_MARKDOWN,
  copyPacket,
  type PacketOutcome,
  type PacketSource
} from '../../../shared/packet'

/**
 * "Copy as Markdown" (#117): a context menu on a console row, a finding or a pane header
 * that builds a **Packet** from it and copies it. The screenshot is `shot.take`'s, the route
 * `breakpoint shot` takes, so the path in the packet is a file it wrote ([ADR-0005]); the
 * clipboard is the window's own.
 *
 * The trigger lays out as its children do (`display: contents`), so wrapping a row or a
 * header changes nothing about how it is drawn.
 */
export function CopyAsMarkdown({
  source,
  onCopied,
  children
}: {
  /** What the packet is about, read when the item is chosen rather than when drawn. */
  source: () => PacketSource
  onCopied(outcome: PacketOutcome): void
  children: React.ReactNode
}): React.JSX.Element {
  const project = use(PacketProject)

  async function copy(): Promise<void> {
    if (!project) return
    onCopied(
      await copyPacket(
        { source: source(), project: project.name, url: project.startUrl, panes: project.panes },
        {
          shoot: (request) => window.breakpoint.invoke('shot.take', request),
          copy: (markdown) => navigator.clipboard.writeText(markdown)
        }
      )
    )
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger className="contents">{children}</ContextMenuTrigger>
      <ContextMenuContent data-testid="packet-menu">
        <ContextMenuItem
          disabled={!project}
          onClick={() => void copy()}
          data-testid="copy-as-markdown"
        >
          <ClipboardCopyIcon />
          {COPY_AS_MARKDOWN}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
