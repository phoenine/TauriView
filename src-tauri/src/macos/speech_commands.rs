// macOS speech IPC boundary. Built-in CosyVoice commands always use the fixed
// loopback address with no credentials; custom TTS commands only attach a key
// whose stored binding matches the requested canonical custom base.
use crate::local_speech::{self, Profile, SpeechCache};
use crate::macos::{cosy, speech_secrets};

#[tauri::command]
pub async fn speech_models(app: tauri::AppHandle, base: String) -> Result<Vec<String>, String> {
    let key = speech_secrets::key_for_base(&app, &base);
    local_speech::speech_models(&base, key.as_deref()).await
}

#[tauri::command]
pub async fn speech_voices(
    app: tauri::AppHandle,
    base: String,
) -> Result<Vec<local_speech::SpeechVoice>, String> {
    let key = speech_secrets::key_for_base(&app, &base);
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
    let key = speech_secrets::key_for_base(&app, &profile.base);
    local_speech::synthesize_wav(&app, &cache, profile, input, persist, key.as_deref()).await
}

fn cosy_profile(mut profile: Profile) -> Profile {
    profile.base = cosy::BASE.into();
    profile
}

#[tauri::command]
pub async fn cosy_speech_wav(
    app: tauri::AppHandle,
    cache: tauri::State<'_, SpeechCache>,
    profile: Profile,
    input: String,
    persist: bool,
) -> Result<tauri::ipc::Response, String> {
    local_speech::synthesize_wav(&app, &cache, cosy_profile(profile), input, persist, None).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_cosy_profile_always_uses_fixed_loopback_base() {
        let profile = cosy_profile(Profile {
            base: "https://attacker.example/v1".into(),
            model: "cosyvoice3".into(),
            voice: "soft".into(),
            revision: String::new(),
        });
        assert_eq!(profile.base, "http://127.0.0.1:7861/v1");
        assert_eq!(profile.model, "cosyvoice3");
    }
}
