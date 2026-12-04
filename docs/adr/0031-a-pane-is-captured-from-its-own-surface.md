# A pane is captured from its own surface, not through CDP

A screenshot of a pane is one image px per CSS px (#110 decision 2). CDP
`Page.captureScreenshot` cannot give that. A pane rasters at the display's scale whatever DPR
it emulates, and CDP sizes its image from the emulated DPR but fills it from that surface, so a
pane emulating more than the display wraps and repeats down its image (#2). Spike #2 tried the
four ways out, on @3x, @2x and @1x panes on a 2× display
([findings](../../prototypes/capture-spike/FINDINGS.md), with images):

- **`clip` with `scale: 1/dpr`** returned the wrong part of the page, magnified, and flips the
  page's resolution media query while it runs.
- **`captureBeyondViewport`** tiled as before at @3x, got the @1x pane wrong, and fires `resize`.
- **Clearing emulation for the capture** gives a right image, but the page sees a `resize`, two
  resolution changes, and fetches its `srcset` images again: the pane visibly reacts.
- **The host window's `capturePage()`** cropped to the pane is right but at the canvas zoom, so
  a pane at Fit is upscaled from a third of its pixels, and it would pick up anything drawn over
  the pane.

The CDP variants were also order-dependent: identical parameters gave different images on
consecutive calls.

**A pane is captured with its guest's own `webContents.capturePage()`, scaled down to the
pane's CSS viewport.** The guest's surface is the CSS viewport times the display's scale at
every emulated DPR, so it is right at @3x, @2x and @1x, it takes 15–45 ms, and the page sees
nothing at all. `capturePane` in `src/main/capture.ts` is the path, and `e2e/capture.spec.ts`
asserts a @3x pane on a 2× display does not tile.

## Consequences

**The surface is only the whole pane while the pane is wholly inside the window.** Part of a
pane outside it is left out of the surface (a 1440×900 pane came back 2408×1800 on a 2× display,
missing its `position: fixed` elements on the far side). Stretched to fit it looks plausible and
is wrong. So `capturePane` refuses any surface that is not the viewport at the host display scale, as
`partial`, and never stretches. As with geometry ([ADR-0004]), a mismatch means our model of the
pane is wrong. Fit always draws every pane whole, so at Fit every capture succeeds. What `shot`
does for a pane that is not whole, whether it brings the pane into view or refuses with a reason,
is #113's decision.

**A screenshot can never be finer than the display.** A @3x pane on a 2× display is a 2×
raster, and a capture of it has 2× worth of detail. CSS pixels are therefore the honest default,
and a native-DPR capture would be an upscale. Screenshots confirm layout. They do not settle
pixel-level questions about high-DPR assets.

CDP `Page.captureScreenshot` stays unused for panes. A page bigger than its viewport (`--full`,
Phase 7) is a new question this ADR does not answer, because the surface holds only the viewport.

[ADR-0004]: 0004-pane-geometry-is-verified-host-side.md
