use image::imageops::crop_imm;
use image::{Rgb, RgbImage};
use serde::Serialize;
use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, RECT};
use windows_sys::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject,
    EnumDisplayMonitors, GetDC, GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, DIB_RGB_COLORS, HDC, HMONITOR, SRCCOPY,
};
use windows_sys::Win32::System::Threading::GetCurrentProcessId;
use windows_sys::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_WHEEL, MOUSEINPUT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetCursorPos, GetSystemMetrics, GetWindowLongW, GetWindowRect,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetCursorPos, GWL_EXSTYLE,
    SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

pub fn enable_dpi_awareness() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// Capture a specific screen box (x, y, width, height) in physical screen pixels via Win32 GDI BitBlt.
pub fn capture_rect(x: i32, y: i32, width: i32, height: i32) -> Result<RgbImage, String> {
    if width <= 0 || height <= 0 {
        return Err("Capture dimensions must be positive".into());
    }
    unsafe {
        let hdc_screen = GetDC(std::ptr::null_mut());
        if hdc_screen.is_null() {
            return Err("GetDC failed".into());
        }
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        if hdc_mem.is_null() {
            ReleaseDC(std::ptr::null_mut(), hdc_screen);
            return Err("CreateCompatibleDC failed".into());
        }
        let hbm = CreateCompatibleBitmap(hdc_screen, width, height);
        if hbm.is_null() {
            DeleteDC(hdc_mem);
            ReleaseDC(std::ptr::null_mut(), hdc_screen);
            return Err("CreateCompatibleBitmap failed".into());
        }
        let old = SelectObject(hdc_mem, hbm as _);
        let ok = BitBlt(hdc_mem, 0, 0, width, height, hdc_screen, x, y, SRCCOPY);

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [std::mem::zeroed()],
        };

        let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = if ok != 0 {
            GetDIBits(
                hdc_mem,
                hbm,
                0,
                height as u32,
                bgra.as_mut_ptr() as _,
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        SelectObject(hdc_mem, old);
        DeleteObject(hbm as _);
        DeleteDC(hdc_mem);
        ReleaseDC(std::ptr::null_mut(), hdc_screen);

        if ok == 0 || lines == 0 {
            return Err("Screen BitBlt/GetDIBits failed".into());
        }

        let mut rgb = vec![0u8; (width as usize) * (height as usize) * 3];
        for (i, chunk) in bgra.chunks_exact(4).enumerate() {
            rgb[i * 3] = chunk[2];     // R
            rgb[i * 3 + 1] = chunk[1]; // G
            rgb[i * 3 + 2] = chunk[0]; // B
        }
        RgbImage::from_raw(width as u32, height as u32, rgb)
            .ok_or_else(|| "Failed constructing RgbImage".into())
    }
}

/// Returns the virtual desktop bounds `(x, y, width, height)` in physical screen pixels
/// spanning all connected monitors.
pub fn virtual_screen_bounds() -> (i32, i32, i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if vw > 0 && vh > 0 {
            (vx, vy, vw, vh)
        } else {
            (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN))
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct WindowSnapRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub title: String,
}

unsafe extern "system" fn monitor_enum_proc(
    _hmonitor: HMONITOR,
    _hdc: HDC,
    lprc: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    if !lprc.is_null() && lparam != 0 {
        let rc = *lprc;
        let w = rc.right - rc.left;
        let h = rc.bottom - rc.top;
        if w > 0 && h > 0 {
            let list = &mut *(lparam as *mut Vec<MonitorRect>);
            list.push(MonitorRect {
                x: rc.left,
                y: rc.top,
                width: w,
                height: h,
            });
        }
    }
    1
}

/// Enumerate physical bounds of every connected display monitor so each monitor
/// gets its own native-DPI overlay window without cross-DPI scaling drift.
pub fn enumerate_monitors() -> Vec<MonitorRect> {
    let mut monitors: Vec<MonitorRect> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(monitor_enum_proc),
            (&mut monitors as *mut Vec<MonitorRect>) as LPARAM,
        );
    }
    if monitors.is_empty() {
        let (vx, vy, vw, vh) = virtual_screen_bounds();
        monitors.push(MonitorRect {
            x: vx,
            y: vy,
            width: vw,
            height: vh,
        });
    }
    monitors
}

struct WindowEnumCtx {
    own_pid: u32,
    out: Vec<WindowSnapRect>,
}

unsafe extern "system" fn window_enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if lparam == 0 || hwnd.is_null() {
        return 1;
    }
    if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
        return 1;
    }
    let ctx = &mut *(lparam as *mut WindowEnumCtx);
    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if pid == ctx.own_pid {
        return 1;
    }

    let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if (ex_style & WS_EX_TOOLWINDOW) != 0 || (ex_style & WS_EX_TRANSPARENT) != 0 {
        return 1;
    }

    let mut cloaked: u32 = 0;
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        (&mut cloaked as *mut u32) as *mut _,
        std::mem::size_of::<u32>() as u32,
    ) == 0
        && cloaked != 0
    {
        return 1;
    }

    let mut cls_buf = [0u16; 64];
    let cls_len = GetClassNameW(hwnd, cls_buf.as_mut_ptr(), cls_buf.len() as i32);
    if cls_len > 0 {
        let cls = String::from_utf16_lossy(&cls_buf[..cls_len as usize]);
        if matches!(
            cls.as_str(),
            "Progman" | "WorkerW" | "Windows.UI.Core.CoreWindow"
        ) {
            return 1;
        }
    }

    let mut rc = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let dwm_ok = DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        (&mut rc as *mut RECT) as *mut _,
        std::mem::size_of::<RECT>() as u32,
    ) == 0;
    if !dwm_ok && GetWindowRect(hwnd, &mut rc) == 0 {
        return 1;
    }

    let w = rc.right - rc.left;
    let h = rc.bottom - rc.top;
    if w < 48 || h < 32 {
        return 1;
    }

    let mut title_buf = [0u16; 160];
    let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
    let title = if title_len > 0 {
        String::from_utf16_lossy(&title_buf[..title_len as usize])
            .trim()
            .to_string()
    } else {
        String::new()
    };

    ctx.out.push(WindowSnapRect {
        x: rc.left,
        y: rc.top,
        width: w,
        height: h,
        title,
    });
    1
}

/// Snapshot visible top-level windows in front-to-back Z-order for 1-click Window Snap.
pub fn enumerate_visible_windows() -> Vec<WindowSnapRect> {
    let mut ctx = WindowEnumCtx {
        own_pid: unsafe { GetCurrentProcessId() },
        out: Vec::with_capacity(24),
    };
    unsafe {
        let _ = EnumWindows(
            Some(window_enum_proc),
            (&mut ctx as *mut WindowEnumCtx) as LPARAM,
        );
    }
    ctx.out
}

pub fn capture_virtual_desktop() -> Result<(RgbImage, i32, i32), String> {
    let (vx, vy, vw, vh) = virtual_screen_bounds();
    let img = capture_rect(vx, vy, vw, vh)?;
    Ok((img, vx, vy))
}

pub fn capture_fullscreen() -> Result<RgbImage, String> {
    let (vx, vy, vw, vh) = virtual_screen_bounds();
    capture_rect(vx, vy, vw, vh)
}

/// Returns the current cursor position in physical screen pixels.
pub fn get_cursor_pos() -> Option<(i32, i32)> {
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) != 0 {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }
}

/// Moves the mouse cursor to `(x, y)` in physical screen pixels.
pub fn set_cursor_pos(x: i32, y: i32) -> bool {
    unsafe { SetCursorPos(x, y) != 0 }
}

/// Returns true when `(px, py)` lies strictly inside the rectangle `(x, y, width, height)`.
pub fn point_in_rect(px: i32, py: i32, x: i32, y: i32, width: i32, height: i32) -> bool {
    width > 0 && height > 0 && px >= x && px < x + width && py >= y && py < y + height
}

/// Sends a vertical mouse wheel scroll event via Win32 `SendInput`.
/// Negative `wheel_delta` scrolls down (e.g., `-120` = one standard wheel notch).
pub fn send_mouse_wheel(wheel_delta: i32) -> bool {
    unsafe {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: wheel_delta as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) == 1
    }
}

/// Fast 1D horizontal box-downsampled grayscale strip directly from `img`'s raw RGB buffer
/// over columns `[x1..x2)` and rows `[y_offset..y_offset + slice_h)`, avoiding intermediate
/// full-frame crops and 2D floating-point resamplers.
fn to_gray_strip_sub(
    img: &RgbImage,
    x1: u32,
    x2: u32,
    y_offset: u32,
    slice_h: u32,
    target_w: u32,
) -> Vec<u8> {
    let img_w = img.width() as usize;
    let x1_u = (x1 as usize).min(img_w);
    let x2_u = (x2 as usize).min(img_w).max(x1_u);
    let src_w = x2_u.saturating_sub(x1_u);
    let tw = target_w as usize;
    let sh = slice_h as usize;
    if src_w == 0 || tw == 0 || sh == 0 {
        return vec![0u8; tw * sh];
    }

    let spans: Vec<(usize, usize)> = (0..tw)
        .map(|tx| {
            let s0 = x1_u + (tx * src_w) / tw;
            let s1 = (x1_u + ((tx + 1) * src_w) / tw).max(s0 + 1).min(x2_u);
            (s0, s1)
        })
        .collect();

    let raw = img.as_raw();
    let row_stride = img_w * 3;
    let y0 = y_offset as usize;
    let mut out = vec![0u8; tw * sh];

    for ry in 0..sh {
        let row_base = (y0 + ry) * row_stride;
        let out_row = &mut out[ry * tw..(ry + 1) * tw];
        for (tx, &(s0, s1)) in spans.iter().enumerate() {
            let mut sum: u32 = 0;
            let mut idx = row_base + s0 * 3;
            let end = row_base + s1 * 3;
            while idx < end {
                let r = raw[idx] as u32;
                let g = raw[idx + 1] as u32;
                let b = raw[idx + 2] as u32;
                sum += (77 * r + 150 * g + 29 * b) >> 8;
                idx += 3;
            }
            out_row[tx] = (sum / ((s1 - s0) as u32)) as u8;
        }
    }
    out
}

fn row_mad(a: &[u8], b: &[u8], w: usize, rows_a: &[usize], rows_b: &[usize]) -> f64 {
    if rows_a.is_empty() || w == 0 {
        return 255.0;
    }
    let mut total: u64 = 0;
    for (&ra, &rb) in rows_a.iter().zip(rows_b.iter()) {
        let sa = &a[ra * w..(ra + 1) * w];
        let sb = &b[rb * w..(rb + 1) * w];
        for (&pa, &pb) in sa.iter().zip(sb.iter()) {
            total += pa.abs_diff(pb).min(40) as u64;
        }
    }
    total as f64 / (rows_a.len() * w) as f64
}

/// Detect sticky/fixed header & footer bands (e.g. fixed chat input box) that did not move on scroll.
pub fn detect_static_bands(prev: &RgbImage, next: &RgbImage) -> (u32, u32) {
    let (w, h) = prev.dimensions();
    if next.dimensions() != (w, h) || h < 40 || w < 20 {
        return (0, 0);
    }
    let x1 = (w as f64 * 0.04) as u32;
    let x2 = ((w as f64 * 0.92) as u32).max(x1 + 10).min(w);
    let tw = (x2 - x1).min(90);

    let b1 = to_gray_strip_sub(prev, x1, x2, 0, h, tw);
    let b2 = to_gray_strip_sub(next, x1, x2, 0, h, tw);
    let tw_u = tw as usize;
    let h_u = h as usize;

    let mut row_diffs = vec![0.0f64; h_u];
    let mut total_diff = 0.0f64;
    for y in 0..h_u {
        let mut s: u64 = 0;
        let off = y * tw_u;
        for x in 0..tw_u {
            s += b1[off + x].abs_diff(b2[off + x]) as u64;
        }
        let d = s as f64 / tw_u as f64;
        row_diffs[y] = d;
        total_diff += d;
    }

    if total_diff / (h_u as f64) < 1.5 {
        return (0, 0);
    }

    let max_band = (h_u as f64 * 0.28) as usize;
    let threshold = 2.0;

    let mut top_static = 0usize;
    while top_static < max_band && row_diffs[top_static] < threshold {
        top_static += 1;
    }

    let mut bot_static = 0usize;
    while bot_static < max_band && row_diffs[h_u - 1 - bot_static] < threshold {
        bot_static += 1;
    }

    if top_static + bot_static > h_u.saturating_sub((h_u / 3).max(60)) {
        return (0, 0);
    }
    (top_static as u32, bot_static as u32)
}

fn match_vertical_down(
    b1_c: &[u8],
    b2_c: &[u8],
    b1_f: &[u8],
    b2_f: &[u8],
    coarse_w: usize,
    fine_w: usize,
    h: usize,
    active_rows: &[usize],
) -> (usize, f64) {
    let min_overlap = (h / 5).clamp(24, 40);
    if h <= min_overlap + 1 {
        return (0, 255.0);
    }
    let max_dy = h - min_overlap;

    let pick_rows = |dy: usize, limit: usize| -> (Vec<usize>, Vec<usize>) {
        let ov = h - dy;
        let content: Vec<usize> = active_rows
            .iter()
            .copied()
            .filter(|&r| r >= dy && r < h)
            .map(|r| r - dy)
            .collect();
        if content.len() >= 6 {
            let chosen_b: Vec<usize> = if content.len() > limit {
                let stride = content.len() as f64 / limit as f64;
                (0..limit).map(|i| content[(i as f64 * stride) as usize]).collect()
            } else {
                content
            };
            let chosen_a: Vec<usize> = chosen_b.iter().map(|&rb| dy + rb).collect();
            return (chosen_a, chosen_b);
        }
        let n = limit.min(ov);
        let stride = ov as f64 / n as f64;
        let chosen_b: Vec<usize> = (0..n).map(|i| (i as f64 * stride) as usize).collect();
        let chosen_a: Vec<usize> = chosen_b.iter().map(|&rb| dy + rb).collect();
        (chosen_a, chosen_b)
    };

    let mut coarse: Vec<(f64, usize)> = Vec::with_capacity(max_dy);
    for dy in 1..=max_dy {
        let (ra, rb) = pick_rows(dy, 24);
        let score = row_mad(b1_c, b2_c, coarse_w, &ra, &rb);
        coarse.push((score, dy));
    }
    coarse.sort_by(|a, b| a.0.total_cmp(&b.0));

    let mut candidates: Vec<usize> = Vec::with_capacity(10);
    for &(_, dy) in &coarse {
        if candidates.iter().all(|&c| c.abs_diff(dy) >= 5) {
            candidates.push(dy);
            if candidates.len() >= 10 {
                break;
            }
        }
    }

    let mut checked = std::collections::HashSet::new();
    let mut best_dy = 0usize;
    let mut best_score = 255.0f64;

    for cand in candidates {
        let lo = cand.saturating_sub(4).max(1);
        let hi = (cand + 4).min(max_dy);
        for dy in lo..=hi {
            if !checked.insert(dy) {
                continue;
            }
            let ov = h - dy;
            let total_px = ov * fine_w;
            if total_px == 0 {
                continue;
            }
            let mut sum_diff: u64 = 0;
            let mut matched_px = 0usize;
            for rb in 0..ov {
                let sa = &b1_f[(dy + rb) * fine_w..(dy + rb + 1) * fine_w];
                let sb = &b2_f[rb * fine_w..(rb + 1) * fine_w];
                for (&pa, &pb) in sa.iter().zip(sb.iter()) {
                    let d = pa.abs_diff(pb);
                    // Cap per-pixel outlier diff (e.g. hover highlight / cursor) at 40
                    sum_diff += d.min(40) as u64;
                    if d <= 20 {
                        matched_px += 1;
                    }
                }
            }
            let score = sum_diff as f64 / total_px as f64;
            if score > 18.0 || (matched_px as f64 / total_px as f64) < 0.65 {
                continue;
            }

            // Verify textured/content rows actually align (eliminates fake background-only matches)
            let content_b: Vec<usize> = active_rows
                .iter()
                .copied()
                .filter(|&r| r >= dy && r < h)
                .map(|r| r - dy)
                .collect();
            let mut rank_score = score;
            if !content_b.is_empty() {
                let mut c_errs = Vec::with_capacity(content_b.len());
                for &rb in &content_b {
                    let sa = &b1_f[(dy + rb) * fine_w..(dy + rb + 1) * fine_w];
                    let sb = &b2_f[rb * fine_w..(rb + 1) * fine_w];
                    let mut c_sum: u64 = 0;
                    for (&pa, &pb) in sa.iter().zip(sb.iter()) {
                        c_sum += pa.abs_diff(pb) as u64;
                    }
                    c_errs.push(c_sum as f64 / fine_w as f64);
                }
                c_errs.sort_by(|a, b| a.total_cmp(b));
                let median_c_err = c_errs[c_errs.len() / 2];
                if median_c_err > 16.0 {
                    continue;
                }
                rank_score = score * 0.5 + median_c_err * 0.5;
            }

            if rank_score < best_score {
                best_score = rank_score;
                best_dy = dy;
            }
        }
    }

    if best_dy == 0 {
        return (0, 255.0);
    }

    // Compare against zero-shift capped error over the SAME `ov` rows so localized changes
    // (like a hovered bar) are weighted equally
    let ov = h - best_dy;
    let mut zero_diff: u64 = 0;
    for rb in 0..ov {
        let sa = &b1_f[rb * fine_w..(rb + 1) * fine_w];
        let sb = &b2_f[rb * fine_w..(rb + 1) * fine_w];
        for (&pa, &pb) in sa.iter().zip(sb.iter()) {
            zero_diff += (pa.abs_diff(pb).min(40)) as u64;
        }
    }
    let zero_score = zero_diff as f64 / (ov * fine_w) as f64;
    if best_score >= zero_score {
        return (0, 255.0);
    }

    (best_dy, best_score)
}

struct MatchBuffers {
    b1_c: Vec<u8>,
    b2_c: Vec<u8>,
    b1_f: Vec<u8>,
    b2_f: Vec<u8>,
    coarse_w: usize,
    fine_w: usize,
    h: usize,
    active1: Vec<usize>,
    active2: Vec<usize>,
}

enum MatchPrep {
    Invalid,
    NoChange,
    Ready(MatchBuffers),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrollDetection {
    NoChange,
    Invalid,
    NoMatch,
    Delta(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignedScrollDetection {
    NoChange,
    Invalid,
    NoMatch,
    Delta(i32),
}

/// Result of feeding one captured frame to the panoramic stitcher.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameOutcome {
    /// New content was appended to the panorama.
    Advanced,
    /// Nothing new (no scroll, tiny movement, or scrolling back over known content).
    Skipped,
    /// The viewport moved too far for a reliable overlap. The stitcher keeps its
    /// previous anchor so the user can scroll back and recover.
    TooFast,
    /// The panorama reached [`MAX_STITCH_HEIGHT`]; further frames are ignored so
    /// the stitched bitmap cannot grow until the app runs out of memory.
    LimitReached,
}

/// Hard ceiling for stitched panoramas. A 1920px-wide RGB panorama at this
/// height is already ~160 MB, and the webview keeps a decoded copy plus a canvas
/// of the same size. Growing past this used to exhaust GPU memory and freeze the
/// editor until it was reloaded, so the stitcher stops instead.
pub const MAX_STITCH_HEIGHT: u32 = 28_000;

fn prepare_match_buffers_sub(
    prev: &RgbImage,
    next: &RgbImage,
    y_offset: u32,
    slice_h: u32,
) -> MatchPrep {
    let (w, full_h) = prev.dimensions();
    if next.dimensions() != (w, full_h)
        || y_offset.saturating_add(slice_h) > full_h
        || slice_h < 32
        || w < 20
    {
        return MatchPrep::Invalid;
    }
    let x1 = (w as f64 * 0.04) as u32;
    let x2 = ((w as f64 * 0.92) as u32).max(x1 + 10).min(w);
    let coarse_w = (x2 - x1).min(48);
    let fine_w = (x2 - x1).min(100);

    let b1_c = to_gray_strip_sub(prev, x1, x2, y_offset, slice_h, coarse_w);
    let b2_c = to_gray_strip_sub(next, x1, x2, y_offset, slice_h, coarse_w);

    let total_diff: u64 = b1_c
        .iter()
        .zip(b2_c.iter())
        .map(|(&a, &b)| a.abs_diff(b) as u64)
        .sum();
    if (total_diff as f64 / b1_c.len() as f64) < 0.8 {
        return MatchPrep::NoChange;
    }

    let b1_f = to_gray_strip_sub(prev, x1, x2, y_offset, slice_h, fine_w);
    let b2_f = to_gray_strip_sub(next, x1, x2, y_offset, slice_h, fine_w);

    let cw = coarse_w as usize;
    let hu = slice_h as usize;
    let find_active = |buf: &[u8]| -> Vec<usize> {
        (0..hu)
            .filter(|&y| {
                let row = &buf[y * cw..(y + 1) * cw];
                let mn = *row.iter().min().unwrap_or(&0);
                let mx = *row.iter().max().unwrap_or(&0);
                mx.saturating_sub(mn) >= 14
            })
            .collect()
    };

    MatchPrep::Ready(MatchBuffers {
        active1: find_active(&b1_c),
        active2: find_active(&b2_c),
        b1_c,
        b2_c,
        b1_f,
        b2_f,
        coarse_w: cw,
        fine_w: fine_w as usize,
        h: hu,
    })
}

fn find_vertical_scroll_delta_sub(
    prev: &RgbImage,
    next: &RgbImage,
    y_offset: u32,
    slice_h: u32,
) -> ScrollDetection {
    let mb = match prepare_match_buffers_sub(prev, next, y_offset, slice_h) {
        MatchPrep::Invalid => return ScrollDetection::Invalid,
        MatchPrep::NoChange => return ScrollDetection::NoChange,
        MatchPrep::Ready(mb) => mb,
    };
    let (dy, _) = match_vertical_down(
        &mb.b1_c,
        &mb.b2_c,
        &mb.b1_f,
        &mb.b2_f,
        mb.coarse_w,
        mb.fine_w,
        mb.h,
        &mb.active1,
    );
    if dy == 0 {
        ScrollDetection::NoMatch
    } else {
        ScrollDetection::Delta(dy as u32)
    }
}

fn find_signed_scroll_delta_sub(
    prev: &RgbImage,
    next: &RgbImage,
    y_offset: u32,
    slice_h: u32,
) -> SignedScrollDetection {
    let mb = match prepare_match_buffers_sub(prev, next, y_offset, slice_h) {
        MatchPrep::Invalid => return SignedScrollDetection::Invalid,
        MatchPrep::NoChange => return SignedScrollDetection::NoChange,
        MatchPrep::Ready(mb) => mb,
    };
    let (dy_down, score_down) = match_vertical_down(
        &mb.b1_c,
        &mb.b2_c,
        &mb.b1_f,
        &mb.b2_f,
        mb.coarse_w,
        mb.fine_w,
        mb.h,
        &mb.active1,
    );
    let (dy_up, score_up) = match_vertical_down(
        &mb.b2_c,
        &mb.b1_c,
        &mb.b2_f,
        &mb.b1_f,
        mb.coarse_w,
        mb.fine_w,
        mb.h,
        &mb.active2,
    );

    if dy_down > 0 && (dy_up == 0 || score_down <= score_up) {
        SignedScrollDetection::Delta(dy_down as i32)
    } else if dy_up > 0 {
        SignedScrollDetection::Delta(-(dy_up as i32))
    } else {
        SignedScrollDetection::NoMatch
    }
}

/// Incremental Snagit-style vertical panoramic stitcher with sticky header/footer removal,
/// clean middle-seam stitching (eliminating floating ↓ buttons/fades), and bidirectional tracking.
pub struct PanoramicStitcher {
    first_frame: RgbImage,
    last_frame: RgbImage,
    pub width: u32,
    pub height: u32,
    static_top: Option<u32>,
    static_bottom: Option<u32>,
    safe_top: u32,
    seam_y: u32,
    body_slices: Vec<RgbImage>,
    tail_slice: Option<RgbImage>,
    current_y: i32,
    max_y: i32,
    last_step_dy: i32,
    pub frame_count: usize,
}

impl PanoramicStitcher {
    pub fn new(first_frame: RgbImage) -> Self {
        let (width, height) = first_frame.dimensions();
        Self {
            last_frame: first_frame.clone(),
            first_frame,
            width,
            height,
            static_top: None,
            static_bottom: None,
            safe_top: 0,
            seam_y: height,
            body_slices: Vec::new(),
            tail_slice: None,
            current_y: 0,
            max_y: 0,
            last_step_dy: 0,
            frame_count: 1,
        }
    }

    pub fn is_calibrated(&self) -> bool {
        self.static_top.is_some() && self.static_bottom.is_some()
    }

    pub fn clean_height(&self) -> u32 {
        if self.is_calibrated() {
            self.seam_y.saturating_sub(self.safe_top).max(40)
        } else {
            ((self.height as f64 * 0.68) as u32).max(40)
        }
    }

    pub fn last_step_dy(&self) -> i32 {
        self.last_step_dy
    }

    fn compute_clean_zone(inner_h: u32) -> (u32, u32) {
        let safe_top = if inner_h >= 120 {
            ((inner_h as f64 * 0.05) as u32).min(20)
        } else {
            0
        };
        let safe_bot = if inner_h >= 140 {
            ((inner_h as f64 * 0.24) as u32).min(96)
        } else {
            0
        };
        let seam_y = inner_h.saturating_sub(safe_bot).max(safe_top + 40).min(inner_h);
        (safe_top, seam_y)
    }

    pub fn add_frame(&mut self, curr: RgbImage) -> FrameOutcome {
        self.last_step_dy = 0;
        if curr.dimensions() != (self.width, self.height) {
            return FrameOutcome::Skipped;
        }

        if self.static_top.is_none() || self.static_bottom.is_none() {
            let (top_b, bot_b) = detect_static_bands(&self.last_frame, &curr);
            let inner_h = self.height.saturating_sub(top_b + bot_b);
            if inner_h < 60 {
                return FrameOutcome::Skipped;
            }

            let (safe_top, seam_y) = Self::compute_clean_zone(inner_h);
            let clean_h = seam_y.saturating_sub(safe_top);
            let clean_y0 = top_b + safe_top;

            let dy = match find_vertical_scroll_delta_sub(
                &self.last_frame,
                &curr,
                clean_y0,
                clean_h,
            ) {
                ScrollDetection::Delta(dy) => dy,
                ScrollDetection::NoChange | ScrollDetection::Invalid => {
                    return FrameOutcome::Skipped
                }
                ScrollDetection::NoMatch => return FrameOutcome::TooFast,
            };
            if dy < 6 {
                return FrameOutcome::Skipped;
            }
            if dy > clean_h {
                return FrameOutcome::TooFast;
            }
            if self.current_height().saturating_add(dy) > MAX_STITCH_HEIGHT {
                return FrameOutcome::LimitReached;
            }

            self.static_top = Some(top_b);
            self.static_bottom = Some(bot_b);
            self.safe_top = safe_top;
            self.seam_y = seam_y;

            self.body_slices
                .push(crop_imm(&self.last_frame, 0, top_b, self.width, seam_y).to_image());
            self.body_slices
                .push(crop_imm(&curr, 0, top_b + seam_y - dy, self.width, dy).to_image());
            self.tail_slice = Some(
                crop_imm(&curr, 0, top_b + seam_y, self.width, inner_h - seam_y).to_image(),
            );
            self.current_y = dy as i32;
            self.max_y = dy as i32;
            self.last_step_dy = dy as i32;
            self.last_frame = curr;
            self.frame_count += 1;
            return FrameOutcome::Advanced;
        }

        let top_b = self.static_top.unwrap_or(0);
        let bot_b = self.static_bottom.unwrap_or(0);
        let inner_h = self.height.saturating_sub(top_b + bot_b);
        let clean_h = self.seam_y.saturating_sub(self.safe_top);
        let clean_y0 = top_b + self.safe_top;

        let delta = match find_signed_scroll_delta_sub(
            &self.last_frame,
            &curr,
            clean_y0,
            clean_h,
        ) {
            SignedScrollDetection::Delta(delta) => delta,
            SignedScrollDetection::NoChange | SignedScrollDetection::Invalid => {
                return FrameOutcome::Skipped
            }
            SignedScrollDetection::NoMatch => return FrameOutcome::TooFast,
        };
        if delta == 0 || delta.unsigned_abs() > clean_h {
            return FrameOutcome::TooFast;
        }

        self.last_step_dy = delta;
        let next_y = (self.current_y + delta).max(0);

        if next_y > self.max_y {
            let new_dy = (next_y - self.max_y) as u32;
            if new_dy <= clean_h {
                if self.current_height().saturating_add(new_dy) > MAX_STITCH_HEIGHT {
                    return FrameOutcome::LimitReached;
                }
                self.body_slices.push(
                    crop_imm(&curr, 0, top_b + self.seam_y - new_dy, self.width, new_dy)
                        .to_image(),
                );
                self.tail_slice = Some(
                    crop_imm(&curr, 0, top_b + self.seam_y, self.width, inner_h - self.seam_y)
                        .to_image(),
                );
                self.current_y = next_y;
                self.max_y = next_y;
                self.last_frame = curr;
                self.frame_count += 1;
                return FrameOutcome::Advanced;
            }
        }
        self.current_y = next_y;
        self.last_frame = curr;
        FrameOutcome::Skipped
    }

    pub fn current_height(&self) -> u32 {
        if self.body_slices.is_empty() {
            return self.height;
        }
        let top_b = self.static_top.unwrap_or(0);
        let bot_b = self.static_bottom.unwrap_or(0);
        let tail_h = self.tail_slice.as_ref().map(|t| t.height()).unwrap_or(0);
        let body_h: u32 = self.body_slices.iter().map(|s| s.height()).sum();
        top_b + body_h + tail_h + bot_b
    }

    pub fn build_image(&self) -> RgbImage {
        if self.body_slices.is_empty() {
            return self.first_frame.clone();
        }
        let top_b = self.static_top.unwrap_or(0);
        let bot_b = self.static_bottom.unwrap_or(0);
        let total_h = self.current_height();
        let mut out = RgbImage::from_pixel(self.width, total_h, Rgb([0, 0, 0]));

        let mut y_cursor = 0u32;
        if top_b > 0 {
            let hdr = crop_imm(&self.first_frame, 0, 0, self.width, top_b).to_image();
            image::imageops::overlay(&mut out, &hdr, 0, y_cursor as i64);
            y_cursor += top_b;
        }
        for sl in &self.body_slices {
            image::imageops::overlay(&mut out, sl, 0, y_cursor as i64);
            y_cursor += sl.height();
        }
        if let Some(ref tail) = self.tail_slice {
            if tail.height() > 0 {
                image::imageops::overlay(&mut out, tail, 0, y_cursor as i64);
                y_cursor += tail.height();
            }
        }
        if bot_b > 0 {
            let ftr = crop_imm(&self.last_frame, 0, self.height - bot_b, self.width, bot_b).to_image();
            image::imageops::overlay(&mut out, &ftr, 0, y_cursor as i64);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fill_rect(img: &mut RgbImage, x1: u32, y1: u32, x2: u32, y2: u32, c: Rgb<u8>) {
        for y in y1..y2.min(img.height()) {
            for x in x1..x2.min(img.width()) {
                img.put_pixel(x, y, c);
            }
        }
    }

    #[test]
    fn panoramic_removes_sticky_footer_and_prevents_scroll_up_duplication() {
        let mut doc = RgbImage::from_pixel(260, 600, Rgb([20, 24, 30]));
        for i in 0..24u32 {
            let y = i * 25;
            let x1 = 20 + (i * 19) % 90;
            let x2 = 160 + (i * 7) % 60;
            fill_rect(&mut doc, x1, y + 6, x2, y + 16, Rgb([220, 225, 235]));
        }

        let make_win = |sy: u32| -> RgbImage {
            let mut f = RgbImage::from_pixel(260, 300, Rgb([20, 24, 30]));
            fill_rect(&mut f, 0, 0, 260, 40, Rgb([40, 45, 58])); // sticky header
            let body = crop_imm(&doc, 0, sy, 260, 190).to_image();
            image::imageops::overlay(&mut f, &body, 0, 40);
            fill_rect(&mut f, 0, 230, 260, 300, Rgb([32, 36, 46])); // sticky footer
            fill_rect(&mut f, 12, 244, 248, 286, Rgb([250, 204, 21])); // bright yellow input bar
            f
        };

        let mut st = PanoramicStitcher::new(make_win(0));
        assert_eq!(st.add_frame(make_win(80)), FrameOutcome::Advanced);
        assert_eq!(st.add_frame(make_win(160)), FrameOutcome::Advanced);
        // Scroll back up -> must NOT duplicate
        assert_eq!(st.add_frame(make_win(100)), FrameOutcome::Skipped);
        // Scroll down but still <= max_y=160 -> must NOT duplicate
        assert_eq!(st.add_frame(make_win(140)), FrameOutcome::Skipped);
        // Scroll past max_y to 220 -> appends only 60px
        assert_eq!(st.add_frame(make_win(220)), FrameOutcome::Advanced);

        let out = st.build_image();
        assert_eq!(out.dimensions(), (260, 520));

        // Verify 0 yellow pixels appear in the middle stitched body
        let mid = crop_imm(&out, 0, 40, 260, out.height() - 110).to_image();
        let yellow_mid = mid
            .pixels()
            .filter(|p| p[0] > 230 && p[1] > 190 && p[2] < 50)
            .count();
        assert_eq!(yellow_mid, 0);
    }

    #[test]
    fn panoramic_handles_subpixel_noise_and_hover_highlight() {
        let mut doc = RgbImage::from_pixel(300, 900, Rgb([24, 28, 36]));
        for i in 0..36u32 {
            let y = i * 24;
            let x1 = 18 + (i * 23) % 100;
            let x2 = 170 + (i * 11) % 100;
            fill_rect(&mut doc, x1, y + 6, x2, y + 16, Rgb([215, 222, 235]));
        }

        let make_noisy_frame = |sy: u32, hover_row: Option<u32>, shift_bias: i16| -> RgbImage {
            let mut f = crop_imm(&doc, 0, sy, 300, 320).to_image();
            // Simulate ClearType / DPI subpixel brightness jitter across text
            for p in f.pixels_mut() {
                p[0] = (p[0] as i16 + shift_bias).clamp(0, 255) as u8;
                p[1] = (p[1] as i16 + shift_bias).clamp(0, 255) as u8;
                p[2] = (p[2] as i16 + shift_bias).clamp(0, 255) as u8;
            }
            // Simulate a hovered item / cursor highlight inside the viewport
            if let Some(hy) = hover_row {
                fill_rect(&mut f, 10, hy, 280, hy + 22, Rgb([60, 75, 110]));
            }
            f
        };

        let mut st = PanoramicStitcher::new(make_noisy_frame(0, None, 0));
        assert_eq!(
            st.add_frame(make_noisy_frame(90, Some(120), 6)),
            FrameOutcome::Advanced
        );
        assert_eq!(
            st.add_frame(make_noisy_frame(190, Some(140), -5)),
            FrameOutcome::Advanced
        );
        assert_eq!(
            st.add_frame(make_noisy_frame(300, None, 4)),
            FrameOutcome::Advanced
        );

        let out = st.build_image();
        assert_eq!(out.width(), 300);
        assert!(out.height() >= 600, "expected stitched height >= 600, got {}", out.height());
    }

    #[test]
    fn panoramic_reports_too_fast_scroll_and_recovers() {
        // A smooth vertical gradient makes every row unique enough that a large
        // jump cannot accidentally match, while normal scrolling still matches.
        let mut doc = RgbImage::from_pixel(260, 900, Rgb([0, 0, 0]));
        for y in 0..900u32 {
            let v = ((y as f64 / 900.0) * 255.0) as u8;
            fill_rect(&mut doc, 0, y, 260, y + 1, Rgb([v, v, v]));
        }

        let make_win = |sy: u32| -> RgbImage {
            let mut f = RgbImage::from_pixel(260, 300, Rgb([20, 24, 30]));
            fill_rect(&mut f, 0, 0, 260, 40, Rgb([40, 45, 58])); // sticky header
            let body = crop_imm(&doc, 0, sy, 260, 190).to_image();
            image::imageops::overlay(&mut f, &body, 0, 40);
            fill_rect(&mut f, 0, 230, 260, 300, Rgb([32, 36, 46])); // sticky footer
            f
        };

        let mut st = PanoramicStitcher::new(make_win(0));

        // Jump far beyond the usable overlap: must warn instead of silently
        // dropping content, and must keep the last good anchor.
        assert_eq!(st.add_frame(make_win(400)), FrameOutcome::TooFast);
        assert_eq!(st.frame_count, 1);

        // Scrolling back to an overlapping position lets the user recover.
        assert_eq!(st.add_frame(make_win(80)), FrameOutcome::Advanced);
        assert_eq!(st.add_frame(make_win(160)), FrameOutcome::Advanced);
        assert_eq!(st.frame_count, 3);
    }

    #[test]
    fn point_in_rect_checks_bounds_strictly() {
        assert!(point_in_rect(100, 200, 100, 200, 300, 400));
        assert!(point_in_rect(250, 400, 100, 200, 300, 400));
        assert!(point_in_rect(399, 599, 100, 200, 300, 400));
        assert!(!point_in_rect(99, 200, 100, 200, 300, 400));
        assert!(!point_in_rect(400, 200, 100, 200, 300, 400));
        assert!(!point_in_rect(100, 600, 100, 200, 300, 400));
        assert!(!point_in_rect(100, 200, 100, 200, 0, 400));
    }

    #[test]
    fn fast_overlap_governed_steps_produce_identical_panorama_to_slow_steps() {
        let mut doc = RgbImage::from_pixel(280, 1100, Rgb([18, 22, 30]));
        for i in 0..42u32 {
            let y = i * 25;
            let x1 = 16 + (i * 29) % 95;
            let x2 = 155 + (i * 13) % 90;
            let c = Rgb([
                (170 + (i * 17) % 80) as u8,
                (180 + (i * 11) % 70) as u8,
                235,
            ]);
            fill_rect(&mut doc, x1, y + 5, x2, y + 17, c);
        }

        let make_win = |sy: u32| -> RgbImage {
            let mut f = RgbImage::from_pixel(280, 340, Rgb([18, 22, 30]));
            fill_rect(&mut f, 0, 0, 280, 36, Rgb([38, 44, 58])); // sticky header
            let body = crop_imm(&doc, 0, sy, 280, 250).to_image();
            image::imageops::overlay(&mut f, &body, 0, 36);
            fill_rect(&mut f, 0, 286, 280, 340, Rgb([30, 34, 45])); // sticky footer
            f
        };

        // Slow scroll (30px per frame -> 20 frames to y=600)
        let mut slow = PanoramicStitcher::new(make_win(0));
        for sy in (30..=600).step_by(30) {
            assert_eq!(slow.add_frame(make_win(sy)), FrameOutcome::Advanced);
        }
        let img_slow = slow.build_image();

        // Fast 3x overlap-governed scroll (75px first calibration step, then ~85-95px steps to y=600)
        let mut fast = PanoramicStitcher::new(make_win(0));
        for &sy in &[60u32, 150, 240, 330, 420, 510, 600] {
            assert_eq!(fast.add_frame(make_win(sy)), FrameOutcome::Advanced);
        }
        let img_fast = fast.build_image();

        assert_eq!(img_slow.dimensions(), img_fast.dimensions());
        assert_eq!(img_slow.as_raw(), img_fast.as_raw());
    }
}
