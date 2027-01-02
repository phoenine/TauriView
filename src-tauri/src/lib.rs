mod shared;

#[cfg(target_os = "macos")]
#[path = "shared/local_speech.rs"]
mod local_speech;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

// 非 macOS 桌面沿用原有的无边框窗口和本地语音桥接。
#[cfg(not(target_os = "macos"))]
mod windows;
#[cfg(not(target_os = "macos"))]
use windows as platform;

use shared::{about, ai, dictionary, drive_sync, library, obsidian, sync, updater};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = shared::configure(tauri::Builder::default());
    let builder = builder.manage(about::SystemBridgeState(platform::system_bridge()));
    let builder = drive_sync::configure(builder, platform::drive_sync_bridge());
    platform::configure(builder)
        .invoke_handler(tauri::generate_handler![
            about::open_about_url,
            about::get_app_runtime_info,
            updater::check_github_release,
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
            drive_sync::drive_builtin_client_info,
            drive_sync::drive_auth_start,
            drive_sync::drive_auth_cancel,
            drive_sync::drive_auth_status,
            drive_sync::drive_auth_sign_out,
            drive_sync::drive_ensure_layout,
            drive_sync::drive_get_start_token,
            drive_sync::drive_list_changes,
            drive_sync::drive_list_files,
            drive_sync::drive_read_json,
            drive_sync::drive_upsert_json,
            drive_sync::drive_trash_file,
            drive_sync::drive_untrash_file,
            drive_sync::drive_epub_upload,
            drive_sync::drive_epub_download,
            drive_sync::drive_cancel_transfers,
            #[cfg(target_os = "macos")]
            local_speech::speech_cache,
            #[cfg(target_os = "macos")]
            platform::speech_commands::speech_models,
            #[cfg(target_os = "macos")]
            platform::speech_commands::speech_voices,
            #[cfg(target_os = "macos")]
            platform::speech_commands::speech_wav,
            #[cfg(target_os = "macos")]
            platform::speech_commands::cosy_speech_wav,
            #[cfg(target_os = "macos")]
            platform::speech_secrets::speech_api_key_status,
            #[cfg(target_os = "macos")]
            platform::speech_secrets::speech_api_key_set,
            #[cfg(target_os = "macos")]
            platform::speech_secrets::speech_api_key_delete,
            #[cfg(target_os = "macos")]
            platform::speech_secrets::speech_api_key_migrate,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_available,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_status,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_service_probe,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_select_project,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_forget,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_pick_reference_audio,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_import_voice,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_download_start,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_download_cancel,
            #[cfg(target_os = "macos")]
            platform::cosy::cosy_start,
            platform::list_fonts,
            platform::set_fullscreen_mode,
            #[cfg(not(target_os = "macos"))]
            platform::tts::tts_request
        ])
        .build(tauri::generate_context!())
        .expect("TauriView 启动失败")
        .run(platform::on_event);
}
