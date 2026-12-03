import type { NativeImage, Rectangle } from 'electron'

/**
 * Capturing a pane's page as an image, one image px per CSS px ([ADR-0031]).
 *
 * The path is the guest's own `webContents.capturePage()`, not CDP
 * `Page.captureScreenshot`. A pane is rastered at the display's scale whatever DPR it
 * emulates, and the guest's surface says so honestly: it is the pane's CSS viewport times
 * the display's scale. CDP sizes its image from the emulated DPR instead and fills it from
 * that same surface, so a pane emulating more than the display tiles (#2); its `clip` and
 * `captureBeyondViewport` variants change the page's resolution or size while they run.
 *
 * The surface is only the whole pane while the pane is wholly inside the window. Part of
 * a pane outside it is left out of the surface, and what comes back is cropped. So the
 * capture is checked before it is scaled: unless the image is the viewport at one uniform
 * scale, it is refused and never stretched to fit. As with geometry ([ADR-0004]), a
 * mismatch means our model of the pane is wrong, and quietly correcting it hides that.
 *
 * Self-contained on purpose: it touches nothing but its arguments, so the e2e suite runs
 * this exact source in the app's main process (`e2e/capture.spec.ts`).
 */

/** The part of a guest `webContents` a capture uses. */
export interface CaptureSource {
  capturePage(rect?: Rectangle): Promise<NativeImage>
}

export interface Viewport {
  width: number
  height: number
}

export type PaneCapture =
  | {
      ok: true
      /** The pane's CSS viewport, one px per CSS px. */
      image: NativeImage
      /** Surface px per CSS px: the display's scale, not the pane's DPR. */
      scale: number
    }
  | {
      ok: false
      /** The surface was not the viewport at one scale, so the pane was not whole in it. */
      reason: 'partial'
      /** What the surface measured, for the message. */
      surface: Viewport
    }

/**
 * Captures `guest` and scales it to `viewport` CSS px. A surface is accepted when both
 * axes agree on the scale to within a px of rounding.
 */
export async function capturePane(guest: CaptureSource, viewport: Viewport): Promise<PaneCapture> {
  const raw = await guest.capturePage()
  const surface = raw.getSize()
  const across = surface.width / viewport.width
  const down = surface.height / viewport.height
  // Each axis's scale predicts the other's size; rounding the surface costs at most a px.
  const uniform =
    surface.width > 0 &&
    surface.height > 0 &&
    Math.abs(surface.width - viewport.width * down) <= 1 &&
    Math.abs(surface.height - viewport.height * across) <= 1
  if (!uniform) return { ok: false, reason: 'partial', surface }
  const scale = down

  const image =
    surface.width === viewport.width && surface.height === viewport.height
      ? raw
      : raw.resize({ width: viewport.width, height: viewport.height, quality: 'best' })
  return { ok: true, image, scale }
}
