use base64::Engine;
use chrono::Local;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
use image::{ColorType, ImageEncoder, ImageFormat, RgbImage};
use serde::Serialize;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

const THUMB_MAX_WIDTH: u32 = 320;
const THUMB_MAX_HEIGHT: u32 = 200;

#[derive(Debug, Clone, Serialize)]
pub struct CaptureItem {
    pub id: String,
    pub title: String,
    pub filepath: String,
    pub width: u32,
    pub height: u32,
    /// Full-resolution PNG data URL. Only populated for fresh captures and
    /// explicitly opened images, so listing the recent tray stays cheap.
    pub data_url: String,
    /// Small preview used by the recent-captures tray.
    pub thumbnail_data_url: String,
}

pub fn encode_png_bytes(img: &RgbImage) -> Result<Vec<u8>, String> {
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png)
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    Ok(buf.into_inner())
}

pub fn png_bytes_to_data_url(bytes: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:image/png;base64,{b64}")
}

pub fn encode_png_data_url(img: &RgbImage) -> Result<String, String> {
    Ok(png_bytes_to_data_url(&encode_png_bytes(img)?))
}

/// Fast-compression PNG data URL for transient previews (like the capture overlay),
/// avoiding multi-hundred-millisecond default zlib compression on 4K/multi-monitor desktops.
pub fn encode_png_fast_data_url(img: &RgbImage) -> Result<String, String> {
    let mut buf = Cursor::new(Vec::new());
    let encoder = PngEncoder::new_with_quality(
        &mut buf,
        CompressionType::Fast,
        PngFilterType::NoFilter,
    );
    encoder
        .write_image(img.as_raw(), img.width(), img.height(), ColorType::Rgb8.into())
        .map_err(|e| format!("Fast PNG encode failed: {e}"))?;
    Ok(png_bytes_to_data_url(&buf.into_inner()))
}

/// Encode a bounded-size preview. Large screenshots can be tens of megabytes of
/// base64; the tray only needs a small thumbnail and the editor loads the full
/// image lazily when the capture is selected.
pub fn encode_thumbnail_data_url(img: &RgbImage) -> Result<String, String> {
    let (w, h) = img.dimensions();
    if w <= THUMB_MAX_WIDTH && h <= THUMB_MAX_HEIGHT {
        return encode_png_data_url(img);
    }
    let scale = (THUMB_MAX_WIDTH as f64 / w as f64)
        .min(THUMB_MAX_HEIGHT as f64 / h as f64)
        .min(1.0);
    let tw = ((w as f64 * scale).round() as u32).max(1);
    let th = ((h as f64 * scale).round() as u32).max(1);
    let thumb = image::imageops::resize(img, tw, th, FilterType::Triangle);
    encode_png_data_url(&thumb)
}

pub fn decode_data_url_to_rgb(data_url: &str) -> Result<RgbImage, String> {
    let b64 = data_url
        .split_once(',')
        .map(|(_, data)| data)
        .unwrap_or(data_url);
    let raw = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("Base64 decode failed: {e}"))?;
    let dyn_img = image::load_from_memory(&raw)
        .map_err(|e| format!("Image decode failed: {e}"))?;
    Ok(dyn_img.to_rgb8())
}

pub fn save_capture_to_tray(captures_dir: &Path, img: &RgbImage) -> Result<CaptureItem, String> {
    fs::create_dir_all(captures_dir).map_err(|e| format!("Failed creating captures dir: {e}"))?;
    let now = Local::now();
    let ts = now.format("%Y%m%d_%H%M%S_%3f").to_string();
    let filename = format!("capture_{ts}.png");
    let path = captures_dir.join(&filename);
    // Encode once, then reuse the same bytes for both the on-disk file and the
    // in-memory preview instead of compressing the PNG twice.
    let bytes = encode_png_bytes(img)?;
    // Write to a temporary file first so the recent-captures scanner never sees
    // a half-written PNG (and a crash cannot leave a corrupt "capture" behind).
    let tmp_path = captures_dir.join(format!("capture_{ts}.tmp"));
    fs::write(&tmp_path, &bytes).map_err(|e| format!("Failed saving capture: {e}"))?;
    if let Err(err) = fs::rename(&tmp_path, &path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed finalizing capture: {err}"));
    }

    Ok(CaptureItem {
        id: filename,
        title: format!("Snip {}", now.format("%H:%M:%S")),
        filepath: path.to_string_lossy().to_string(),
        width: img.width(),
        height: img.height(),
        data_url: png_bytes_to_data_url(&bytes),
        thumbnail_data_url: encode_thumbnail_data_url(img)?,
    })
}

pub fn list_recent_captures_with_limit(captures_dir: &Path, limit: usize) -> Vec<CaptureItem> {
    if !captures_dir.exists() {
        return Vec::new();
    }
    let cap = limit.clamp(1, 100);
    let mut entries: Vec<(std::time::SystemTime, PathBuf)> = fs::read_dir(captures_dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let p = e.path();
            let ext = p.extension()?.to_string_lossy().to_lowercase();
            if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp") {
                let mtime = e.metadata().ok()?.modified().ok()?;
                Some((mtime, p))
            } else {
                None
            }
        })
        .collect();

    entries.sort_by(|a, b| b.0.cmp(&a.0));

    entries
        .into_iter()
        .take(cap)
        .filter_map(|(_, p)| {
            let img = image::open(&p).ok()?.to_rgb8();
            let thumbnail_data_url = encode_thumbnail_data_url(&img).ok()?;
            let name = p.file_name()?.to_string_lossy().to_string();
            Some(CaptureItem {
                id: name.clone(),
                title: display_title(&name),
                filepath: p.to_string_lossy().to_string(),
                width: img.width(),
                height: img.height(),
                data_url: String::new(),
                thumbnail_data_url,
            })
        })
        .collect()
}

/// Remove oldest capture files when the library exceeds `keep` items.
pub fn prune_old_captures(captures_dir: &Path, keep: usize) {
    if !captures_dir.exists() {
        return;
    }
    let cap = keep.clamp(1, 100);
    let mut entries: Vec<(std::time::SystemTime, PathBuf)> = fs::read_dir(captures_dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let p = e.path();
            let ext = p.extension()?.to_string_lossy().to_lowercase();
            if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp") {
                let mtime = e.metadata().ok()?.modified().ok()?;
                Some((mtime, p))
            } else {
                None
            }
        })
        .collect();

    if entries.len() <= cap {
        return;
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, stale) in entries.into_iter().skip(cap) {
        let _ = fs::remove_file(stale);
    }
}

fn display_title(name: &str) -> String {
    let stem = name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(name);
    if let Some(rest) = stem.strip_prefix("capture_") {
        if let Some(time) = rest.get(9..15) {
            if time.len() == 6 && time.bytes().all(|b| b.is_ascii_digit()) {
                return format!("Snip {}:{}:{}", &time[0..2], &time[2..4], &time[4..6]);
            }
        }
    }
    name.to_string()
}

fn validate_capture_path(captures_dir: &Path, filepath: &str) -> Result<PathBuf, String> {
    let target = PathBuf::from(filepath);
    let canon_dir = fs::canonicalize(captures_dir)
        .map_err(|e| format!("Capture library is unavailable: {e}"))?;
    let canon_file =
        fs::canonicalize(&target).map_err(|e| format!("Could not locate capture: {e}"))?;
    if !canon_file.starts_with(&canon_dir) || !canon_file.is_file() {
        return Err("Refusing to load a file outside the capture library".into());
    }
    Ok(canon_file)
}

/// Read raw image bytes for a recent capture inside the capture library (zero Base64 overhead).
pub fn load_capture_bytes(captures_dir: &Path, filepath: &str) -> Result<Vec<u8>, String> {
    let canon_file = validate_capture_path(captures_dir, filepath)?;
    fs::read(&canon_file).map_err(|e| format!("Could not read capture: {e}"))
}

/// Load a full-resolution recent capture, but only if it lives inside the
/// application's capture library. This keeps the webview from reading arbitrary
/// files through the IPC bridge.
pub fn load_capture_data_url(captures_dir: &Path, filepath: &str) -> Result<String, String> {
    let canon_file = validate_capture_path(captures_dir, filepath)?;
    let img = image::open(&canon_file)
        .map_err(|e| format!("Could not decode capture: {e}"))?
        .to_rgb8();
    encode_png_data_url(&img)
}

pub fn delete_if_inside_captures(captures_dir: &Path, filepath: &str) {
    let target = PathBuf::from(filepath);
    if let (Ok(canon_dir), Ok(canon_file)) = (fs::canonicalize(captures_dir), fs::canonicalize(&target)) {
        if canon_file.starts_with(&canon_dir) && canon_file.is_file() {
            let _ = fs::remove_file(canon_file);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "sniptray_test_{tag}_{}_{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn data_url_round_trip_preserves_pixels() {
        let img = RgbImage::from_pixel(8, 4, Rgb([12, 34, 56]));
        let url = encode_png_data_url(&img).unwrap();
        assert!(url.starts_with("data:image/png;base64,"));

        let decoded = decode_data_url_to_rgb(&url).unwrap();
        assert_eq!(decoded.dimensions(), (8, 4));
        assert_eq!(decoded.get_pixel(0, 0), &Rgb([12, 34, 56]));
    }

    #[test]
    fn capture_filenames_get_friendly_titles() {
        assert_eq!(
            display_title("capture_20261203_091502_123.png"),
            "Snip 09:15:02"
        );
        assert_eq!(display_title("holiday photo.jpg"), "holiday photo.jpg");
        assert_eq!(display_title("capture_bad-name.png"), "capture_bad-name.png");
    }

    #[test]
    fn thumbnails_are_bounded_and_saved_captures_are_reloadable() {
        let dir = temp_dir("save");
        let img = RgbImage::from_pixel(640, 480, Rgb([9, 8, 7]));
        let item = save_capture_to_tray(&dir, &img).unwrap();

        assert!(Path::new(&item.filepath).is_file());
        assert!(item.data_url.starts_with("data:image/png;base64,"));
        assert!(item.thumbnail_data_url.starts_with("data:image/png;base64,"));

        let thumb = decode_data_url_to_rgb(&item.thumbnail_data_url).unwrap();
        assert!(thumb.width() <= THUMB_MAX_WIDTH);
        assert!(thumb.height() <= THUMB_MAX_HEIGHT);

        let loaded = load_capture_data_url(&dir, &item.filepath).unwrap();
        let loaded_img = decode_data_url_to_rgb(&loaded).unwrap();
        assert_eq!(loaded_img.dimensions(), (640, 480));
        assert_eq!(loaded_img.get_pixel(0, 0), &Rgb([9, 8, 7]));

        clear_all_captures(&dir);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_and_delete_reject_files_outside_library() {
        let lib = temp_dir("lib");
        let outside = temp_dir("outside").with_extension("png");
        fs::create_dir_all(&lib).unwrap();
        RgbImage::from_pixel(4, 4, Rgb([1, 2, 3]))
            .save(&outside)
            .unwrap();

        assert!(load_capture_data_url(&lib, outside.to_string_lossy().as_ref()).is_err());
        delete_if_inside_captures(&lib, outside.to_string_lossy().as_ref());
        assert!(outside.is_file(), "outside files must never be deleted");

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&lib);
    }
}

pub fn clear_all_captures(captures_dir: &Path) {
    if let Ok(read_dir) = fs::read_dir(captures_dir) {
        for entry in read_dir.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(ext) = p.extension() {
                    let e = ext.to_string_lossy().to_lowercase();
                    if matches!(e.as_str(), "png" | "jpg" | "jpeg" | "webp" | "tmp") {
                        let _ = fs::remove_file(p);
                    }
                }
            }
        }
    }
}
