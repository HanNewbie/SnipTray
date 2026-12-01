use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Arc, Once};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, SetWindowRgn, RGN_DIFF,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, PostMessageW,
    PostQuitMessage, RegisterClassW, ShowWindow, TranslateMessage, MSG, SW_SHOWNOACTIVATE,
    WM_CLOSE, WM_DESTROY, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    WS_EX_TRANSPARENT, WS_POPUP,
};

const BORDER_PX: i32 = 3;
static REGISTER_CLASS: Once = Once::new();

fn class_name_wide() -> Vec<u16> {
    "SnipTrayPanoramicBorder\0".encode_utf16().collect()
}

unsafe extern "system" fn border_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_CLOSE => {
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// Closes any currently active panoramic border outline window.
pub fn close_panoramic_border(hwnd_slot: &AtomicIsize) {
    let raw = hwnd_slot.swap(0, Ordering::SeqCst);
    if raw != 0 {
        unsafe {
            PostMessageW(raw as HWND, WM_CLOSE, 0, 0);
        }
    }
}

/// Spawns a click-through, always-on-top Win32 hollow border frame strictly OUTSIDE
/// the physical screen rectangle `(x, y, width, height)` so it stays visible while
/// scrolling without interfering with mouse/wheel input or appearing in `capture_rect`.
pub fn show_panoramic_border(
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    hwnd_slot: Arc<AtomicIsize>,
) {
    close_panoramic_border(&hwnd_slot);

    std::thread::spawn(move || unsafe {
        let class_name = class_name_wide();
        REGISTER_CLASS.call_once(|| {
            // COLORREF is 0x00BBGGRR -> coral/rose #F43F5E matches the HUD border
            let brush = CreateSolidBrush(0x005E3FF4);
            let wc = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(border_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: std::ptr::null_mut(),
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: brush,
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
            };
            RegisterClassW(&wc);
        });

        let outer_x = x - BORDER_PX;
        let outer_y = y - BORDER_PX;
        let outer_w = width + BORDER_PX * 2;
        let outer_h = height + BORDER_PX * 2;

        let ex_style = WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let hwnd = CreateWindowExW(
            ex_style,
            class_name.as_ptr(),
            std::ptr::null(),
            WS_POPUP,
            outer_x,
            outer_y,
            outer_w,
            outer_h,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null(),
        );

        if hwnd.is_null() {
            return;
        }

        // Carve out the exact capture rectangle so the interior is completely transparent & click-through
        let outer_rgn = CreateRectRgn(0, 0, outer_w, outer_h);
        let inner_rgn = CreateRectRgn(BORDER_PX, BORDER_PX, BORDER_PX + width, BORDER_PX + height);
        if !outer_rgn.is_null() && !inner_rgn.is_null() {
            CombineRgn(outer_rgn, outer_rgn, inner_rgn, RGN_DIFF);
            SetWindowRgn(hwnd, outer_rgn, 1); // OS takes ownership of outer_rgn
            DeleteObject(inner_rgn as _);
        } else {
            if !outer_rgn.is_null() {
                DeleteObject(outer_rgn as _);
            }
            if !inner_rgn.is_null() {
                DeleteObject(inner_rgn as _);
            }
        }

        hwnd_slot.store(hwnd as isize, Ordering::SeqCst);
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);

        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        let _ = hwnd_slot.compare_exchange(hwnd as isize, 0, Ordering::SeqCst, Ordering::SeqCst);
    });
}
