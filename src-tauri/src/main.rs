#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod border;
mod capture;
mod clipboard;
mod storage;

use border::{close_panoramic_border, show_panoramic_border};
use capture::{
    capture_fullscreen, capture_rect, enable_dpi_awareness, get_cursor_pos, point_in_rect,
    send_mouse_wheel, set_cursor_pos, FrameOutcome, PanoramicStitcher,
};
use clipboard::copy_image_to_clipboard;
use image::imageops::crop_imm;
use image::{ImageFormat, RgbImage};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use storage::{
    clear_all_captures, decode_data_url_to_rgb, delete_if_inside_captures, encode_png_data_url,
    encode_thumbnail_data_url, list_recent_captures, load_capture_data_url, save_capture_to_tray,
    CaptureItem,
};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SetWindowDisplayAffinity, SM_CXSCREEN, SM_CYSCREEN, WDA_EXCLUDEFROMCAPTURE,
};

struct AppState {
    captures_dir: PathBuf,
    /// Shared so the (expensive) PNG encode can happen outside the mutex lock.
    overlay_screenshot: Mutex<Option<Arc<RgbImage>>>,
    overlay_mode: Mutex<String>, // "region" or "scroll"
    preview_in_editor: AtomicBool,
    tray_positioned: AtomicBool,
    panoramic_running: Arc<AtomicBool>,
    panoramic_auto_scroll: Arc<AtomicBool>,
    panoramic_auto_speed: Arc<AtomicU32>,
    panoramic_stitcher: Arc<Mutex<Option<PanoramicStitcher>>>,
    panoramic_border_hwnd: Arc<AtomicIsize>,
    /// Incremented whenever a new panoramic session starts/cancels. Background
    /// polling threads exit as soon as their generation no longer matches.
    panoramic_generation: Arc<AtomicU64>,
    /// Prevents stacking native file dialogs. A second dialog request while one
    /// is open used to leave the webview awaiting a promise that only resolved
    /// after the hidden dialog was dismissed.
    dialog_busy: Arc<AtomicBool>,
    /// Set by the overlay page once it has painted. A watchdog restores the
    /// main/tray windows if the overlay webview never becomes usable.
    overlay_ready: Arc<AtomicBool>,
}

/// Run a CPU/IO heavy closure on Tauri's blocking pool. Encoding a 4K PNG,
/// decoding a multi-megabyte base64 payload, or building a tall panorama used to
/// run on the async IPC runtime, which starved the UI and made the app look
/// frozen.
async fn run_blocking<T, F>(label: &'static str, work: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| format!("{label} task failed: {err}"))?
}

/// RAII flag that lets only one native dialog run at a time.
struct SingleFlight(Arc<AtomicBool>);

impl SingleFlight {
    fn acquire(flag: &Arc<AtomicBool>) -> Option<Self> {
        (!flag.swap(true, Ordering::SeqCst)).then(|| Self(flag.clone()))
    }
}

impl Drop for SingleFlight {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn resolve_captures_dir(app: &AppHandle) -> PathBuf {
    let captures_dir = app
        .path()
        .app_local_data_dir()
        .map(|dir| dir.join("captures"))
        .unwrap_or_else(|_| PathBuf::from("captures"));
    let _ = std::fs::create_dir_all(&captures_dir);

    // Older builds wrote captures next to the executable. That location is not
    // writable when the app is installed under Program Files, so move any
    // existing images into the per-user application data directory.
    let migration_marker = captures_dir.join(".legacy_migrated");
    if migration_marker.exists() {
        return captures_dir;
    }

    let legacy_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|parent| parent.join("captures")));
    let Some(legacy_dir) = legacy_dir else {
        return captures_dir;
    };
    if !legacy_dir.is_dir() || legacy_dir == captures_dir {
        return captures_dir;
    }

    if let Ok(entries) = std::fs::read_dir(&legacy_dir) {
        for entry in entries.flatten() {
            let src = entry.path();
            let is_image = src
                .extension()
                .map(|ext| {
                    matches!(
                        ext.to_string_lossy().to_lowercase().as_str(),
                        "png" | "jpg" | "jpeg" | "webp"
                    )
                })
                .unwrap_or(false);
            if !is_image || !src.is_file() {
                continue;
            }
            let Some(name) = src.file_name() else {
                continue;
            };
            let dest = captures_dir.join(name);
            if !dest.exists() {
                let _ = std::fs::copy(&src, &dest);
            }
        }
    }
    let _ = std::fs::write(&migration_marker, b"migrated");

    captures_dir
}

fn capture_item_from_path(path: &Path) -> Result<CaptureItem, String> {
    let img = image::open(path)
        .map_err(|e| format!("Could not open image: {e}"))?
        .to_rgb8();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "Opened Image".into());
    Ok(CaptureItem {
        id: format!("open_{}", chrono::Local::now().timestamp_millis()),
        title: name,
        filepath: path.to_string_lossy().to_string(),
        width: img.width(),
        height: img.height(),
        data_url: encode_png_data_url(&img)?,
        thumbnail_data_url: encode_thumbnail_data_url(&img)?,
    })
}

/// Bring back the window the user was using before a capture started.
fn restore_after_capture(app: &AppHandle, state: &State<'_, AppState>) {
    if state.preview_in_editor.load(Ordering::SeqCst) {
        show_main_editor(app);
    } else if let Some(tray_win) = app.get_webview_window("tray") {
        let _ = tray_win.show();
        let _ = tray_win.set_focus();
    }
}

fn toggle_tray_widget(app: &AppHandle) {
    let Some(tray_win) = app.get_webview_window("tray") else {
        return;
    };
    if tray_win.is_visible().unwrap_or(false) {
        let _ = tray_win.hide();
        return;
    }
    let state = app.state::<AppState>();
    if !state.tray_positioned.swap(true, Ordering::SeqCst) {
        let (screen_w, screen_h) =
            unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
        let (w, h) = tray_win
            .outer_size()
            .map(|s| (s.width as i32, s.height as i32))
            .unwrap_or((380, 184));
        let x = (screen_w - w - 16).max(10);
        let y = (screen_h - h - 64).max(10);
        let _ = tray_win.set_position(PhysicalPosition::new(x, y));
    }
    let _ = tray_win.show();
    let _ = tray_win.set_focus();
}

fn show_main_editor(app: &AppHandle) {
    if let Some(tray_win) = app.get_webview_window("tray") {
        let _ = tray_win.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
}

#[derive(Debug, Clone, Serialize)]
struct OverlayPayload {
    mode: String,
    width: u32,
    height: u32,
    data_url: String,
}

#[derive(Debug, Clone, Serialize)]
struct PanoramicProgress {
    width: u32,
    height: u32,
    frames: usize,
}

#[derive(Debug, Clone, Serialize)]
struct PanoramicWarning {
    message: String,
}

#[derive(Debug, Clone, Serialize)]
struct PanoramicAutoState {
    active: bool,
    reason: Option<String>,
}

#[tauri::command]
async fn list_recent_cmd(state: State<'_, AppState>) -> Result<Vec<CaptureItem>, String> {
    // Thumbnail decoding is real work (up to 20 PNG decodes). Keep it on the
    // blocking pool so it cannot stall other IPC commands.
    let dir = state.captures_dir.clone();
    run_blocking("Recent captures", move || Ok(list_recent_captures(&dir))).await
}

#[tauri::command]
async fn load_capture_cmd(
    state: State<'_, AppState>,
    filepath: String,
) -> Result<String, String> {
    let dir = state.captures_dir.clone();
    run_blocking("Load capture", move || {
        load_capture_data_url(&dir, &filepath)
    })
    .await
}

#[tauri::command]
fn remove_recent_cmd(state: State<'_, AppState>, filepath: String) {
    delete_if_inside_captures(&state.captures_dir, &filepath);
}

#[tauri::command]
fn clear_recent_cmd(state: State<'_, AppState>) {
    clear_all_captures(&state.captures_dir);
}

#[tauri::command]
async fn copy_image_cmd(data_url: String) -> Result<(), String> {
    run_blocking("Copy image", move || {
        let img = decode_data_url_to_rgb(&data_url)?;
        copy_image_to_clipboard(&img)
    })
    .await
}

#[tauri::command]
async fn save_image_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    data_url: String,
    default_name: String,
) -> Result<Option<String>, String> {
    // One dialog at a time. Without this, mashing Ctrl+S queued several modal
    // dialogs and the UI stayed blocked until all of them were dismissed.
    let _dialog = SingleFlight::acquire(&state.dialog_busy)
        .ok_or("A file dialog is already open — finish or cancel it first")?;

    let img = run_blocking("Decode image", move || decode_data_url_to_rgb(&data_url)).await?;

    // Own the dialog with the editor window. An unparented dialog can open
    // behind the app, which looks exactly like a frozen application.
    let parent = app.get_webview_window("main");
    let chosen = run_blocking("Save dialog", move || {
        let mut dialog = rfd::FileDialog::new()
            .set_title("Save SnipTray Capture")
            .set_file_name(&default_name)
            .add_filter("PNG Image", &["png"])
            .add_filter("JPEG Image", &["jpg", "jpeg"]);
        if let Some(ref win) = parent {
            dialog = dialog.set_parent(win);
        }
        Ok(dialog.save_file())
    })
    .await?;

    let Some(path) = chosen else {
        return Ok(None);
    };
    run_blocking("Write image", move || {
        let ext = path
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_else(|| "png".into());
        let fmt = if ext == "jpg" || ext == "jpeg" {
            ImageFormat::Jpeg
        } else {
            ImageFormat::Png
        };
        img.save_with_format(&path, fmt)
            .map_err(|e| format!("Failed saving file: {e}"))?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
    .map(Some)
}

#[tauri::command]
async fn open_image_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<CaptureItem>, String> {
    let _dialog = SingleFlight::acquire(&state.dialog_busy)
        .ok_or("A file dialog is already open — finish or cancel it first")?;

    let parent = app.get_webview_window("main");
    let chosen = run_blocking("Open dialog", move || {
        let mut dialog = rfd::FileDialog::new()
            .set_title("Open Image in SnipTray")
            .add_filter("Images", &["png", "jpg", "jpeg", "bmp", "webp"]);
        if let Some(ref win) = parent {
            dialog = dialog.set_parent(win);
        }
        Ok(dialog.pick_file())
    })
    .await?;

    let Some(path) = chosen else {
        return Ok(None);
    };
    run_blocking("Open image", move || capture_item_from_path(&path))
        .await
        .map(Some)
}

#[tauri::command]
async fn open_image_path_cmd(path: String) -> Result<CaptureItem, String> {
    run_blocking("Open image", move || {
        capture_item_from_path(Path::new(&path))
    })
    .await
}

#[tauri::command]
async fn capture_fullscreen_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    auto_copy: bool,
) -> Result<CaptureItem, String> {
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }
    let capture_result = run_blocking("Fullscreen capture", || {
        std::thread::sleep(Duration::from_millis(220));
        capture_fullscreen()
    })
    .await;
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    let img = capture_result?;
    let dir = state.captures_dir.clone();
    run_blocking("Save capture", move || {
        if auto_copy {
            let _ = copy_image_to_clipboard(&img);
        }
        save_capture_to_tray(&dir, &img)
    })
    .await
}

#[tauri::command]
async fn hide_tray_widget_cmd(app: AppHandle) -> Result<(), String> {
    if let Some(tray_win) = app.get_webview_window("tray") {
        let _ = tray_win.hide();
    }
    Ok(())
}

#[tauri::command]
async fn open_editor_cmd(app: AppHandle) -> Result<(), String> {
    show_main_editor(&app);
    Ok(())
}

#[tauri::command]
async fn quit_app_cmd(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.panoramic_running.store(false, Ordering::SeqCst);
    state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
    state.panoramic_generation.fetch_add(1, Ordering::SeqCst);
    close_panoramic_border(&state.panoramic_border_hwnd);
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn quick_capture_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: String,
    auto_copy: bool,
    preview_in_editor: bool,
) -> Result<(), String> {
    state
        .preview_in_editor
        .store(preview_in_editor, Ordering::SeqCst);
    if let Some(tray_win) = app.get_webview_window("tray") {
        let _ = tray_win.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }
    if mode == "fullscreen" {
        let capture_result = run_blocking("Fullscreen capture", || {
            std::thread::sleep(Duration::from_millis(220));
            capture_fullscreen()
        })
        .await;
        let img = match capture_result {
            Ok(img) => img,
            Err(err) => {
                restore_after_capture(&app, &state);
                return Err(err);
            }
        };
        let dir = state.captures_dir.clone();
        let saved = run_blocking("Save capture", move || {
            if auto_copy {
                let _ = copy_image_to_clipboard(&img);
            }
            save_capture_to_tray(&dir, &img)
        })
        .await;
        restore_after_capture(&app, &state);
        let _ = app.emit("capture-ready", saved?);
        return Ok(());
    }
    launch_overlay(&app, &state, mode).await
}

async fn launch_overlay(
    app: &AppHandle,
    state: &State<'_, AppState>,
    mode: String,
) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("overlay") {
        let _ = existing.close();
    }
    if let Some(tray_win) = app.get_webview_window("tray") {
        let _ = tray_win.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }
    state.overlay_ready.store(false, Ordering::SeqCst);
    let capture_result = run_blocking("Overlay capture", || {
        std::thread::sleep(Duration::from_millis(220));
        capture_fullscreen()
    })
    .await;
    let img = match capture_result {
        Ok(img) => img,
        Err(err) => {
            restore_after_capture(app, state);
            return Err(err);
        }
    };
    let (w, h) = img.dimensions();
    *state.overlay_screenshot.lock().unwrap() = Some(Arc::new(img));
    *state.overlay_mode.lock().unwrap() = mode;

    // Create frameless fullscreen overlay window covering primary monitor
    let win = match WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("SnipTray Overlay")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .position(0.0, 0.0)
        .inner_size(w as f64, h as f64)
        .fullscreen(true)
        .build()
    {
        Ok(win) => win,
        Err(err) => {
            *state.overlay_screenshot.lock().unwrap() = None;
            restore_after_capture(app, state);
            return Err(format!("Failed creating overlay window: {err}"));
        }
    };
    let _ = win.set_focus();
    spawn_overlay_watchdog(app.clone(), state.overlay_ready.clone());
    Ok(())
}

/// Last-resort recovery: the overlay is created only after the main and tray
/// windows are hidden, so if its webview never finishes loading the user is left
/// with an apparently dead application. Give it a few seconds, then restore.
fn spawn_overlay_watchdog(app: AppHandle, ready: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        for _ in 0..80 {
            std::thread::sleep(Duration::from_millis(100));
            if ready.load(Ordering::SeqCst) {
                return;
            }
            if app.get_webview_window("overlay").is_none() {
                return;
            }
        }
        if ready.load(Ordering::SeqCst) {
            return;
        }
        if let Some(ov) = app.get_webview_window("overlay") {
            let _ = ov.close();
        }
        let state = app.state::<AppState>();
        *state.overlay_screenshot.lock().unwrap() = None;
        restore_after_capture(&app, &state);
        let _ = app.emit("capture-cancelled", ());
    });
}

#[tauri::command]
async fn start_overlay_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: String,
) -> Result<(), String> {
    state.preview_in_editor.store(true, Ordering::SeqCst);
    launch_overlay(&app, &state, mode).await
}

#[tauri::command]
async fn get_overlay_data_cmd(state: State<'_, AppState>) -> Result<OverlayPayload, String> {
    // Clone the Arc, then encode without holding the lock. Encoding a full-screen
    // PNG while holding it made "cancel" and the watchdog wait on the mutex.
    let (mode, img) = {
        let guard = state.overlay_screenshot.lock().unwrap();
        let img = guard
            .as_ref()
            .cloned()
            .ok_or("No overlay screenshot available")?;
        let mode = state.overlay_mode.lock().unwrap().clone();
        (mode, img)
    };
    let (width, height) = img.dimensions();
    let data_url = run_blocking("Encode overlay", move || encode_png_data_url(&img)).await?;
    Ok(OverlayPayload {
        mode,
        width,
        height,
        data_url,
    })
}

#[tauri::command]
async fn overlay_ready_cmd(state: State<'_, AppState>) -> Result<(), String> {
    state.overlay_ready.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
async fn cancel_overlay_cmd(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    *state.overlay_screenshot.lock().unwrap() = None;
    if let Some(ov) = app.get_webview_window("overlay") {
        let _ = ov.close();
    }
    restore_after_capture(&app, &state);
    let _ = app.emit("capture-cancelled", ());
    Ok(())
}

#[tauri::command]
async fn finish_overlay_selection_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    auto_copy: bool,
) -> Result<(), String> {
    let mode = state.overlay_mode.lock().unwrap().clone();
    let screenshot = state.overlay_screenshot.lock().unwrap().take();

    if let Some(ov) = app.get_webview_window("overlay") {
        let _ = ov.hide();
    }

    if width < 6 || height < 6 {
        if let Some(ov) = app.get_webview_window("overlay") {
            let _ = ov.close();
        }
        restore_after_capture(&app, &state);
        let _ = app.emit("capture-cancelled", ());
        return Ok(());
    }

    if mode == "scroll" {
        // Launch Snagit-style Manual Panoramic Capture HUD + click-through outline outside the selected box
        let res = start_panoramic_session(app.clone(), &state, x, y, width, height).await;
        if let Some(ov) = app.get_webview_window("overlay") {
            let _ = ov.close();
        }
        if let Err(err) = res {
            restore_after_capture(&app, &state);
            let _ = app.emit("capture-cancelled", ());
            return Err(err);
        }
        return Ok(());
    }

    if let Some(ov) = app.get_webview_window("overlay") {
        let _ = ov.close();
    }

    // Standard Region Capture
    let Some(full) = screenshot else {
        restore_after_capture(&app, &state);
        let _ = app.emit("capture-cancelled", ());
        return Err("Missing overlay screenshot".into());
    };
    let cx = (x.max(0) as u32).min(full.width().saturating_sub(1));
    let cy = (y.max(0) as u32).min(full.height().saturating_sub(1));
    let cw = (width as u32).min(full.width().saturating_sub(cx));
    let ch = (height as u32).min(full.height().saturating_sub(cy));
    let dir = state.captures_dir.clone();
    let saved = run_blocking("Region capture", move || {
        let cropped = crop_imm(full.as_ref(), cx, cy, cw, ch).to_image();
        if auto_copy {
            let _ = copy_image_to_clipboard(&cropped);
        }
        save_capture_to_tray(&dir, &cropped)
    })
    .await;
    restore_after_capture(&app, &state);
    let _ = app.emit("capture-ready", saved?);
    Ok(())
}

fn initial_auto_wheel_delta(height: i32) -> i32 {
    if height < 220 {
        -60
    } else if height < 450 {
        -90
    } else {
        -120
    }
}

/// Target per-frame pixel advance and wheel impulse ceiling for each speed tier (1×, 2×, 3×).
/// Even at 3× (Turbo), target advance stays at ~40% of `clean_h` (preserving ~60% overlap),
/// well below the stitcher's ~88% overlap limit so final stitch quality is identical.
fn auto_scroll_tier_limits(clean_h: u32, speed_tier: u32) -> (u32, i32) {
    match speed_tier {
        1 => (((clean_h * 17) / 100).clamp(14, 150), -190),
        3 => (((clean_h * 40) / 100).clamp(26, 380), -520),
        _ => (((clean_h * 29) / 100).clamp(20, 270), -360),
    }
}

fn cursor_over_hud(app: &AppHandle, px: i32, py: i32) -> bool {
    let Some(hud) = app.get_webview_window("panoramic") else {
        return false;
    };
    let (Ok(pos), Ok(size)) = (hud.outer_position(), hud.outer_size()) else {
        return false;
    };
    point_in_rect(px, py, pos.x, pos.y, size.width as i32, size.height as i32)
}

async fn start_panoramic_session(
    app: AppHandle,
    state: &State<'_, AppState>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    let first = run_blocking("Panoramic start", move || {
        std::thread::sleep(Duration::from_millis(160));
        capture_rect(x, y, width, height)
    })
    .await?;
    let init_w = first.width();
    let init_h = first.height();

    *state.panoramic_stitcher.lock().unwrap() = Some(PanoramicStitcher::new(first));
    let generation = state.panoramic_generation.fetch_add(1, Ordering::SeqCst) + 1;
    state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
    state.panoramic_running.store(true, Ordering::SeqCst);

    // Show click-through always-on-top outline strictly OUTSIDE the capture rect
    show_panoramic_border(x, y, width, height, state.panoramic_border_hwnd.clone());

    // Position the pre-created floating Panoramic HUD cleanly below or above the capture box
    // using physical screen pixels so it stays on-screen at any DPI scaling.
    let (screen_w, screen_h) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    let hud = match app.get_webview_window("panoramic") {
        Some(hud) => hud,
        None => {
            state.panoramic_running.store(false, Ordering::SeqCst);
            state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
            state.panoramic_generation.fetch_add(1, Ordering::SeqCst);
            close_panoramic_border(&state.panoramic_border_hwnd);
            *state.panoramic_stitcher.lock().unwrap() = None;
            return Err("Panoramic HUD window not available".into());
        }
    };
    let (hud_w, hud_h) = hud
        .outer_size()
        .map(|s| (s.width as i32, s.height as i32))
        .unwrap_or((548, 52));
    // Exclude the HUD itself from screen capture (Windows 10 2004+) so it never pollutes BitBlt frames
    if let Ok(hwnd) = hud.hwnd() {
        unsafe {
            let _ = SetWindowDisplayAffinity(hwnd.0 as _, WDA_EXCLUDEFROMCAPTURE);
        }
    }
    let (hx, hy) = if y + height + 14 + hud_h <= screen_h - 10 {
        // Below capture box
        (x.clamp(10, (screen_w - hud_w - 10).max(10)), y + height + 14)
    } else if y - hud_h - 14 >= 10 {
        // Above capture box
        (x.clamp(10, (screen_w - hud_w - 10).max(10)), y - hud_h - 14)
    } else if x + width + 14 + hud_w <= screen_w - 10 {
        // Right of tall capture box
        (x + width + 14, y.clamp(10, (screen_h - hud_h - 10).max(10)))
    } else if x - hud_w - 14 >= 10 {
        // Left of tall capture box
        (x - hud_w - 14, y.clamp(10, (screen_h - hud_h - 10).max(10)))
    } else {
        // Fallback: bottom-center of screen (still invisible to capture via WDA_EXCLUDEFROMCAPTURE)
        (
            ((screen_w - hud_w) / 2).max(10),
            (screen_h - hud_h - 14).max(10),
        )
    };
    let _ = hud.set_position(PhysicalPosition::new(hx, hy));
    let _ = hud.show();

    let _ = app.emit(
        "panoramic-auto-state",
        PanoramicAutoState {
            active: false,
            reason: None,
        },
    );
    let _ = app.emit(
        "panoramic-progress",
        PanoramicProgress {
            width: init_w,
            height: init_h,
            frames: 1,
        },
    );

    // High-rate polling loop stitching manual & closed-loop adaptive auto-scrolls in native Rust
    let running = state.panoramic_running.clone();
    let auto_scroll = state.panoramic_auto_scroll.clone();
    let auto_speed = state.panoramic_auto_speed.clone();
    let stitcher_arc = state.panoramic_stitcher.clone();
    let generation_arc = state.panoramic_generation.clone();
    let app_clone = app.clone();

    std::thread::spawn(move || {
        let mut last_warning: Option<std::time::Instant> = None;
        let mut auto_was_active = false;
        let mut auto_placed_cursor = false;
        let mut auto_started_at: Option<std::time::Instant> = None;
        let mut last_scroll_at: Option<std::time::Instant> = None;
        let mut last_advance_at = std::time::Instant::now();
        let mut brake_until: Option<std::time::Instant> = None;
        let mut stalled_scrolls: u32 = 0;
        let mut recover_up_ticks: u32 = 0;
        let mut wheel_delta = initial_auto_wheel_delta(height);
        let mut prev_elapsed = Duration::ZERO;

        while running.load(Ordering::SeqCst)
            && generation_arc.load(Ordering::SeqCst) == generation
        {
            let target_period = if auto_scroll.load(Ordering::SeqCst) {
                Duration::from_millis(20)
            } else {
                Duration::from_millis(42)
            };
            let sleep_dur = target_period
                .saturating_sub(prev_elapsed)
                .max(Duration::from_millis(4));
            std::thread::sleep(sleep_dur);
            let iter_start = std::time::Instant::now();

            if !running.load(Ordering::SeqCst)
                || generation_arc.load(Ordering::SeqCst) != generation
            {
                break;
            }

            let is_auto = auto_scroll.load(Ordering::SeqCst);
            if is_auto && !auto_was_active {
                auto_was_active = true;
                auto_placed_cursor = false;
                auto_started_at = Some(std::time::Instant::now());
                last_scroll_at = None;
                last_advance_at = std::time::Instant::now();
                brake_until = None;
                stalled_scrolls = 0;
                recover_up_ticks = 0;
                wheel_delta = initial_auto_wheel_delta(height);
            } else if !is_auto && auto_was_active {
                auto_was_active = false;
                auto_placed_cursor = false;
                auto_started_at = None;
                last_scroll_at = None;
                brake_until = None;
                stalled_scrolls = 0;
                recover_up_ticks = 0;
            }

            if let Ok(frame) = capture_rect(x, y, width, height) {
                if !running.load(Ordering::SeqCst)
                    || generation_arc.load(Ordering::SeqCst) != generation
                {
                    break;
                }
                let mut guard = stitcher_arc.lock().unwrap();
                if !running.load(Ordering::SeqCst)
                    || generation_arc.load(Ordering::SeqCst) != generation
                {
                    break;
                }
                if let Some(ref mut st) = *guard {
                    let outcome = st.add_frame(frame);
                    let calibrated = st.is_calibrated();
                    let clean_h = st.clean_height();
                    let step_dy = st.last_step_dy();
                    let tier = auto_speed.load(Ordering::SeqCst).clamp(1, 3);
                    let (target_dy, max_wheel) = auto_scroll_tier_limits(clean_h, tier);
                    wheel_delta = wheel_delta.max(max_wheel);

                    match outcome {
                        FrameOutcome::Advanced => {
                            last_warning = None;
                            stalled_scrolls = 0;
                            recover_up_ticks = 0;
                            last_advance_at = std::time::Instant::now();

                            // Closed-loop overlap governor: adapt wheel_delta to actual pixel shift
                            if is_auto && calibrated && step_dy > 0 {
                                let obs = step_dy as u32;
                                let brake_dy = ((clean_h * 54) / 100)
                                    .min(clean_h.saturating_sub(44))
                                    .max(18);
                                if obs >= brake_dy {
                                    // ABS inertia brake: pause 1 impulse so smooth-scroll settles
                                    brake_until = Some(
                                        std::time::Instant::now() + Duration::from_millis(45),
                                    );
                                    wheel_delta = ((wheel_delta * 70) / 100).min(-24);
                                } else if obs > (target_dy * 115) / 100 {
                                    wheel_delta = ((wheel_delta * 88) / 100).min(-24);
                                } else if obs < (target_dy * 82) / 100 {
                                    wheel_delta =
                                        (((wheel_delta * 120) / 100) - 10).max(max_wheel);
                                }
                            }

                            let _ = app_clone.emit(
                                "panoramic-progress",
                                PanoramicProgress {
                                    width: st.width,
                                    height: st.current_height(),
                                    frames: st.frame_count,
                                },
                            );
                        }
                        FrameOutcome::TooFast => {
                            if is_auto {
                                // Cut speed & auto-scroll slightly back up to re-lock anchor seamlessly
                                wheel_delta = ((wheel_delta * 58) / 100).min(-28);
                                if recover_up_ticks < 6 {
                                    recover_up_ticks += 1;
                                } else if auto_scroll.swap(false, Ordering::SeqCst) {
                                    auto_was_active = false;
                                    auto_placed_cursor = false;
                                    recover_up_ticks = 0;
                                    let _ = app_clone.emit(
                                        "panoramic-auto-state",
                                        PanoramicAutoState {
                                            active: false,
                                            reason: Some("too_fast".into()),
                                        },
                                    );
                                }
                            }
                            if !auto_scroll.load(Ordering::SeqCst) {
                                let should_warn = last_warning
                                    .map(|at| at.elapsed() >= Duration::from_millis(900))
                                    .unwrap_or(true);
                                if should_warn {
                                    last_warning = Some(std::time::Instant::now());
                                    let _ = app_clone.emit(
                                        "panoramic-warning",
                                        PanoramicWarning {
                                            message: "Too fast — scroll back and slow down".into(),
                                        },
                                    );
                                }
                            }
                        }
                        FrameOutcome::LimitReached => {
                            if auto_scroll.swap(false, Ordering::SeqCst) {
                                auto_was_active = false;
                                auto_placed_cursor = false;
                                recover_up_ticks = 0;
                                let _ = app_clone.emit(
                                    "panoramic-auto-state",
                                    PanoramicAutoState {
                                        active: false,
                                        reason: Some("limit".into()),
                                    },
                                );
                            }
                            let should_warn = last_warning
                                .map(|at| at.elapsed() >= Duration::from_secs(3))
                                .unwrap_or(true);
                            if should_warn {
                                last_warning = Some(std::time::Instant::now());
                                let _ = app_clone.emit(
                                    "panoramic-warning",
                                    PanoramicWarning {
                                        message: "Maximum length reached — press Stop to save"
                                            .into(),
                                    },
                                );
                            }
                        }
                        FrameOutcome::Skipped => {
                            if step_dy != 0 && recover_up_ticks > 0 {
                                // Re-anchored onto known overlapping content above max_y
                                recover_up_ticks = 0;
                                stalled_scrolls = 0;
                                last_advance_at = std::time::Instant::now();
                            }
                        }
                    }
                }
            }

            // Auto-scroll strictly within the selected area (x, y, width, height)
            if auto_scroll.load(Ordering::SeqCst)
                && running.load(Ordering::SeqCst)
                && generation_arc.load(Ordering::SeqCst) == generation
            {
                if !auto_placed_cursor {
                    // Brief grace window after clicking HUD button so mouse-up completes
                    let ready = auto_started_at
                        .map(|t| t.elapsed() >= Duration::from_millis(80))
                        .unwrap_or(true);
                    if ready {
                        let target_x = x + (width / 2);
                        let target_y = y + (height / 2);
                        set_cursor_pos(target_x, target_y);
                        auto_placed_cursor = true;
                        last_advance_at = std::time::Instant::now();
                        last_scroll_at = None;
                    }
                } else {
                    let cursor_inside = get_cursor_pos()
                        .map(|(px, py)| {
                            point_in_rect(px, py, x, y, width, height)
                                && !cursor_over_hud(&app_clone, px, py)
                        })
                        .unwrap_or(false);

                    if !cursor_inside {
                        auto_scroll.store(false, Ordering::SeqCst);
                        auto_was_active = false;
                        auto_placed_cursor = false;
                        recover_up_ticks = 0;
                        let _ = app_clone.emit(
                            "panoramic-auto-state",
                            PanoramicAutoState {
                                active: false,
                                reason: Some("cursor_left".into()),
                            },
                        );
                    } else {
                        let braking = brake_until
                            .map(|until| std::time::Instant::now() < until)
                            .unwrap_or(false);
                        let due = !braking
                            && last_scroll_at
                                .map(|t| t.elapsed() >= Duration::from_millis(38))
                                .unwrap_or(true);
                        if due {
                            if recover_up_ticks > 0 {
                                // Gentle upward recovery step to re-lock overlap after a lag spike
                                send_mouse_wheel(96);
                                last_scroll_at = Some(std::time::Instant::now());
                            } else {
                                send_mouse_wheel(wheel_delta);
                                last_scroll_at = Some(std::time::Instant::now());
                                stalled_scrolls += 1;
                                // Nudge sub-notch controls that ignore < 120 wheel deltas
                                if stalled_scrolls == 3 && wheel_delta > -130 {
                                    wheel_delta = -130;
                                }
                                if stalled_scrolls >= 18
                                    && last_advance_at.elapsed() >= Duration::from_millis(950)
                                {
                                    auto_scroll.store(false, Ordering::SeqCst);
                                    auto_was_active = false;
                                    auto_placed_cursor = false;
                                    let _ = app_clone.emit(
                                        "panoramic-auto-state",
                                        PanoramicAutoState {
                                            active: false,
                                            reason: Some("bottom".into()),
                                        },
                                    );
                                    let _ = app_clone.emit(
                                        "panoramic-warning",
                                        PanoramicWarning {
                                            message: "Reached bottom — press Stop to save".into(),
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
            }

            prev_elapsed = iter_start.elapsed();
        }
    });

    Ok(())
}

#[tauri::command]
async fn set_panoramic_auto_speed_cmd(
    state: State<'_, AppState>,
    speed: u32,
) -> Result<u32, String> {
    let clamped = speed.clamp(1, 3);
    state.panoramic_auto_speed.store(clamped, Ordering::SeqCst);
    Ok(clamped)
}

#[tauri::command]
async fn set_panoramic_auto_scroll_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<bool, String> {
    if !state.panoramic_running.load(Ordering::SeqCst) {
        state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
        return Ok(false);
    }
    state.panoramic_auto_scroll.store(enabled, Ordering::SeqCst);
    let _ = app.emit(
        "panoramic-auto-state",
        PanoramicAutoState {
            active: enabled,
            reason: None,
        },
    );
    Ok(enabled)
}

#[tauri::command]
async fn stop_panoramic_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    auto_copy: bool,
) -> Result<(), String> {
    state.panoramic_running.store(false, Ordering::SeqCst);
    state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
    state.panoramic_generation.fetch_add(1, Ordering::SeqCst);
    close_panoramic_border(&state.panoramic_border_hwnd);
    if let Some(hud) = app.get_webview_window("panoramic") {
        let _ = hud.hide();
    }
    // Bring the editor back before stitching/encoding. A long panorama used to
    // keep the windows hidden for several seconds while the PNG was compressed,
    // which looked like a freeze.
    restore_after_capture(&app, &state);

    // Take the stitcher out of the mutex so the polling thread is not blocked
    // for the whole build + encode.
    let stitcher = state.panoramic_stitcher.lock().unwrap().take();
    let Some(stitcher) = stitcher else {
        let _ = app.emit("capture-cancelled", ());
        return Ok(());
    };

    let dir = state.captures_dir.clone();
    let item = run_blocking("Panoramic export", move || {
        let img = stitcher.build_image();
        if auto_copy {
            let _ = copy_image_to_clipboard(&img);
        }
        save_capture_to_tray(&dir, &img)
    })
    .await;

    match item {
        Ok(item) => {
        let _ = app.emit("capture-ready", item);
        }
        Err(err) => {
            let _ = app.emit("capture-cancelled", ());
            return Err(err);
        }
    }
    Ok(())
}

#[tauri::command]
async fn cancel_panoramic_cmd(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.panoramic_running.store(false, Ordering::SeqCst);
    state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
    state.panoramic_generation.fetch_add(1, Ordering::SeqCst);
    close_panoramic_border(&state.panoramic_border_hwnd);
    // Free the (potentially hundreds of megabytes) stitcher off the IPC thread.
    if let Some(stitcher) = state.panoramic_stitcher.lock().unwrap().take() {
        drop(stitcher);
    }
    if let Some(hud) = app.get_webview_window("panoramic") {
        let _ = hud.hide();
    }
    restore_after_capture(&app, &state);
    let _ = app.emit("capture-cancelled", ());
    Ok(())
}

fn main() {
    enable_dpi_awareness();

    tauri::Builder::default()
        .setup(|app| {
            app.manage(AppState {
                captures_dir: resolve_captures_dir(app.handle()),
                overlay_screenshot: Mutex::new(None),
                overlay_mode: Mutex::new("region".into()),
                preview_in_editor: AtomicBool::new(true),
                tray_positioned: AtomicBool::new(false),
                panoramic_running: Arc::new(AtomicBool::new(false)),
                panoramic_auto_scroll: Arc::new(AtomicBool::new(false)),
                panoramic_auto_speed: Arc::new(AtomicU32::new(2)),
                panoramic_stitcher: Arc::new(Mutex::new(None)),
                panoramic_border_hwnd: Arc::new(AtomicIsize::new(0)),
                panoramic_generation: Arc::new(AtomicU64::new(0)),
                dialog_busy: Arc::new(AtomicBool::new(false)),
                overlay_ready: Arc::new(AtomicBool::new(false)),
            });

            let item_widget = MenuItem::with_id(
                app,
                "tray_widget",
                "Quick Capture Widget",
                true,
                None::<&str>,
            )?;
            let item_editor = MenuItem::with_id(
                app,
                "tray_editor",
                "Open SnipTray Editor",
                true,
                None::<&str>,
            )?;
            let item_quit =
                MenuItem::with_id(app, "tray_quit", "Quit SnipTray", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&item_widget, &item_editor, &item_quit])?;

            let mut builder = TrayIconBuilder::with_id("sniptray-tray")
                .menu(&menu)
                .tooltip("SnipTray — Click for Quick Capture")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_widget" => toggle_tray_widget(app),
                    "tray_editor" => show_main_editor(app),
                    "tray_quit" => {
                        let state = app.state::<AppState>();
                        state.panoramic_running.store(false, Ordering::SeqCst);
                        state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
                        state.panoramic_generation.fetch_add(1, Ordering::SeqCst);
                        close_panoramic_border(&state.panoramic_border_hwnd);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_tray_widget(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                builder = builder.icon(icon.clone());
            }
            let _tray = builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                match window.label() {
                    "panoramic" => {
                        // Keep the pre-created HUD alive and restore the main window cleanly
                        api.prevent_close();
                        state.panoramic_running.store(false, Ordering::SeqCst);
                        state.panoramic_auto_scroll.store(false, Ordering::SeqCst);
                        state.panoramic_generation.fetch_add(1, Ordering::SeqCst);
                        close_panoramic_border(&state.panoramic_border_hwnd);
                        *state.panoramic_stitcher.lock().unwrap() = None;
                        let _ = window.hide();
                        restore_after_capture(app, &state);
                        let _ = app.emit("capture-cancelled", ());
                    }
                    "tray" => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    "main" => {
                        // Minimize to Windows System Tray instead of exiting
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_recent_cmd,
            remove_recent_cmd,
            clear_recent_cmd,
            copy_image_cmd,
            save_image_cmd,
            open_image_cmd,
            open_image_path_cmd,
            load_capture_cmd,
            capture_fullscreen_cmd,
            hide_tray_widget_cmd,
            open_editor_cmd,
            quit_app_cmd,
            quick_capture_cmd,
            start_overlay_cmd,
            get_overlay_data_cmd,
            overlay_ready_cmd,
            cancel_overlay_cmd,
            finish_overlay_selection_cmd,
            set_panoramic_auto_speed_cmd,
            set_panoramic_auto_scroll_cmd,
            stop_panoramic_cmd,
            cancel_panoramic_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SnipTray");
}
