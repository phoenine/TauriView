pub mod drive_sync_bridge;
pub mod system_bridge;
pub mod tts;
use std::sync::{Arc, Mutex};
use tauri::Manager;

pub fn drive_sync_bridge() -> Arc<dyn crate::shared::drive_sync::bridge::PlatformDriveBridge> {
    Arc::new(drive_sync_bridge::WindowsDriveBridge::new())
}

pub fn system_bridge() -> Arc<dyn crate::shared::system_bridge::PlatformSystemBridge> {
    Arc::new(system_bridge::WindowsSystemBridge::new())
}

pub fn configure(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .manage(FullscreenRestore::default())
        .manage(tts::TtsState::default())
}

pub fn on_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::Exit) {
        app.state::<tts::TtsState>().stop();
    }
}

/// 进入全屏前窗口是否处于最大化状态，退出全屏时按原状态还原。
#[derive(Default)]
pub(crate) struct FullscreenRestore(Mutex<bool>);

#[tauri::command]
pub(crate) fn set_fullscreen_mode(
    window: tauri::WebviewWindow,
    restore: tauri::State<'_, FullscreenRestore>,
    fullscreen: bool,
) -> Result<bool, String> {
    if fullscreen {
        let was_max = window.is_maximized().unwrap_or(false);
        if let Ok(mut guard) = restore.0.lock() {
            *guard = was_max;
        }
        // Windows 无边框窗口在最大化态直接 set_fullscreen(true) 时，
        // 系统容易按工作区裁切、底部任务栏不会被盖住；先取消最大化并关闭窗口阴影再进入全屏。
        if was_max {
            let _ = window.unmaximize();
        }
        let _ = window.set_shadow(false);
        window.set_fullscreen(true).map_err(|e| e.to_string())?;
        let _ = window.set_focus();
        Ok(true)
    } else {
        window.set_fullscreen(false).map_err(|e| e.to_string())?;
        let _ = window.set_shadow(true);
        let should_max = restore
            .0
            .lock()
            .ok()
            .map(|mut g| std::mem::replace(&mut *g, false))
            .unwrap_or(false);
        if should_max {
            let _ = window.maximize();
        }
        Ok(false)
    }
}

/// 枚举本机已安装的字体族（GDI EnumFontFamiliesEx），给前端的字体下拉框用
#[cfg(windows)]
#[tauri::command]
pub(crate) fn list_fonts() -> Vec<String> {
    use windows_sys::Win32::Graphics::Gdi::{
        EnumFontFamiliesExW, GetDC, ReleaseDC, DEFAULT_CHARSET, LOGFONTW, TEXTMETRICW,
    };

    unsafe extern "system" fn collect(
        logfont: *const LOGFONTW,
        _metric: *const TEXTMETRICW,
        _font_type: u32,
        param: isize,
    ) -> i32 {
        let list = &mut *(param as *mut Vec<String>);
        let raw = (*logfont).lfFaceName;
        let len = raw.iter().position(|c| *c == 0).unwrap_or(raw.len());
        let name = String::from_utf16_lossy(&raw[..len]);
        // 以 @ 开头的是竖排变体，跳过；重名只留一次
        let meaningful = name.chars().any(|c| c.is_alphanumeric());
        if meaningful && !name.starts_with('@') && !list.iter().any(|n| n == &name) {
            list.push(name);
        }
        1
    }

    let mut names: Vec<String> = Vec::new();
    unsafe {
        let hdc = GetDC(std::ptr::null_mut());
        if !hdc.is_null() {
            let mut lf: LOGFONTW = std::mem::zeroed();
            lf.lfCharSet = DEFAULT_CHARSET as u8;
            EnumFontFamiliesExW(
                hdc,
                &lf,
                Some(collect),
                &mut names as *mut Vec<String> as isize,
                0,
            );
            ReleaseDC(std::ptr::null_mut(), hdc);
        }
    }
    names.sort_by_key(|n| n.to_lowercase());
    names
}

#[cfg(not(windows))]
#[tauri::command]
pub(crate) fn list_fonts() -> Vec<String> {
    Vec::new()
}
