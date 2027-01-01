mod shared;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

// 非 macOS 桌面沿用原有的无边框窗口和本地语音桥接。
#[cfg(not(target_os = "macos"))]
mod windows;
#[cfg(not(target_os = "macos"))]
use windows as platform;

use shared::{ai, dictionary, library, obsidian, sync};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = shared::configure(tauri::Builder::default());
    platform::configure(builder)
        .invoke_handler(tauri::generate_handler![
            library::library_dir,
            library::import_book,
            library::take_pending_files,
            ai::list_ai_models,
            ai::start_ai_request,
            ai::cancel_ai_request,
            obsidian::export_obsidian,
            obsidian::validate_obsidian_vault,
            dictionary::list_dictionaries,
            dictionary::lookup_dictionary,
            dictionary::import_dictionary,
            dictionary::set_dictionary_enabled,
            sync::sync_hash_file,
            sync::sync_inspect_epub,
            sync::sync_install_epub,
            sync::sync_verify_edition,
            platform::list_fonts,
            platform::set_fullscreen_mode,
            #[cfg(not(target_os = "macos"))]
            platform::tts::tts_request
        ])
        .build(tauri::generate_context!())
        .expect("TauriView 启动失败")
        .run(platform::on_event);
}
