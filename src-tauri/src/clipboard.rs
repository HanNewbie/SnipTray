use image::{ImageFormat, RgbImage};
use std::io::Cursor;
use windows_sys::Win32::Foundation::GlobalFree;
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

const CF_DIB: u32 = 8;

/// Convert an RgbImage to Windows CF_DIB bytes (BMP without the 14-byte BITMAPFILEHEADER).
pub fn image_to_dib_bytes(img: &RgbImage) -> Result<Vec<u8>, String> {
    let mut cursor = Cursor::new(Vec::new());
    img.write_to(&mut cursor, ImageFormat::Bmp)
        .map_err(|e| format!("Failed to encode BMP for clipboard: {e}"))?;
    let bmp = cursor.into_inner();
    if bmp.len() <= 14 {
        return Err("Invalid BMP payload".into());
    }
    Ok(bmp[14..].to_vec())
}

/// Copy an RgbImage directly to the native Windows clipboard as CF_DIB.
pub fn copy_image_to_clipboard(img: &RgbImage) -> Result<(), String> {
    let dib = image_to_dib_bytes(img)?;
    unsafe {
        let hglobal = GlobalAlloc(GMEM_MOVEABLE, dib.len());
        if hglobal.is_null() {
            return Err("GlobalAlloc failed".into());
        }
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            GlobalFree(hglobal);
            return Err("GlobalLock failed".into());
        }
        std::ptr::copy_nonoverlapping(dib.as_ptr(), ptr as *mut u8, dib.len());
        GlobalUnlock(hglobal);

        if OpenClipboard(std::ptr::null_mut()) == 0 {
            GlobalFree(hglobal);
            return Err("OpenClipboard failed".into());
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dib_header_size_is_40() {
        let img = RgbImage::from_pixel(64, 48, image::Rgb([255, 255, 255]));
        let dib = image_to_dib_bytes(&img).unwrap();
        assert!(dib.len() > 40);
        let hdr_size = u32::from_le_bytes([dib[0], dib[1], dib[2], dib[3]]);
        assert_eq!(hdr_size, 40);
    }
}
