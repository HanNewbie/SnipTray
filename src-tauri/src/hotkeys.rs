use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
    MOD_SHIFT, MOD_WIN, VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12, VK_F2, VK_F3, VK_F4, VK_F5,
    VK_F6, VK_F7, VK_F8, VK_F9, VK_SNAPSHOT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_HOTKEY, WM_QUIT, WM_USER,
};

const WM_RELOAD_HOTKEYS: u32 = WM_USER + 42;
const HK_ID_REGION: i32 = 101;
const HK_ID_SCROLL: i32 = 102;
const HK_ID_FULLSCREEN: i32 = 103;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HotkeyAction {
    Region,
    Scroll,
    Fullscreen,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HotkeyConfig {
    pub enabled: bool,
    pub region: String,
    pub scroll: String,
    pub fullscreen: String,
}

impl Default for HotkeyConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            region: "Ctrl+Shift+A".into(),
            scroll: "Ctrl+Shift+S".into(),
            fullscreen: "Ctrl+Shift+F".into(),
        }
    }
}

/// Parse a human-readable shortcut like `"Ctrl+Shift+A"` or `"PrintScreen"` into
/// Win32 `(HOT_KEY_MODIFIERS, vk)`. Empty string or `"None"` disables that slot.
pub fn parse_shortcut(spec: &str) -> Result<Option<(HOT_KEY_MODIFIERS, u32)>, String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        return Ok(None);
    }

    let mut mods: HOT_KEY_MODIFIERS = MOD_NOREPEAT;
    let mut key_vk: Option<u32> = None;

    for raw_part in trimmed.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        let upper = part.to_ascii_uppercase();
        match upper.as_str() {
            "CTRL" | "CONTROL" => mods |= MOD_CONTROL,
            "SHIFT" => mods |= MOD_SHIFT,
            "ALT" => mods |= MOD_ALT,
            "WIN" | "SUPER" | "META" => mods |= MOD_WIN,
            "PRINTSCREEN" | "PRTSC" | "SNAPSHOT" => key_vk = Some(VK_SNAPSHOT as u32),
            "ESC" | "ESCAPE" => key_vk = Some(VK_ESCAPE as u32),
            "F1" => key_vk = Some(VK_F1 as u32),
            "F2" => key_vk = Some(VK_F2 as u32),
            "F3" => key_vk = Some(VK_F3 as u32),
            "F4" => key_vk = Some(VK_F4 as u32),
            "F5" => key_vk = Some(VK_F5 as u32),
            "F6" => key_vk = Some(VK_F6 as u32),
            "F7" => key_vk = Some(VK_F7 as u32),
            "F8" => key_vk = Some(VK_F8 as u32),
            "F9" => key_vk = Some(VK_F9 as u32),
            "F10" => key_vk = Some(VK_F10 as u32),
            "F11" => key_vk = Some(VK_F11 as u32),
            "F12" => key_vk = Some(VK_F12 as u32),
            s if s.len() == 1 => {
                let b = s.as_bytes()[0];
                if b.is_ascii_uppercase() || b.is_ascii_digit() {
                    key_vk = Some(b as u32);
                } else {
                    return Err(format!("Unsupported key '{part}'"));
                }
            }
            _ => return Err(format!("Unsupported key '{part}'")),
        }
    }

    let Some(vk) = key_vk else {
        return Err(format!("Shortcut '{trimmed}' is missing a main key"));
    };

    // Single letters/digits without Ctrl/Alt/Win would hijack normal typing globally.
    let has_safe_mod = (mods & (MOD_CONTROL | MOD_ALT | MOD_WIN)) != 0;
    let is_special_vk = vk == VK_SNAPSHOT as u32 || (vk >= VK_F1 as u32 && vk <= VK_F12 as u32);
    if !has_safe_mod && !is_special_vk {
        return Err(format!(
            "Shortcut '{trimmed}' must include Ctrl, Alt, or Win (or use F1-F12 / PrintScreen)"
        ));
    }

    Ok(Some((mods, vk)))
}

pub struct GlobalHotkeyManager {
    thread_id: Arc<AtomicU32>,
    config: Arc<Mutex<HotkeyConfig>>,
}

impl GlobalHotkeyManager {
    pub fn start<F>(initial: HotkeyConfig, on_trigger: F) -> Self
    where
        F: Fn(HotkeyAction) + Send + Sync + 'static,
    {
        let thread_id = Arc::new(AtomicU32::new(0));
        let config = Arc::new(Mutex::new(initial));
        let tid_clone = thread_id.clone();
        let cfg_clone = config.clone();

        std::thread::spawn(move || unsafe {
            // Force creation of the Win32 thread message queue before publishing thread_id
            let mut msg: MSG = std::mem::zeroed();
            PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
            tid_clone.store(GetCurrentThreadId(), Ordering::SeqCst);

            apply_thread_hotkeys(&cfg_clone.lock().unwrap());

            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                if msg.message == WM_RELOAD_HOTKEYS {
                    let snapshot = cfg_clone.lock().unwrap().clone();
                    apply_thread_hotkeys(&snapshot);
                } else if msg.message == WM_HOTKEY {
                    match msg.wParam as i32 {
                        HK_ID_REGION => on_trigger(HotkeyAction::Region),
                        HK_ID_SCROLL => on_trigger(HotkeyAction::Scroll),
                        HK_ID_FULLSCREEN => on_trigger(HotkeyAction::Fullscreen),
                        _ => {}
                    }
                }
            }

            unregister_all();
        });

        Self { thread_id, config }
    }

    pub fn update(&self, next: HotkeyConfig) -> Result<(), String> {
        if next.enabled {
            let _ = parse_shortcut(&next.region)?;
            let _ = parse_shortcut(&next.scroll)?;
            let _ = parse_shortcut(&next.fullscreen)?;
        }
        *self.config.lock().unwrap() = next;
        let tid = self.thread_id.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                PostThreadMessageW(tid, WM_RELOAD_HOTKEYS, 0, 0);
            }
        }
        Ok(())
    }

    pub fn stop(&self) {
        let tid = self.thread_id.swap(0, Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                PostThreadMessageW(tid, WM_QUIT, 0, 0);
            }
        }
    }
}

unsafe fn unregister_all() {
    let _ = UnregisterHotKey(std::ptr::null_mut(), HK_ID_REGION);
    let _ = UnregisterHotKey(std::ptr::null_mut(), HK_ID_SCROLL);
    let _ = UnregisterHotKey(std::ptr::null_mut(), HK_ID_FULLSCREEN);
}

unsafe fn apply_thread_hotkeys(cfg: &HotkeyConfig) {
    unregister_all();
    if !cfg.enabled {
        return;
    }
    for (id, spec) in [
        (HK_ID_REGION, cfg.region.as_str()),
        (HK_ID_SCROLL, cfg.scroll.as_str()),
        (HK_ID_FULLSCREEN, cfg.fullscreen.as_str()),
    ] {
        if let Ok(Some((mods, vk))) = parse_shortcut(spec) {
            let _ = RegisterHotKey(std::ptr::null_mut(), id, mods, vk);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_and_special_shortcuts() {
        let (mods, vk) = parse_shortcut("Ctrl+Shift+A").unwrap().unwrap();
        assert_ne!(mods & MOD_CONTROL, 0);
        assert_ne!(mods & MOD_SHIFT, 0);
        assert_eq!(vk, b'A' as u32);

        let (_, prt_vk) = parse_shortcut("PrintScreen").unwrap().unwrap();
        assert_eq!(prt_vk, VK_SNAPSHOT as u32);

        assert!(parse_shortcut("None").unwrap().is_none());
        assert!(parse_shortcut("").unwrap().is_none());
        // Bare letter without modifier must be rejected so typing is never hijacked
        assert!(parse_shortcut("A").is_err());
        assert!(parse_shortcut("Shift+A").is_err());
    }
}
