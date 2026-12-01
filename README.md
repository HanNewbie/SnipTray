# SnipTray

Fast, lightweight Windows screen capture, panoramic scroll capture, and annotation editor built with **Tauri v2 + Rust**.

## Features
- **Region Capture** — drag to select any screen area with live pixel dimensions.
- **Panoramic Scroll Capture** — Snagit-style manual vertical scrolling stitcher with click-through selection outline, sticky header/footer removal, and real-time HUD.
- **Fullscreen Capture** — instant full monitor capture.
- **System Tray & Quick Capture Widget** — closing the editor minimizes SnipTray to the Windows system tray; click the tray icon for a compact Quick Capture panel (mode selector, Preview in Editor toggle, Auto-Copy toggle, 5-Second Delay, and big Capture button).
- **Annotation Editor** — Arrow, Rectangle, Ellipse, Line, Freehand Pen, Highlighter, Text, Step Numbers, Blur/Redact, and Crop with Undo/Redo, Zoom, and Recent Captures tray.

## Download (Windows Users)
Download the latest installer (`.msi` / `-setup.exe`) or portable `sniptray.exe` from the **[GitHub Releases](https://github.com/HanNewbie/SnipTray/releases)** page.

## Development
### Prerequisites
- [Node.js](https://nodejs.org/) (v18+)
- [Rust & Cargo](https://rustup.rs/) + MSVC Build Tools (Windows)

### Run locally
```bash
npm install
npm run dev
```

### Build installer & release binary
```bash
npm run build
```
The release binary and installers are generated in `src-tauri/target/release/` and `src-tauri/target/release/bundle/`.

## Creating a Public Release
Push a version tag (e.g. `v1.0.0`) to trigger GitHub Actions to build and publish the Windows installers automatically:
```bash
git tag v1.0.0
git push origin v1.0.0
```
