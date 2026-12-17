use image::RgbImage;
use std::time::Duration;
use windows_sys::Win32::Foundation::GlobalFree;
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

const CF_DIB: u32 = 8;
const CF_UNICODETEXT: u32 = 13;

/// Convert an RgbImage to Windows CF_DIB bytes (40-byte BITMAPINFOHEADER + bottom-up 24bpp BGR rows).
#[cfg(test)]
pub fn image_to_dib_bytes(img: &RgbImage) -> Result<Vec<u8>, String> {
    let w = img.width() as usize;
    let h = img.height() as usize;
    if w == 0 || h == 0 {
        return Err("Cannot copy an empty image".into());
    }
    let row_stride = (w * 3 + 3) & !3;
    let pixel_bytes = row_stride
        .checked_mul(h)
        .ok_or_else(|| "Image too large for clipboard DIB".to_string())?;
    let total_len = 40usize
        .checked_add(pixel_bytes)
        .ok_or_else(|| "Image too large for clipboard DIB".to_string())?;

    let mut dib = vec![0u8; total_len];
    write_dib_into(img, w, h, row_stride, pixel_bytes, &mut dib);
    Ok(dib)
}

fn write_dib_into(
    img: &RgbImage,
    w: usize,
    h: usize,
    row_stride: usize,
    pixel_bytes: usize,
    dst: &mut [u8],
) {
    // BITMAPINFOHEADER (40 bytes, little-endian)
    dst[0..4].copy_from_slice(&40u32.to_le_bytes()); // biSize
    dst[4..8].copy_from_slice(&(w as i32).to_le_bytes()); // biWidth
    dst[8..12].copy_from_slice(&(h as i32).to_le_bytes()); // biHeight (positive = bottom-up)
    dst[12..14].copy_from_slice(&1u16.to_le_bytes()); // biPlanes
    dst[14..16].copy_from_slice(&24u16.to_le_bytes()); // biBitCount
    dst[16..20].copy_from_slice(&0u32.to_le_bytes()); // biCompression = BI_RGB
    dst[20..24].copy_from_slice(&(pixel_bytes as u32).to_le_bytes()); // biSizeImage
    // Remaining 16 bytes (biXPelsPerMeter..biClrImportant) are zeroed

    let src = img.as_raw();
    let src_stride = w * 3;
    for y in 0..h {
        let src_row = &src[(h - 1 - y) * src_stride..(h - y) * src_stride];
        let dst_row = &mut dst[40 + y * row_stride..40 + (y + 1) * row_stride];
        for x in 0..w {
            let si = x * 3;
            dst_row[si] = src_row[si + 2];     // B
            dst_row[si + 1] = src_row[si + 1]; // G
            dst_row[si + 2] = src_row[si];     // R
        }
        // Padding bytes at end of dst_row are already 0
    }
}

/// Copy an RgbImage directly to the native Windows clipboard as CF_DIB,
/// retrying briefly if another process temporarily holds the clipboard lock.
pub fn copy_image_to_clipboard(img: &RgbImage) -> Result<(), String> {
    let w = img.width() as usize;
    let h = img.height() as usize;
    if w == 0 || h == 0 {
        return Err("Cannot copy an empty image".into());
    }
    let row_stride = (w * 3 + 3) & !3;
    let pixel_bytes = row_stride
        .checked_mul(h)
        .ok_or_else(|| "Image too large for clipboard DIB".to_string())?;
    let total_len = 40usize
        .checked_add(pixel_bytes)
        .ok_or_else(|| "Image too large for clipboard DIB".to_string())?;

    unsafe {
        let hglobal = GlobalAlloc(GMEM_MOVEABLE, total_len);
        if hglobal.is_null() {
            return Err("GlobalAlloc failed".into());
        }
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            GlobalFree(hglobal);
            return Err("GlobalLock failed".into());
        }
        let dst = std::slice::from_raw_parts_mut(ptr as *mut u8, total_len);
        dst.fill(0);
        write_dib_into(img, w, h, row_stride, pixel_bytes, dst);
        GlobalUnlock(hglobal);

        let mut opened = false;
        for attempt in 0..6 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            if attempt < 5 {
                std::thread::sleep(Duration::from_millis(15));
            }
        }
        if !opened {
            GlobalFree(hglobal);
            return Err("OpenClipboard failed (clipboard busy)".into());
        }
        EmptyClipboard();
        let res = SetClipboardData(CF_DIB, hglobal);
        CloseClipboard();
        if res.is_null() {
            GlobalFree(hglobal);
            return Err("SetClipboardData failed".into());
        }
    }
    Ok(())
}

/// Copy UTF-8 text directly to the native Windows clipboard as `CF_UNICODETEXT`.
pub fn copy_text_to_clipboard(text: &str) -> Result<(), String> {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0); // null terminator
    let byte_len = wide.len() * std::mem::size_of::<u16>();

    unsafe {
        let hglobal = GlobalAlloc(GMEM_MOVEABLE, byte_len);
        if hglobal.is_null() {
            return Err("GlobalAlloc failed".into());
        }
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            GlobalFree(hglobal);
            return Err("GlobalLock failed".into());
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, ptr as *mut u8, byte_len);
        GlobalUnlock(hglobal);

        let mut opened = false;
        for attempt in 0..6 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            if attempt < 5 {
                std::thread::sleep(Duration::from_millis(15));
            }
        }
        if !opened {
            GlobalFree(hglobal);
            return Err("OpenClipboard failed (clipboard busy)".into());
        }
        EmptyClipboard();
        let res = SetClipboardData(CF_UNICODETEXT, hglobal);
        CloseClipboard();
        if res.is_null() {
            GlobalFree(hglobal);
            return Err("SetClipboardData failed".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dib_header_size_is_40() {
        let img = RgbImage::from_pixel(63, 48, image::Rgb([10, 20, 30]));
        let dib = image_to_dib_bytes(&img).unwrap();
        assert_eq!(dib.len(), 40 + ((63 * 3 + 3) & !3) * 48);
        let hdr_size = u32::from_le_bytes([dib[0], dib[1], dib[2], dib[3]]);
        assert_eq!(hdr_size, 40);
        // Bottom-left pixel BGR check
        assert_eq!(&dib[40..43], &[30, 20, 10]);
    }
}
