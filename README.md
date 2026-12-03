# SnipTray

Fast, lightweight Windows screen capture, panoramic scroll capture, and annotation editor built with **Tauri v2 + Rust**.

## Features
- **Region Capture** — drag to select any screen area with live pixel dimensions.
- **Panoramic Scroll Capture** — Snagit-style manual vertical scrolling stitcher with a click-through selection outline, sticky header/footer removal, a real-time HUD, and a "scroll too fast" warning that lets you scroll back and recover without gaps.
- **Fullscreen Capture** — instant full monitor capture.
- **System Tray & Quick Capture Widget** — closing the editor minimizes SnipTray to the Windows system tray; click the tray icon for a compact, draggable Quick Capture panel (mode selector, Preview in Editor toggle, Auto-Copy toggle, and Capture button).
- **Annotation Editor** — Arrow, Rectangle, Ellipse, Line, Freehand Pen, Highlighter, Text, Step Numbers, Blur/Redact, and Crop with Undo/Redo, Zoom, and a Recent Captures tray.
- **Drag & Drop** — drop a PNG, JPEG, BMP, or WebP image onto the editor to open it.
- **Fast startup** — the recent-captures tray uses lightweight thumbnails; full-resolution images are loaded only when selected.
- **Remembers your setup** — tool, color, stroke width, quick-capture mode, and toggle preferences persist between sessions.
 - **Protected against freezes** — heavy work (PNG encode/decode, clipboard, stitching) runs on Tauri's blocking pool; native file dialogs are parented to the editor so they never hide behind it; an overlay watchdog restores the main window if the capture UI stalls; a hard limit on stitched panorama height prevents GPU memory exhaustion.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `A` `R` `E` `L` `P` `H` `T` `S` `B` `C` | Arrow, Rectangle, Ellipse, Line, Pen, Highlighter, Text, Step, Blur, Crop |
| `Ctrl+C` | Copy the annotated image to the clipboard |
| `Ctrl+S` | Save as PNG or JPEG |
| `Ctrl+O` | Open an existing image |
| `Ctrl+Z` / `Ctrl+Y` | Undo / Redo |
| `Ctrl+0` | Fit image to the window |
| `Ctrl++` / `Ctrl+-` | Zoom in / out (or `Ctrl` + mouse wheel) |
| `Esc` | Cancel the current selection or close the text dialog |

## Where captures are stored
SnipTray writes captures to the per-user application data folder:

```
%LOCALAPPDATA%\com.sniptray.app\captures
```

Captures created by older versions next to the executable are migrated automatically on first launch. Deleting a recent item from the tray only removes files inside that managed capture library; images opened from other locations are left untouched.

## Scroll capture tips
1. Select the area you want to capture and press **Stop** when finished.
2. Scroll **slowly** so consecutive frames still overlap (roughly 30–50%).
3. If the HUD border turns **amber** and shows `⚠ Too fast`, scroll back a little, then continue slowly. The stitcher keeps the last good frame so the panorama can recover without a gap.
4. If the HUD shows `⚠ Maximum length reached — press Stop to save`, the panorama hit the safety ceiling (~28,000 px tall). Press **Stop** to finalize; further scrolling is ignored.

## Download (Windows Users)
Download the latest installer (`.msi` / `-setup.exe`) or portable `sniptray.exe` from the **[GitHub Releases](https://github.com/HanNewbie/SnipTray/releases)** page.

## Development
### Prerequisites
- [Node.js](https://nodejs.org/) (v18+)
- [Rust & Cargo](https://rustup.rs/) + MSVC Build Tools (Windows)
- WebView2 (included with current Windows 10/11 builds)

### Run locally
```bash
npm install
npm run dev
```

### Checks
```bash
npm run check   # JavaScript syntax checks
npm test        # Rust unit tests (stitcher, clipboard, storage, path safety)
```

### Build installer & release binary
```bash
npm run build
```
The release binary and installers are generated in `src-tauri/target/release/` and `src-tauri/target/release/bundle/`.

### Project layout
```
src/                  Webview UI (editor, overlay, panoramic HUD, tray widget)
src-tauri/src/        Rust backend
  capture.rs          GDI screen capture + panoramic stitcher
  clipboard.rs        Native CF_DIB clipboard writer
  storage.rs          Capture library, thumbnails, safe file loading
  border.rs           Click-through panoramic selection outline
  main.rs             Tauri commands, tray integration, window lifecycle
```

The frontend is plain HTML/CSS/JS loaded directly by Tauri, with no bundler step. A strict Content Security Policy is enabled and window scripts are kept in external files.

## Creating a Public Release
Push a version tag (e.g. `v1.1.0`) to trigger GitHub Actions to build and publish the Windows installers automatically:
```bash
git tag v1.1.0
git push origin v1.1.0
```

## Troubleshooting
- **Capture fails or the overlay is missing** — make sure the app is not running elevated while the target window is not, and check that WebView2 is installed.
- **Build fails with missing `link.exe`** — install the Visual Studio C++ Build Tools (`install_msvc_build_tools.bat` is a helper).
- **Recent captures are empty after upgrading** — existing files should migrate automatically; if not, copy images into the folder listed above.
 - **App appears frozen after a capture** — a stuck native dialog or a renderer crash can leave the UI unresponsive; reload the editor (Ctrl+R in dev, or close/reopen the app). The new watchdog and dialog parenting should prevent most cases.
