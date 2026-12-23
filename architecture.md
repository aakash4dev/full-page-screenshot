# Architecture

Full Page Screenshot scrolls through a page, captures each screen, and stitches the screens into one image. `src/` is built into `dist/` by `scripts/build.mjs`.

## Parts

| File | Role |
|---|---|
| `src/background.js` | Service worker. Runs every capture and injects small functions into the page (`preparePage`, `warmPage`, `scrollPage`, `pickArea`, `restorePage`). |
| `src/popup.html`, `popup.js` | Capture buttons, history, settings. |
| `src/review.html`, `review.js` | Stitches the screens, edits, exports. |
| `src/lib/plan.js` | Pure helpers: scroll plan, size limits, settings, PDF pages, file names. |
| `src/lib/edits.js` | Pure helpers: annotation shapes, drawing them on a canvas, undo history. |
| `src/lib/db.js` | IndexedDB store for captures, shared by the worker and the pages. |

## Capture

1. The popup or a shortcut calls `startCapture(tabId, mode)`. `mode` is `full`, `visible` or `area`.
2. For `full`, the worker hides scrollbars, finds what scrolls (the window or a large inner element), scrolls through once to load late images (optional), then scrolls and captures screen by screen. Fixed and sticky elements show on the first screen only. The page is restored afterwards, also after an error.
3. For `area`, an overlay lets the user drag a rectangle. The overlay is removed before the capture.
4. The screens go to IndexedDB as Blobs and `review.html?id=...` opens.

Esc, or Stop in the popup, sets a flag that is checked on every screen. What was captured up to then is kept.

## Review and edit

The review page draws each screen at its real offset, one at a time to keep memory low, and saves the stitched PNG back to the capture. Annotations are plain objects in image pixels, shown as SVG over the image and stored in the capture's `edits`. They are drawn into the pixels only when exporting, so the capture kept in History is the original.

## Permissions

`activeTab`, `scripting` and `storage`. There is no host access: the extension can only touch a tab after you click its icon or use a shortcut there.
