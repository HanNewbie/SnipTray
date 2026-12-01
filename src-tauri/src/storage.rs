use base64::Engine;
use chrono::Local;
use image::{ImageFormat, RgbImage};
use serde::Serialize;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct CaptureItem {
    pub id: String,
    pub title: String,
    pub filepath: String,
    pub width: u32,
    pub height: u32,
    pub data_url: String,
}

pub fn encode_png_data_url(img: &RgbImage) -> Result<String, String> {
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png)
        .map_err(|e| format!("PNG encode failed: {e}"))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(buf.into_inner());
    Ok(format!("data:image/png;base64,{b64}"))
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
    let ts = Local::now().format("%Y%m%d_%H%M%S_%3f").to_string();
    let filename = format!("capture_{ts}.png");
    let path = captures_dir.join(&filename);
    img.save_with_format(&path, ImageFormat::Png)
        .map_err(|e| format!("Failed saving capture: {e}"))?;

    let short_time = &ts[9..15];
    Ok(CaptureItem {
        id: filename,
        title: format!("Snip {short_time}"),
        filepath: path.to_string_lossy().to_string(),
        width: img.width(),
        height: img.height(),
        data_url: encode_png_data_url(img)?,
    })
}

pub fn list_recent_captures(captures_dir: &Path) -> Vec<CaptureItem> {
    if !captures_dir.exists() {
        return Vec::new();
    }
    let mut entries: Vec<(std::time::SystemTime, PathBuf)> = fs::read_dir(captures_dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let p = e.path();
            let ext = p.extension()?.to_string_lossy().to_lowercase();
            if matches!(ext.as_str(), "png" | "jpg" | "jpeg") {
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
        .take(20)
        .filter_map(|(_, p)| {
            let img = image::open(&p).ok()?.to_rgb8();
            let data_url = encode_png_data_url(&img).ok()?;
            let name = p.file_name()?.to_string_lossy().to_string();
            Some(CaptureItem {
                id: name.clone(),
                title: name,
                filepath: p.to_string_lossy().to_string(),
                width: img.width(),
                height: img.height(),
                data_url,
            })
        })
        .collect()
}

pub fn delete_if_inside_captures(captures_dir: &Path, filepath: &str) {
    let target = PathBuf::from(filepath);
    if let (Ok(canon_dir), Ok(canon_file)) = (fs::canonicalize(captures_dir), fs::canonicalize(&target)) {
        if canon_file.starts_with(&canon_dir) && canon_file.is_file() {
            let _ = fs::remove_file(canon_file);
        }
    }
}

pub fn clear_all_captures(captures_dir: &Path) {
    if let Ok(read_dir) = fs::read_dir(captures_dir) {
        for entry in read_dir.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(ext) = p.extension() {
                    let e = ext.to_string_lossy().to_lowercase();
                    if matches!(e.as_str(), "png" | "jpg" | "jpeg") {
                        let _ = fs::remove_file(p);
                    }
                }
            }
        }
    }
}
