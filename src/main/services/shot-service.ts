import { dirname } from 'node:path'
import type { NativeImage } from 'electron'
import type { Pane, Project } from '../../shared/project'
import {
  defaultShotPath,
  isInside,
  type ShotNotice,
  type ShotOutcome,
  type ShotPane,
  type ShotRequest,
  type ShotResult,
  type ShotRevealed
} from '../../shared/shot'
import type { AppTheme } from '../../shared/theme'
import {
  CANVAS_RGB,
  canvasScheme,
  capturePane,
  type CanvasFacts,
  type CaptureSource
} from '../capture'
import {
  COMPOSITE_MAX_DEFAULT,
  compositeLayout,
  drawComposite,
  flatten,
  type Raster
} from '../composite'
import type { Rgb } from '../../shared/pane-palette'
import { RouteError } from '../route-error'

/**
 * `shot.take`: one pane's screenshot, or the composite of every pane, written to a PNG
 * (#113). The capture is ADR-0031's: each pane's guest captures its own surface, scaled to
 * its CSS viewport. The composite is `compositeLayout`'s arithmetic drawn by
 * `drawComposite`.
 *
 * The in-app screenshot (#116) is the same `take` with `clipboard`: the same file, then the
 * PNG on the clipboard and a notice the toolbar confirms. A failure is announced as well as
 * thrown, because ⌘⇧S fires in the main process and its caller has no window to tell.
 * `reveal` shows the last copied file in the OS file manager, and only that file, so the
 * route cannot be pointed at an arbitrary path.
 *
 * Every capture is flattened onto the page's canvas before it is written or composited
 * (#130): where a page paints no background, `capturePage()` leaves it transparent, which
 * a PNG shows see-through and the composite black, where the pane on screen shows the
 * canvas. Both a single pane and the composite are encoded from the flattened raster, so
 * every PNG this writes is opaque.
 *
 * Nothing is written to the event log: a screenshot is not a change (#110 decision 6).
 *
 * A pane that cannot be captured whole is refused, never stretched and never left out of a
 * composite. Its surface is only the whole pane while the pane is wholly in the window
 * ([ADR-0031]), and moving the developer's canvas to bring it there would be a screenshot
 * changing what they are looking at. So the refusal says why and what fixes it: Fit draws
 * every pane whole.
 */

/** A pane's guest, and the scale of the display its host window is on. */
export interface ShotGuest extends CaptureSource {
  /** The host renderer's devicePixelRatio, never the pane's emulated DPR. */
  displayScale(): Promise<number>
  /** What the page says about its `color-scheme`, so its canvas colour can be resolved. */
  canvasFacts(): Promise<CanvasFacts>
}

/** A pane's capture, and the canvas colour it is flattened onto. */
interface Captured {
  image: NativeImage
  canvas: Rgb
}

export interface ShotDependencies {
  project(): Project | null
  guestOf(pane: string): ShotGuest | undefined
  theme(): AppTheme
  tmpdir(): string
  now(): Date
  /** A BGRA raster as a PNG. */
  encode(raster: Raster): Buffer
  /** Writes the file, making its directory, readable by its owner alone. */
  write(path: string, data: Buffer, defaultRepo?: string | null): Promise<void>
  /** Puts a PNG on the system clipboard as an image. */
  copy(png: Buffer): Promise<void>
  /** Announces an in-app screenshot's outcome as the snapshot's shot notice. */
  announce(outcome: ShotOutcome): void
  /** The last notice announced, or null. */
  notice(): ShotNotice | null
  /** Shows the file in the OS file manager; false when it is no longer there. */
  reveal(path: string): Promise<boolean>
}

export interface Shot {
  result: ShotResult
  png: Buffer
}

interface Refusal {
  pane: string
  name: string
  reason: string
}

export class ShotService {
  constructor(private readonly dependencies: ShotDependencies) {}

  async take(request: ShotRequest = {}): Promise<Shot> {
    if (!request.clipboard) return this.capture(request)
    const target = request.pane ?? 'all'
    let shot: Shot | undefined
    try {
      shot = await this.capture(request)
      await this.dependencies.copy(shot.png)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (shot) {
        const failure = `saved ${shot.result.path}, but could not copy it to the clipboard: ${message}`
        this.dependencies.announce({ outcome: 'failed', target, message: failure })
        throw new RouteError('SHOT_FAILED', failure, { path: shot.result.path })
      }
      this.dependencies.announce({ outcome: 'failed', target, message })
      throw error
    }
    this.dependencies.announce({ outcome: 'copied', path: shot.result.path, target })
    return shot
  }

  /** The last copied screenshot, in the OS file manager. */
  async reveal(): Promise<ShotRevealed> {
    const notice = this.dependencies.notice()
    // Only while the toolbar is offering it: a failure since has replaced the copy there.
    if (notice?.outcome !== 'copied') return { revealed: false, path: null }
    return { revealed: await this.dependencies.reveal(notice.path), path: notice.path }
  }

  private async capture(request: ShotRequest): Promise<Shot> {
    const project = this.dependencies.project()
    if (!project)
      throw new RouteError('PROJECT_NOT_OPEN', 'no project is open, so there is nothing to capture')
    const panes = request.pane === undefined ? project.panes : [this.paneOf(project, request.pane)]
    if (panes.length === 0) {
      throw new RouteError('SHOT_FAILED', `${project.name} has no panes to capture`)
    }
    const target = request.pane ?? 'all'
    const path = this.pathFor(project, target, request.path)

    const { png, width, height, scale } =
      request.pane === undefined
        ? await this.composite(panes, request.max ?? COMPOSITE_MAX_DEFAULT)
        : this.single(panes[0], (await this.captureAll(panes))[0], request.max)

    try {
      await this.dependencies.write(
        path,
        png,
        request.path === undefined ? project.repoPath : undefined
      )
    } catch (error) {
      throw new RouteError(
        'SHOT_FAILED',
        `could not write ${path}: ${error instanceof Error ? error.message : String(error)}`,
        { path }
      )
    }

    return {
      result: { path, target, width, height, scale, panes: panes.map(describe) },
      png
    }
  }

  private paneOf(project: Project, id: string): Pane {
    const pane = project.panes.find((candidate) => candidate.id === id)
    if (!pane) throw new RouteError('PANE_NOT_FOUND', `no pane ${id} in the open project`)
    return pane
  }

  /**
   * The path given, or the temp directory's. The default is checked against the repo as
   * well as chosen outside it: a `TMPDIR` pointed into the repo would otherwise put
   * screenshots in the developer's working tree.
   */
  private pathFor(project: Project, target: string, given: string | undefined): string {
    if (given !== undefined) return given
    const path = defaultShotPath(
      this.dependencies.tmpdir(),
      project.name,
      target,
      this.dependencies.now()
    )
    if (project.repoPath !== null && isInside(project.repoPath, path)) {
      throw new RouteError(
        'SHOT_FAILED',
        `the temp directory ${dirname(path)} is inside the project's repo, and a screenshot is never written there unasked: pass a path`,
        { path }
      )
    }
    return path
  }

  /** Every pane at once, or a refusal naming every pane that could not be. */
  private async captureAll(panes: readonly Pane[]): Promise<Captured[]> {
    const outcomes = await Promise.allSettled(panes.map((pane) => this.captureOne(pane)))
    const images: Captured[] = []
    const refusals: Refusal[] = []
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === 'rejected') {
        const error: unknown = outcome.reason
        const { id, name } = panes[index]
        refusals.push({
          pane: id,
          name,
          reason: error instanceof Error ? error.message : String(error)
        })
      } else if ('reason' in outcome.value) refusals.push(outcome.value)
      else images.push(outcome.value)
    }
    if (refusals.length > 0) {
      throw new RouteError(
        'SHOT_FAILED',
        `could not capture ${refusals.map((refusal) => `${refusal.name}: ${refusal.reason}`).join('; ')}`,
        { panes: refusals }
      )
    }
    return images
  }

  private async captureOne(pane: Pane): Promise<Captured | Refusal> {
    const refuse = (reason: string): Refusal => ({ pane: pane.id, name: pane.name, reason })
    const guest = this.dependencies.guestOf(pane.id)
    if (!guest) return refuse('it has no page to capture')
    const viewport = { width: pane.width, height: pane.height }
    const captured = await capturePane(guest, viewport, await guest.displayScale())
    if (captured.ok) return { image: captured.image, canvas: await canvasOf(guest) }
    const { width, height } = captured.surface
    return refuse(
      `it is not drawn whole in the window (its surface was ${width}×${height}); show the window and zoom to Fit`
    )
  }

  private single(
    pane: Pane,
    { image, canvas }: Captured,
    max: number | undefined
  ): { png: Buffer; width: number; height: number; scale: number } {
    const scale = max === undefined ? 1 : Math.min(1, max / Math.max(pane.width, pane.height))
    const width = scale === 1 ? pane.width : Math.max(1, Math.floor(pane.width * scale))
    const height = scale === 1 ? pane.height : Math.max(1, Math.floor(pane.height * scale))
    const png = this.dependencies.encode(flatten(rasterOf(image, { width, height }), canvas))
    return { png, width, height, scale }
  }

  private async composite(
    panes: readonly Pane[],
    max: number
  ): Promise<{ png: Buffer; width: number; height: number; scale: number }> {
    const layout = compositeLayout(panes, max)
    if (layout.width > max || layout.height > max) {
      throw new RouteError(
        'SHOT_FAILED',
        `cannot fit ${panes.length} panes within ${max} px; increase --max or capture fewer panes`
      )
    }
    const images = await this.captureAll(panes)
    const rasters = layout.panes.map(({ image: box }, index): Raster => {
      const { image, canvas } = images[index]
      return flatten(rasterOf(image, box), canvas)
    })
    const raster = drawComposite(layout, rasters, this.dependencies.theme())
    return {
      png: this.dependencies.encode(raster),
      width: layout.width,
      height: layout.height,
      scale: layout.scale
    }
  }
}

/** The image at `size`, resized only when it is not already, as a BGRA raster. */
function rasterOf(image: NativeImage, size: { width: number; height: number }): Raster {
  const current = image.getSize()
  const scaled =
    current.width === size.width && current.height === size.height
      ? image
      : image.resize({ ...size, quality: 'best' })
  // Its own size, not the asked one: a resize a px out must not be read at the wrong stride.
  const { width, height } = scaled.getSize()
  return { width, height, data: new Uint8Array(scaled.toBitmap()) }
}

/**
 * The page's canvas colour. White when the page cannot say: a page between documents or
 * refusing script still has the default canvas, and a screenshot is not refused for it.
 */
async function canvasOf(guest: ShotGuest): Promise<Rgb> {
  try {
    return CANVAS_RGB[canvasScheme(await guest.canvasFacts())]
  } catch {
    return CANVAS_RGB.light
  }
}

function describe(pane: Pane): ShotPane {
  return { pane: pane.id, name: pane.name, width: pane.width, height: pane.height, dpr: pane.dpr }
}
