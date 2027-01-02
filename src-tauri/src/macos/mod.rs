pub mod cosy;
pub mod drive_sync_bridge;
pub mod system_bridge;

use std::ffi::c_void;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    AppHandle, Emitter, Manager, Url,
};

pub fn drive_sync_bridge() -> Arc<dyn crate::shared::drive_sync::bridge::PlatformDriveBridge> {
    Arc::new(drive_sync_bridge::MacOsDriveBridge::new())
}

pub fn system_bridge() -> Arc<dyn crate::shared::system_bridge::PlatformSystemBridge> {
    Arc::new(system_bridge::MacOsSystemBridge::new())
}

pub fn configure(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .menu(menu)
        .manage(cosy::Cosy::default())
        .manage(crate::local_speech::SpeechCache::default())
}

pub fn on_event(app: &AppHandle, event: tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::Exit) {
        app.state::<cosy::Cosy>().shutdown();
    }
    if let tauri::RunEvent::Opened { urls } = event {
        crate::shared::library::open_files(app, urls.into_iter().filter_map(local_path));
    }
}

#[tauri::command]
pub fn set_fullscreen_mode(window: tauri::WebviewWindow, fullscreen: bool) -> Result<bool, String> {
    window
        .set_fullscreen(fullscreen)
        .map_err(|e| e.to_string())?;
    Ok(fullscreen)
}

fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    // Retain the native Edit, Services, Window and View menu actions.
    let menu = Menu::default(app)?;
    let items = menu.items()?;
    let about = MenuItem::with_id(app, "about", "关于我", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, "check-update", "检查更新…", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "设置…", true, Some("Cmd+Comma"))?;
    let open = MenuItem::with_id(app, "open-book", "打开电子书…", true, Some("Cmd+O"))?;
    let find = MenuItem::with_id(app, "find-book", "在书中查找…", true, Some("Cmd+F"))?;
    if let Some(sub) = items.first().and_then(|i| i.as_submenu()) {
        sub.insert(&about, 1)?;
        sub.insert(&check_update, 2)?;
        sub.insert(&settings, 3)?;
    }
    for item in &items {
        if let Some(sub) = item.as_submenu() {
            match sub.text()?.as_str() {
                "File" => sub.prepend(&open)?,
                "Edit" => sub.append(&find)?,
                _ => {}
            }
        }
    }
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if matches!(id, "open-book" | "find-book" | "settings" | "about" | "check-update") {
            let _ = app.emit("reader-menu", id);
        }
    });
    Ok(menu)
}

fn local_path(url: Url) -> Option<String> {
    url.to_file_path().ok()?.into_os_string().into_string().ok()
}

type CFRef = *const c_void;
#[link(name = "CoreText", kind = "framework")]
extern "C" {
    fn CTFontManagerCopyAvailableFontFamilyNames() -> CFRef;
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFArrayGetCount(array: CFRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CFRef, index: isize) -> CFRef;
    fn CFStringGetCString(string: CFRef, buffer: *mut i8, size: isize, encoding: u32) -> u8;
    fn CFRelease(value: CFRef);
}

#[tauri::command]
pub fn list_fonts() -> Vec<String> {
    const UTF8: u32 = 0x08000100;
    let mut fonts = Vec::new();
    // SAFETY: CoreText returns an owned CFArray of borrowed CFStrings. Keep it
    // alive until every bounded UTF-8 copy is complete, then release it once.
    unsafe {
        let array = CTFontManagerCopyAvailableFontFamilyNames();
        if array.is_null() {
            return fonts;
        }
        for index in 0..CFArrayGetCount(array) {
            let string = CFArrayGetValueAtIndex(array, index);
            let mut bytes = [0u8; 1024];
            if CFStringGetCString(
                string,
                bytes.as_mut_ptr().cast(),
                bytes.len() as isize,
                UTF8,
            ) != 0
            {
                if let Some(name) = std::ffi::CStr::from_bytes_until_nul(&bytes)
                    .ok()
                    .and_then(|s| s.to_str().ok())
                {
                    if !name.is_empty() && !name.starts_with('.') {
                        fonts.push(name.to_owned());
                    }
                }
            }
        }
        CFRelease(array);
    }
    fonts.sort();
    fonts.dedup();
    fonts
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finder_paths_are_local_and_decoded() {
        assert_eq!(
            local_path(Url::parse("file:///tmp/%E4%B9%A6%20A.epub").unwrap()).unwrap(),
            "/tmp/书 A.epub"
        );
        assert!(local_path(Url::parse("https://example.org/a.epub").unwrap()).is_none());
    }

    #[test]
    fn core_text_lists_public_families() {
        let fonts = list_fonts();
        assert!(!fonts.is_empty());
        assert!(fonts.windows(2).all(|pair| pair[0] < pair[1]));
    }
}
