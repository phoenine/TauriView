pub mod cosy;
pub mod drive_sync_bridge;
pub mod speech_commands;
pub mod speech_secrets;
pub mod system_bridge;

use std::ffi::c_void;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    window::{Effect, EffectState, EffectsBuilder},
    AppHandle, Emitter, Manager, Url,
};

pub const READER_MENU_EVENT: &str = "reader-menu";

pub const READER_MENU_IDS: &[&str] = &[
    "open-book",
    "export-obsidian",
    "find-book",
    "about",
    "check-update",
    "settings",
    "toggle-sidebar",
    "toggle-appearance",
    "back-to-shelf",
    "toggle-toc",
    "toggle-annotations",
    "toggle-typography",
    "font-size-up",
    "font-size-down",
    "toggle-listening",
    "toggle-bookmark",
];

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
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let effects = EffectsBuilder::new()
                    .effect(Effect::Sidebar)
                    .state(EffectState::FollowsWindowActiveState)
                    .radius(12.0)
                    .build();
                // Best-effort native NSVisualEffectView vibrancy; frontend keeps CSS glass fallback.
                let _ = window.set_effects(effects);
            }
            Ok(())
        })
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
    // Retain native Edit, Services, Window and View menu actions while adding
    // localized macOS reading shortcuts and chrome toggles.
    let menu = Menu::default(app)?;
    let items = menu.items()?;
    let about = MenuItem::with_id(app, "about", "关于我", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, "check-update", "检查更新…", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "设置…", true, Some("Cmd+Comma"))?;
    let open = MenuItem::with_id(app, "open-book", "打开电子书…", true, Some("Cmd+O"))?;
    let export_obsidian = MenuItem::with_id(
        app,
        "export-obsidian",
        "导出批注到 Obsidian",
        true,
        Some("Cmd+Shift+E"),
    )?;
    let find = MenuItem::with_id(app, "find-book", "查找…", true, Some("Cmd+F"))?;
    let toggle_sidebar = MenuItem::with_id(
        app,
        "toggle-sidebar",
        "显示/隐藏侧边栏",
        true,
        Some("Cmd+Alt+S"),
    )?;
    let toggle_appearance = MenuItem::with_id(
        app,
        "toggle-appearance",
        "切换浅色 / 深色外观",
        true,
        Some("Cmd+Shift+D"),
    )?;

    if let Some(sub) = items.first().and_then(|i| i.as_submenu()) {
        sub.insert(&about, 1)?;
        sub.insert(&check_update, 2)?;
        sub.insert(&settings, 3)?;
    }

    let mut view_idx: Option<usize> = None;
    for (idx, item) in items.iter().enumerate() {
        if let Some(sub) = item.as_submenu() {
            match sub.text()?.as_str() {
                "File" => {
                    let _ = sub.set_text("文件");
                    sub.prepend(&PredefinedMenuItem::separator(app)?)?;
                    sub.prepend(&export_obsidian)?;
                    sub.prepend(&open)?;
                }
                "Edit" => {
                    let _ = sub.set_text("编辑");
                    sub.append(&PredefinedMenuItem::separator(app)?)?;
                    sub.append(&find)?;
                }
                "View" => {
                    let _ = sub.set_text("显示");
                    view_idx = Some(idx);
                    sub.prepend(&PredefinedMenuItem::separator(app)?)?;
                    sub.prepend(&toggle_appearance)?;
                    sub.prepend(&toggle_sidebar)?;
                }
                "Window" => {
                    let _ = sub.set_text("窗口");
                }
                "Help" => {
                    let _ = sub.set_text("帮助");
                }
                _ => {}
            }
        }
    }

    let back_to_shelf = MenuItem::with_id(app, "back-to-shelf", "返回书架", true, Some("Cmd+["))?;
    let toggle_toc = MenuItem::with_id(app, "toggle-toc", "目录", true, Some("Cmd+Shift+T"))?;
    let toggle_annotations = MenuItem::with_id(
        app,
        "toggle-annotations",
        "标注与笔记",
        true,
        Some("Cmd+Shift+A"),
    )?;
    let toggle_typography =
        MenuItem::with_id(app, "toggle-typography", "排版与纸张主题", true, Some("Cmd+T"))?;
    let font_up = MenuItem::with_id(app, "font-size-up", "增大字号", true, Some("Cmd+="))?;
    let font_down = MenuItem::with_id(app, "font-size-down", "减小字号", true, Some("Cmd+-"))?;
    let toggle_listening =
        MenuItem::with_id(app, "toggle-listening", "朗读听书", true, Some("Cmd+Shift+L"))?;
    let toggle_bookmark =
        MenuItem::with_id(app, "toggle-bookmark", "添加/取消书签", true, Some("Cmd+D"))?;

    let reading_menu = Submenu::with_items(
        app,
        "阅读",
        true,
        &[
            &back_to_shelf,
            &PredefinedMenuItem::separator(app)?,
            &toggle_toc,
            &toggle_annotations,
            &toggle_bookmark,
            &PredefinedMenuItem::separator(app)?,
            &toggle_typography,
            &font_up,
            &font_down,
            &PredefinedMenuItem::separator(app)?,
            &toggle_listening,
        ],
    )?;

    if let Some(pos) = view_idx {
        menu.insert(&reading_menu, pos + 1)?;
    } else {
        menu.append(&reading_menu)?;
    }

    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if is_reader_menu_id(id) {
            let _ = app.emit(READER_MENU_EVENT, id);
        }
    });
    Ok(menu)
}

fn is_reader_menu_id(id: &str) -> bool {
    READER_MENU_IDS.contains(&id)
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

    #[test]
    fn reader_menu_ids_cover_core_and_reading_actions() {
        for id in [
            "open-book",
            "settings",
            "about",
            "check-update",
            "find-book",
            "toggle-sidebar",
            "toggle-appearance",
            "back-to-shelf",
            "toggle-toc",
            "toggle-annotations",
            "toggle-typography",
            "toggle-listening",
            "toggle-bookmark",
        ] {
            assert!(is_reader_menu_id(id), "missing menu id {id}");
        }
        assert!(!is_reader_menu_id("unknown-menu-action"));
    }
}
