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
 * capture is checked before it is scaled: unless the image is the viewport at the display's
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
      /** The surface did not cover the viewport at the display's scale. */
      reason: 'partial'
      /** What the surface measured, for the message. */
      surface: Viewport
    }

/**
 * `displayScale` is the host renderer's devicePixelRatio, never the guest's emulated DPR.
 */
export async function capturePane(
  guest: CaptureSource,
  viewport: Viewport,
  displayScale: number
): Promise<PaneCapture> {
  const raw = await guest.capturePage()
  const surface = raw.getSize()
  const whole =
    surface.width > 0 &&
    surface.height > 0 &&
    Math.abs(surface.width - viewport.width * displayScale) < 1 &&
    Math.abs(surface.height - viewport.height * displayScale) < 1
  if (!whole) return { ok: false, reason: 'partial', surface }

  const image =
    surface.width === viewport.width && surface.height === viewport.height
      ? raw
      : raw.resize({ width: viewport.width, height: viewport.height, quality: 'best' })
  return { ok: true, image, scale: displayScale }
}

/**
 * The colour a pane shows behind a page that paints no background: the page's canvas
 * (#130). `capturePage()` leaves those pixels transparent, where the pane on screen shows
 * them as the canvas, so every capture is flattened onto it before it is written or
 * composited. White, unless the page's used `color-scheme` is dark, when it is Chromium's
 * dark canvas.
 */
export type CanvasScheme = 'light' | 'dark'

/** RGB. Chromium's own canvas colours, not tokens of ours: the page's ground, not ours. */
export const CANVAS_RGB: Readonly<Record<CanvasScheme, readonly [number, number, number]>> = {
  light: [255, 255, 255],
  dark: [18, 18, 18]
}

/** What the guest reports for `canvasScheme` to resolve. */
export interface CanvasFacts {
  /** The root element's computed `color-scheme`, `normal` when it declares none. */
  declared: string
  /** The `<meta name="color-scheme">` content, or empty. */
  meta: string
  /** Whether the pane prefers dark, as its emulation has it. */
  prefersDark: boolean
}

/**
 * Run in the guest with `executeJavaScript`: the facts, read without touching the page.
 * The root's computed `color-scheme` stays `normal` when only the meta tag declares one,
 * so both are read.
 */
export const CANVAS_FACTS_SCRIPT = `(() => {
  const root = document.documentElement
  const meta = document.querySelector('meta[name="color-scheme" i]')
  return {
    declared: root ? getComputedStyle(root).colorScheme : 'normal',
    meta: meta ? meta.getAttribute('content') || '' : '',
    prefersDark: matchMedia('(prefers-color-scheme: dark)').matches
  }
})()`

/**
 * The used `color-scheme` of the root, as CSS Color Adjust resolves it: the preferred
 * scheme when the page supports it, else the first it lists, else light. The property
 * wins over the meta tag, which only counts when the property is `normal`.
 */
export function canvasScheme(facts: CanvasFacts): CanvasScheme {
  const listed = (value: string): CanvasScheme[] =>
    value
      .toLowerCase()
      .split(/\s+/)
      .filter((word): word is CanvasScheme => word === 'light' || word === 'dark')
  const declared = listed(facts.declared ?? '')
  const schemes = declared.length > 0 ? declared : listed(facts.meta ?? '')
  const preferred: CanvasScheme = facts.prefersDark ? 'dark' : 'light'
  if (schemes.includes(preferred)) return preferred
  return schemes[0] ?? 'light'
}
