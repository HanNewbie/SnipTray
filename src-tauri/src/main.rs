#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod border;
mod capture;
mod clipboard;
mod storage;

use border::{close_panoramic_border, show_panoramic_border};
use capture::{capture_fullscreen, capture_rect, enable_dpi_awareness, PanoramicStitcher};
use clipboard::copy_image_to_clipboard;
use image::imageops::crop_imm;
use image::{ImageFormat, RgbImage};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use storage::{
    clear_all_captures, decode_data_url_to_rgb, delete_if_inside_captures, encode_png_data_url,
    list_recent_captures, save_capture_to_tray, CaptureItem,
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
    overlay_screenshot: Mutex<Option<RgbImage>>,
    overlay_mode: Mutex<String>, // "region" or "scroll"
    preview_in_editor: AtomicBool,
    tray_positioned: AtomicBool,
    panoramic_running: Arc<AtomicBool>,
    panoramic_stitcher: Arc<Mutex<Option<PanoramicStitcher>>>,
    panoramic_border_hwnd: Arc<AtomicIsize>,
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
            .unwrap_or((390, 200));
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

#[tauri::command]
fn list_recent_cmd(state: State<'_, AppState>) -> Vec<CaptureItem> {
    list_recent_captures(&state.captures_dir)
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
fn copy_image_cmd(data_url: String) -> Result<(), String> {
    let img = decode_data_url_to_rgb(&data_url)?;
    copy_image_to_clipboard(&img)
}

#[tauri::command]
fn save_image_cmd(data_url: String, default_name: String) -> Result<Option<String>, String> {
    let img = decode_data_url_to_rgb(&data_url)?;
    let chosen = rfd::FileDialog::new()
        .set_title("Save SnipTray Capture")
        .set_file_name(&default_name)
        .add_filter("PNG Image", &["png"])
        .add_filter("JPEG Image", &["jpg", "jpeg"])
        .save_file();

    let Some(path) = chosen else {
        return Ok(None);
    };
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
    Ok(Some(
        path.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
    ))
}

#[tauri::command]
fn open_image_cmd() -> Result<Option<CaptureItem>, String> {
    let chosen = rfd::FileDialog::new()
        .set_title("Open Image in SnipTray")
        .add_filter("Images", &["png", "jpg", "jpeg", "bmp", "webp"])
        .pick_file();

    let Some(path) = chosen else {
        return Ok(None);
    };
    let img = image::open(&path)
        .map_err(|e| format!("Could not open image: {e}"))?
        .to_rgb8();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "Opened Image".into());
    Ok(Some(CaptureItem {
        id: format!("open_{}", chrono::Local::now().timestamp_millis()),
        title: name,
        filepath: path.to_string_lossy().to_string(),
        width: img.width(),
        height: img.height(),
        data_url: encode_png_data_url(&img)?,
    }))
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
    std::thread::sleep(Duration::from_millis(220));
    let img = capture_fullscreen()?;
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    if auto_copy {
        let _ = copy_image_to_clipboard(&img);
    }
    save_capture_to_tray(&state.captures_dir, &img)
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
        std::thread::sleep(Duration::from_millis(220));
        let img = capture_fullscreen()?;
        if auto_copy {
            let _ = copy_image_to_clipboard(&img);
        }
        let item = save_capture_to_tray(&state.captures_dir, &img)?;
        let _ = app.emit("capture-ready", item);
        if preview_in_editor {
            show_main_editor(&app);
        }
        return Ok(());
    }
    launch_overlay(&app, &state, mode)
}

fn launch_overlay(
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
    std::thread::sleep(Duration::from_millis(220));
    let img = capture_fullscreen()?;
    let (w, h) = img.dimensions();
    *state.overlay_screenshot.lock().unwrap() = Some(img);
    *state.overlay_mode.lock().unwrap() = mode;

    // Create frameless fullscreen overlay window covering primary monitor
    let win = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("SnipTray Overlay")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .position(0.0, 0.0)
        .inner_size(w as f64, h as f64)
        .fullscreen(true)
        .build()
        .map_err(|e| format!("Failed creating overlay window: {e}"))?;
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
async fn start_overlay_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: String,
) -> Result<(), String> {
    state.preview_in_editor.store(true, Ordering::SeqCst);
    launch_overlay(&app, &state, mode)
}

#[tauri::command]
fn get_overlay_data_cmd(state: State<'_, AppState>) -> Result<OverlayPayload, String> {
    let guard = state.overlay_screenshot.lock().unwrap();
    let img = guard.as_ref().ok_or("No overlay screenshot available")?;
    let mode = state.overlay_mode.lock().unwrap().clone();
    Ok(OverlayPayload {
        mode,
        width: img.width(),
        height: img.height(),
        data_url: encode_png_data_url(img)?,
    })
}

#[tauri::command]
async fn cancel_overlay_cmd(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    *state.overlay_screenshot.lock().unwrap() = None;
    if let Some(ov) = app.get_webview_window("overlay") {
        let _ = ov.close();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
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
        if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.show();
            let _ = main_win.set_focus();
        }
        let _ = app.emit("capture-cancelled", ());
        return Ok(());
    }

    if mode == "scroll" {
        // Launch Snagit-style Manual Panoramic Capture HUD + click-through outline outside the selected box
        let res = start_panoramic_session(app.clone(), &state, x, y, width, height);
        if let Some(ov) = app.get_webview_window("overlay") {
            let _ = ov.close();
        }
        if res.is_err() {
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = main_win.show();
                let _ = main_win.set_focus();
            }
        }
        return res;
    }

    if let Some(ov) = app.get_webview_window("overlay") {
        let _ = ov.close();
    }

    // Standard Region Capture
    let full = screenshot.ok_or("Missing overlay screenshot")?;
    let cx = (x.max(0) as u32).min(full.width().saturating_sub(1));
    let cy = (y.max(0) as u32).min(full.height().saturating_sub(1));
    let cw = (width as u32).min(full.width().saturating_sub(cx));
    let ch = (height as u32).min(full.height().saturating_sub(cy));
    let cropped = crop_imm(&full, cx, cy, cw, ch).to_image();

    if auto_copy {
        let _ = copy_image_to_clipboard(&cropped);
    }
    let item = save_capture_to_tray(&state.captures_dir, &cropped)?;
    if state.preview_in_editor.load(Ordering::SeqCst) {
        show_main_editor(&app);
    }
    let _ = app.emit("capture-ready", item);
    Ok(())
}

fn start_panoramic_session(
    app: AppHandle,
    state: &State<'_, AppState>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    std::thread::sleep(Duration::from_millis(160));
    let first = capture_rect(x, y, width, height)?;
    let init_w = first.width();
    let init_h = first.height();

    *state.panoramic_stitcher.lock().unwrap() = Some(PanoramicStitcher::new(first));
    state.panoramic_running.store(true, Ordering::SeqCst);

    // Show click-through always-on-top outline strictly OUTSIDE the capture rect
    show_panoramic_border(x, y, width, height, state.panoramic_border_hwnd.clone());

    // Position the pre-created floating Panoramic HUD cleanly below or above the capture box
    // using physical screen pixels so it stays on-screen at any DPI scaling.
    let (screen_w, screen_h) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    let hud = app
        .get_webview_window("panoramic")
        .ok_or_else(|| "Panoramic HUD window not available".to_string())?;
    let (hud_w, hud_h) = hud
        .outer_size()
        .map(|s| (s.width as i32, s.height as i32))
        .unwrap_or((430, 52));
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
        "panoramic-progress",
        PanoramicProgress {
            width: init_w,
            height: init_h,
            frames: 1,
        },
    );

    // Background polling loop (55ms) stitching manual scrolls in native Rust
    let running = state.panoramic_running.clone();
    let stitcher_arc = state.panoramic_stitcher.clone();
    let app_clone = app.clone();

    std::thread::spawn(move || {
        while running.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(55));
            if !running.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(frame) = capture_rect(x, y, width, height) {
                let mut guard = stitcher_arc.lock().unwrap();
                if let Some(ref mut st) = *guard {
                    if st.add_frame(frame) {
                        let _ = app_clone.emit(
                            "panoramic-progress",
                            PanoramicProgress {
                                width: st.width,
                                height: st.current_height(),
                                frames: st.frame_count,
                            },
                        );
                    }
                }
            }
        }
    });

    Ok(())
}

#[tauri::command]
async fn stop_panoramic_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    auto_copy: bool,
) -> Result<(), String> {
    state.panoramic_running.store(false, Ordering::SeqCst);
    close_panoramic_border(&state.panoramic_border_hwnd);
    if let Some(hud) = app.get_webview_window("panoramic") {
        let _ = hud.hide();
    }
    let stitched = {
        let mut guard = state.panoramic_stitcher.lock().unwrap();
        guard.take().map(|st| st.build_image())
    };

    if state.preview_in_editor.load(Ordering::SeqCst) {
        show_main_editor(&app);
    }

    if let Some(img) = stitched {
        if auto_copy {
            let _ = copy_image_to_clipboard(&img);
        }
        let item = save_capture_to_tray(&state.captures_dir, &img)?;
        let _ = app.emit("capture-ready", item);
    } else {
        let _ = app.emit("capture-cancelled", ());
    }
    Ok(())
}

#[tauri::command]
async fn cancel_panoramic_cmd(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.panoramic_running.store(false, Ordering::SeqCst);
    close_panoramic_border(&state.panoramic_border_hwnd);
    *state.panoramic_stitcher.lock().unwrap() = None;
    if let Some(hud) = app.get_webview_window("panoramic") {
        let _ = hud.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    let _ = app.emit("capture-cancelled", ());
    Ok(())
}

fn main() {
    enable_dpi_awareness();

    let captures_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("captures")))
        .unwrap_or_else(|| PathBuf::from("captures"));

    tauri::Builder::default()
        .manage(AppState {
            captures_dir,
            overlay_screenshot: Mutex::new(None),
            overlay_mode: Mutex::new("region".into()),
            preview_in_editor: AtomicBool::new(true),
            tray_positioned: AtomicBool::new(false),
            panoramic_running: Arc::new(AtomicBool::new(false)),
            panoramic_stitcher: Arc::new(Mutex::new(None)),
            panoramic_border_hwnd: Arc::new(AtomicIsize::new(0)),
        })
        .setup(|app| {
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
                        close_panoramic_border(&state.panoramic_border_hwnd);
                        *state.panoramic_stitcher.lock().unwrap() = None;
                        let _ = window.hide();
                        if state.preview_in_editor.load(Ordering::SeqCst) {
                            show_main_editor(app);
                        }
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
            capture_fullscreen_cmd,
            hide_tray_widget_cmd,
            open_editor_cmd,
            quit_app_cmd,
            quick_capture_cmd,
            start_overlay_cmd,
            get_overlay_data_cmd,
            cancel_overlay_cmd,
            finish_overlay_selection_cmd,
            stop_panoramic_cmd,
            cancel_panoramic_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SnipTray");
}
