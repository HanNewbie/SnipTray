# SnipTray

Fast, lightweight Windows screen capture & annotation editor — **Tauri v2 + Rust**.

## Features
- **Region Capture** — drag to select any screen area (live pixel dimensions)
- **Panoramic Scroll Capture** — Snagit-style vertical stitching with click-through outline, sticky header/footer removal, real-time HUD, "scroll too fast" warning with auto-recovery, and 28k px safety cap
- **Fullscreen Capture** — one-click full monitor grab
- **System Tray + Quick Capture Widget** — editor minimizes to tray; tray icon opens a compact, draggable panel (mode, preview toggle, auto-copy, capture button)
- **Annotation Editor** — Arrow, Rect, Ellipse, Line, Pen, Highlighter, Text, Step Numbers, Blur/Redact, Crop — with Undo/Redo, Zoom, Recent Captures tray
- **Drag & Drop** — drop PNG, JPEG, BMP, WebP to open
- **Instant startup** — tray shows thumbnails; full-res loads only on selection
- **Persisted preferences** — tool, color, stroke, mode, toggles survive restarts
- **Freeze-proof** — heavy work on blocking pool; dialogs parented to editor; overlay watchdog; panorama height capped

## Shortcuts
| Key | Action |
|-----|--------|
| `A` `R` `E` `L` `P` `H` `T` `S` `B` `C` | Arrow, Rect, Ellipse, Line, Pen, Highlighter, Text, Step, Blur, Crop |
| `Ctrl+C` | Copy annotated image |
| `Ctrl+S` | Save as PNG/JPEG |
| `Ctrl+O` | Open image |
| `Ctrl+Z` / `Ctrl+Y` | Undo / Redo |
| `Ctrl+0` | Fit to window |
| `Ctrl++` / `Ctrl+-` | Zoom in / out (or `Ctrl`+wheel) |
| `Esc` | Cancel selection / close text dialog |

## Capture storage
```
%LOCALAPPDATA%\com.sniptray.app\captures
```
Old captures next to the exe migrate once on first launch. Tray deletions only affect files inside this managed library.

## Scroll tips
1. Select area → press **Stop** when done
2. Scroll **slowly** (30–50% overlap)
3. Amber `⚠ Too fast` → scroll back a bit, continue slowly (auto-recovers)
4. `⚠ Maximum length reached` → press **Stop** to finalize (28k px cap)

## Download
Latest `.msi` / `-setup.exe` / portable `sniptray.exe` at **[GitHub Releases](https://github.com/HanNewbie/SnipTray/releases)**.

## Development
```bash
# Prereqs: Node 18+, Rust + MSVC Build Tools, WebView2 (Win10/11)
npm install
npm run dev          # dev server
npm run check        # JS syntax
npm test             # Rust tests (stitcher, clipboard, storage, path safety)
npm run build        # installer + binaries in src-tauri/target/release/
```

## Project layout
```
src/                    Webview UI (editor, overlay, panoramic HUD, tray)
src-tauri/src/
  capture.rs            GDI capture + panoramic stitcher
  clipboard.rs          Native CF_DIB clipboard
  storage.rs            Library, thumbnails, safe loading
  border.rs             Click-through outline
  main.rs               Commands, tray, window lifecycle
```
Plain HTML/CSS/JS (no bundler). Strict CSP. Scripts in external files.

## Release
```bash
git tag v1.1.0 && git push origin v1.1.0
```
GitHub Actions builds & publishes Windows installers automatically.

## Troubleshooting
- **Overlay missing / capture fails** — don't run elevated if target isn't; ensure WebView2 installed
- **`link.exe` missing** — install VS C++ Build Tools (`install_msvc_build_tools.bat` helps)
- **Empty recent after upgrade** — auto-migration runs once; copy files manually if needed
- **UI freezes** — watchdog + dialog parenting prevent most cases; Ctrl+R (dev) or reopen app
