# Spike #2: capturing a pane in CSS pixels

**Date:** 2026-12-03
**Answers:** issue #2, for #110 decisions 1–2. The decision is [ADR-0031](../../docs/adr/0031-a-pane-is-captured-from-its-own-surface.md).
**Environment:** Electron 44.4.3, Linux (Hyprland, Wayland), monitor at 1.6×. Driven against the
built app (`out/`) through the e2e harness, on the ad hoc project `breakpoint open <fixture>/`
makes: Mobile 390×844 @3x, Tablet 820×1180 @2x and Desktop 1440×900 @1x, at Fit zoom.

**Throwaway.** The scripts here are the primary source behind this page, kept the way
`prototypes/pane-host-spike` is. The helper that came out of it is `src/main/capture.ts`.

## A 2× display, here

Chromium's `--force-device-scale-factor` **multiplies** the Wayland output's scale here rather
than replacing it: forcing 2 on the 1.6× monitor gave a host `devicePixelRatio` of 3.2. Every
"2× display" result below was taken at `--force-device-scale-factor=1.25` (1.25 × 1.6 = 2), and
confirmed at 2 by the surface sizes (Mobile's guest surface is 780×1688). A second full run at
3.2× is in `evidence/results-display-3.2x.json`.

## Answer in one line

**Capture the guest's own `webContents.capturePage()` and scale it down to the CSS viewport.**
It is the only candidate that is right at @3x, @2x and @1x and leaves the page alone. Its one
limit: the surface is only the whole pane while the pane is wholly inside the window, so a
capture that is not the viewport at the host display scale is refused rather than stretched.

## Results on a 2× display

"Correct" means a 1-image-px-per-CSS-px picture of the viewport: red target bottom-left, blue
target bottom-right, each exactly once.

| Candidate | Mobile @3x | Tablet @2x | Desktop @1x | Disturbs the page |
|---|---|---|---|---|
| A. `Page.captureScreenshot`, no params | **Tiled.** 1170×2532, content on a 780×1688 grid: the red target drawn twice ([image](evidence/mobile@3x-plain.png)) | Correct, 1640×2360 ([image](evidence/tablet@2x-plain.png)) | Correct in one run, wrong in another (below) ([image](evidence/desktop@1x-plain.png)) | not measured |
| B. `clip` = viewport with `scale: 1/dpr` | **Wrong.** 390×844, but it holds the top-left ⅓ of the page magnified, with no targets ([image](evidence/mobile@3x-clip-scale.png)) | **Wrong**, the same way ([image](evidence/tablet@2x-clip-scale.png)) | **Wrong.** Stale content laid out at another width ([image](evidence/desktop@1x-clip-scale.png)) | **Yes:** the page's `(resolution: Ndppx)` media query changes |
| C. `captureBeyondViewport: true` | **Tiled**, as A ([image](evidence/mobile@3x-beyond-viewport.png)) | Correct | **Wrong**, as B ([image](evidence/desktop@1x-beyond-viewport.png)) | **Yes:** a `resize` event, every pane |
| D. `Emulation.clearDeviceMetricsOverride`, capture, set it again | Image correct, at the unemulated surface size ([image](evidence/mobile@3x-emulation-cleared.png)) | Correct | Correct | **Yes:** `resize`, two resolution changes, and the page fetched its `srcset` image again (the "2" became "3") |
| E. **guest `webContents.capturePage()`**, scaled to the viewport | **Correct** ([image](evidence/mobile@3x-guest-capturePage.png)) | **Correct** ([image](evidence/tablet@2x-guest-capturePage.png)) | **Correct** ([image](evidence/desktop@1x-guest-capturePage.png)) | **No** |
| F. host window `capturePage()` cropped to the pane | Correct, but at the canvas zoom: 242×524 for a 390×844 pane at Fit, so upscaled ([image](evidence/mobile@3x-host-capturePage.png)) | as Mobile | as Mobile | No |

Variants tried alongside and not in the table: `clip` with `scale: 1` (as A),
`captureBeyondViewport` with the `clip` (as B) and `fromSurface: false` (an image of nothing,
at a size unrelated to the pane). Most captures took 6–90 ms; `fromSurface: false` took
110–300 ms. E took 15–43 ms.

A gave different answers for the Desktop @1x pane in the two runs. On the Desktop pane, B's
`clip` with `scale: 1/1` and the variant's `clip` with `scale: 1`, identical parameters, gave
different images on consecutive calls. The CDP path is
order-dependent as well as wrong, which is reason enough not to build on any variant of it.

### Disturbance, measured

Each candidate ran with the page counting `resize` events and changes to
`matchMedia('(resolution: <dpr>dppx)')` (`disturbance.ts`, 100% zoom):

```
Mobile@3x  clipScale        {"resizes":0,"mqChanges":1}
Mobile@3x  beyond           {"resizes":1,"mqChanges":0}
Mobile@3x  cleared          {"resizes":1,"mqChanges":2}
Mobile@3x  guestCapturePage {"resizes":0,"mqChanges":0}
Tablet@2x  …                 the same pattern, except cleared: 0/0 on a 2× display, whose own scale is 2
Desktop@1x …                 the same pattern as Mobile
```

A page that lays out on `resize` or on resolution, which is most responsive pages, reacts to
B, C and D while the user watches it.

## Why E works

A pane rasters at the display's scale whatever DPR it emulates (#2, and Phase 0's findings).
The guest's surface is therefore the CSS viewport × the display's scale: 780×1688 for a
390×844 pane on a 2× display, whether the pane emulates @1x, @2x or @3x. `capturePage()`
reads that surface as it is. CDP `Page.captureScreenshot` instead sizes its output from the
*emulated* DPR, 1170×2532 at @3x, and fills it from the same 2× surface, which is where the
wrap and repeat come from.

Scaling E down to CSS px loses nothing the screen had: #110 decision 2 already settled on CSS
pixels, and at @3x the extra pixels never existed.

## E's limit: a pane partly outside the window

At 100% zoom in the default 1280-wide window the Desktop pane starts past the window's right
edge. Its surface then came back **2408×1800, not 2880×1800**, and scrolling it into view
changed that to 2068×1800 (`off-window.ts`). The surface covers only part of the pane, and
`position: fixed` elements on the uncovered part are missing. Stretched to 1440×900 it looks
plausible and is wrong ([image](evidence/desktop@1x-guest-capturePage-partly-off-window.png): no
blue target, no swatch). `invalidate()` and `capturePage`'s `stayHidden`/`stayAwake` options
change nothing.

So the helper checks each surface dimension against its CSS dimension times the host display
scale, allowing for pixel rounding, or refuses the capture as `partial`. A pane drawn wholly inside the window,
which Fit guarantees, always passed.

How `shot` gets a whole picture of a pane that is not (scroll it into view, or refuse with a
reason) is #113's call, made with this constraint in hand. Nothing here forces a visible change
on the canvas, and the helper never returns a stretched image.

## Not tried

- `WebContentsView`. ADR-0007 keeps `<webview>` until there is a reason to switch, and E gives
  no reason: `capturePage()` is the same `webContents` method on either host.
- macOS. The original #2 report was on a 2× Retina Mac. The mechanism (surface at display scale,
  CDP sizing from emulated DPR) is not platform-specific, and `e2e/capture.spec.ts` runs on
  every platform CI runs.
