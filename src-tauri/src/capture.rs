use image::imageops::{crop_imm, resize, FilterType};
use image::{GrayImage, Rgb, RgbImage};
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};
use windows_sys::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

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

pub fn capture_fullscreen() -> Result<RgbImage, String> {
    let (w, h) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    capture_rect(0, 0, w, h)
}

fn to_gray_strip(img: &RgbImage, x1: u32, x2: u32, target_w: u32) -> GrayImage {
    let h = img.height();
    let cropped = crop_imm(img, x1, 0, x2 - x1, h).to_image();
    let mut gray = GrayImage::new(cropped.width(), h);
    for (x, y, p) in cropped.enumerate_pixels() {
        let luma = ((299u32 * p[0] as u32 + 587u32 * p[1] as u32 + 114u32 * p[2] as u32) / 1000) as u8;
        gray.put_pixel(x, y, image::Luma([luma]));
    }
    if gray.width() == target_w {
        gray
    } else {
        resize(&gray, target_w, h, FilterType::Triangle)
    }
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

    let g1 = to_gray_strip(prev, x1, x2, tw);
    let g2 = to_gray_strip(next, x1, x2, tw);
    let b1 = g1.as_raw();
    let b2 = g2.as_raw();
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

fn prepare_match_buffers(prev: &RgbImage, next: &RgbImage) -> MatchPrep {
    let (w, h) = prev.dimensions();
    if next.dimensions() != (w, h) || h < 32 || w < 20 {
        return MatchPrep::Invalid;
    }
    let x1 = (w as f64 * 0.04) as u32;
    let x2 = ((w as f64 * 0.92) as u32).max(x1 + 10).min(w);
    let coarse_w = (x2 - x1).min(48);
    let fine_w = (x2 - x1).min(100);

    let g1_c = to_gray_strip(prev, x1, x2, coarse_w);
    let g2_c = to_gray_strip(next, x1, x2, coarse_w);
    let b1_c = g1_c.into_raw();
    let b2_c = g2_c.into_raw();

    let total_diff: u64 = b1_c
        .iter()
        .zip(b2_c.iter())
        .map(|(&a, &b)| a.abs_diff(b) as u64)
        .sum();
    if (total_diff as f64 / b1_c.len() as f64) < 0.8 {
        return MatchPrep::NoChange;
    }

    let b1_f = to_gray_strip(prev, x1, x2, fine_w).into_raw();
    let b2_f = to_gray_strip(next, x1, x2, fine_w).into_raw();

    let cw = coarse_w as usize;
    let hu = h as usize;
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

pub fn find_vertical_scroll_delta(prev: &RgbImage, next: &RgbImage) -> ScrollDetection {
    let mb = match prepare_match_buffers(prev, next) {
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

pub fn find_signed_scroll_delta(prev: &RgbImage, next: &RgbImage) -> SignedScrollDetection {
    let mb = match prepare_match_buffers(prev, next) {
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
            frame_count: 1,
        }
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
        if curr.dimensions() != (self.width, self.height) {
            return FrameOutcome::Skipped;
        }

        if self.static_top.is_none() || self.static_bottom.is_none() {
            let (top_b, bot_b) = detect_static_bands(&self.last_frame, &curr);
            let inner_h = self.height.saturating_sub(top_b + bot_b);
            if inner_h < 60 {
                return FrameOutcome::Skipped;
            }
            let inner_prev = crop_imm(&self.last_frame, 0, top_b, self.width, inner_h).to_image();
            let inner_curr = crop_imm(&curr, 0, top_b, self.width, inner_h).to_image();

            let (safe_top, seam_y) = Self::compute_clean_zone(inner_h);
            let clean_h = seam_y.saturating_sub(safe_top);
            let clean_prev = crop_imm(&inner_prev, 0, safe_top, self.width, clean_h).to_image();
            let clean_curr = crop_imm(&inner_curr, 0, safe_top, self.width, clean_h).to_image();

            let dy = match find_vertical_scroll_delta(&clean_prev, &clean_curr) {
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
                .push(crop_imm(&inner_prev, 0, 0, self.width, seam_y).to_image());
            self.body_slices
                .push(crop_imm(&inner_curr, 0, seam_y - dy, self.width, dy).to_image());
            self.tail_slice = Some(
                crop_imm(&inner_curr, 0, seam_y, self.width, inner_h - seam_y).to_image(),
            );
            self.current_y = dy as i32;
            self.max_y = dy as i32;
            self.last_frame = curr;
            self.frame_count += 1;
            return FrameOutcome::Advanced;
        }

        let top_b = self.static_top.unwrap_or(0);
        let bot_b = self.static_bottom.unwrap_or(0);
        let inner_h = self.height.saturating_sub(top_b + bot_b);
        let inner_prev = crop_imm(&self.last_frame, 0, top_b, self.width, inner_h).to_image();
        let inner_curr = crop_imm(&curr, 0, top_b, self.width, inner_h).to_image();

        let clean_h = self.seam_y.saturating_sub(self.safe_top);
        let clean_prev = crop_imm(&inner_prev, 0, self.safe_top, self.width, clean_h).to_image();
        let clean_curr = crop_imm(&inner_curr, 0, self.safe_top, self.width, clean_h).to_image();

        let delta = match find_signed_scroll_delta(&clean_prev, &clean_curr) {
            SignedScrollDetection::Delta(delta) => delta,
            SignedScrollDetection::NoChange | SignedScrollDetection::Invalid => {
                return FrameOutcome::Skipped
            }
            SignedScrollDetection::NoMatch => return FrameOutcome::TooFast,
        };
        if delta == 0 || delta.unsigned_abs() > clean_h {
            return FrameOutcome::TooFast;
        }

        self.current_y = (self.current_y + delta).max(0);
        self.last_frame = curr;

        if self.current_y > self.max_y {
            let new_dy = (self.current_y - self.max_y) as u32;
            if new_dy <= clean_h {
                if self.current_height().saturating_add(new_dy) > MAX_STITCH_HEIGHT {
                    return FrameOutcome::LimitReached;
                }
                self.body_slices
                    .push(crop_imm(&inner_curr, 0, self.seam_y - new_dy, self.width, new_dy).to_image());
                self.tail_slice = Some(
                    crop_imm(&inner_curr, 0, self.seam_y, self.width, inner_h - self.seam_y).to_image(),
                );
                self.max_y = self.current_y;
                self.frame_count += 1;
                return FrameOutcome::Advanced;
            }
        }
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
}
