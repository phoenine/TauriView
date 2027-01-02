// macOS speech IPC boundary: injects the Keychain-backed API Key inside Rust so
// the renderer never receives or stores the secret.
use crate::local_speech::{self, Profile, SpeechCache};
use crate::macos::speech_secrets;

#[tauri::command]
pub async fn speech_models(app: tauri::AppHandle, base: String) -> Result<Vec<String>, String> {
    let key = speech_secrets::load_api_key(&app);
    local_speech::speech_models(&base, key.as_deref()).await
}

#[tauri::command]
pub async fn speech_voices(
    app: tauri::AppHandle,
    base: String,
) -> Result<Vec<local_speech::SpeechVoice>, String> {
    let key = speech_secrets::load_api_key(&app);
    local_speech::speech_voices(&base, key.as_deref()).await
}

#[tauri::command]
pub async fn speech_wav(
    app: tauri::AppHandle,
    cache: tauri::State<'_, SpeechCache>,
    profile: Profile,
    input: String,
    persist: bool,
) -> Result<tauri::ipc::Response, String> {
    let key = speech_secrets::load_api_key(&app);
    local_speech::synthesize_wav(&app, &cache, profile, input, persist, key.as_deref()).await
}
