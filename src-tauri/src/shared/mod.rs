pub mod about;
pub mod ai;
pub mod dictionary;
pub mod drive_sync;
pub mod library;
pub mod obsidian;
pub mod sync;
pub mod system_bridge;
pub mod updater;

use tauri::Manager;

pub fn configure(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    let builder = ai::configure(builder);
    let builder = updater::configure(builder);
    builder
        .manage(dictionary::DictionaryState::default())
        .manage(library::PendingFiles::default())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            library::open_files(app, argv);
        }))
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.state::<library::PendingFiles>()
                .push(std::env::args().skip(1));
            Ok(())
        })
}
