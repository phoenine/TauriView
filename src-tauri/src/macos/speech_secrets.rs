// macOS Keychain storage for the optional custom TTS API Key.
// The key is never returned to the renderer; on Keychain failure it falls back
// to a 0600 file inside a 0700 app-specific directory under Preferences
// (outside the webview fs scope).
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};
use serde::Serialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

const KEYCHAIN_SERVICE: &str = "com.tauriview.reader.tts";
const KEYCHAIN_ACCOUNT: &str = "api-key";
const MAX_KEY_BYTES: usize = 4096;
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyStatus {
    pub configured: bool,
    pub storage: String,
}

impl ApiKeyStatus {
    fn none() -> Self {
        Self {
            configured: false,
            storage: "none".into(),
        }
    }

    fn new(storage: &str) -> Self {
        Self {
            configured: true,
            storage: storage.into(),
        }
    }
}

fn validate_key(value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err("API Key 不能为空。".into());
    }
    if value.len() > MAX_KEY_BYTES {
        return Err("API Key 过长。".into());
    }
    if value
        .chars()
        .any(|ch| ch == '\0' || ch == '\n' || ch == '\r')
    {
        return Err("API Key 包含无效字符。".into());
    }
    Ok(())
}

fn describe_error(action: &str, code: i32) -> String {
    format!("{action} macOS 钥匙串失败（错误码 {code}）")
}

fn fallback_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .home_dir()
        .map_err(|_| "无法定位配置目录")?
        .join("Library/Preferences")
        .join(format!("{}.tts-secrets", app.config().identifier))
        .join("api-key"))
}

fn legacy_fallback_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().home_dir().ok().map(|home| {
        home.join("Library/Preferences")
            .join(format!("{}.tts-api-key", app.config().identifier))
    })
}

#[cfg(unix)]
fn write_private(path: &Path, value: &str) -> Result<(), String> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建密钥配置目录。")?;
        let meta = fs::symlink_metadata(parent).map_err(|_| "无法读取密钥配置目录。")?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err("密钥配置目录无效。".into());
        }
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|_| "无法设置密钥配置目录权限。")?;
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err("本机密钥回退路径无效。".into());
        }
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| "无法写入本机密钥回退文件。")?;
    file.write_all(value.as_bytes())
        .map_err(|_| "无法写入本机密钥回退文件。")?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|_| "无法设置本机密钥文件权限。")?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, value: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建密钥配置目录。")?;
    }
    fs::write(path, value).map_err(|_| "无法写入本机密钥回退文件。".to_string())
}

fn read_fallback(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Refuse group/other readable fallback files instead of trusting old modes.
        if meta.permissions().mode() & 0o077 != 0 {
            return None;
        }
    }
    let text = fs::read_to_string(path).ok()?;
    let trimmed = text.trim_end_matches(['\r', '\n']);
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn delete_fallback(path: &Path) {
    let _ = fs::remove_file(path);
}

fn delete_all_fallbacks(app: &AppHandle) {
    if let Ok(path) = fallback_path(app) {
        delete_fallback(&path);
    }
    if let Some(path) = legacy_fallback_path(app) {
        delete_fallback(&path);
    }
}

fn read_fallback_migrating(app: &AppHandle) -> Option<String> {
    if let Ok(path) = fallback_path(app) {
        if let Some(value) = read_fallback(&path) {
            return Some(value);
        }
    }
    // Migrate the previous single-file fallback path when present.
    let legacy = legacy_fallback_path(app)?;
    let value = read_fallback(&legacy)?;
    if let Ok(path) = fallback_path(app) {
        if write_private(&path, &value).is_ok() {
            delete_fallback(&legacy);
        }
    }
    Some(value)
}

fn keychain_get() -> Result<Option<String>, i32> {
    match get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(text) if text.is_empty() => Ok(None),
            Ok(text) => Ok(Some(text)),
            Err(_) => Err(-1),
        },
        Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
        Err(err) => Err(err.code()),
    }
}

fn keychain_delete() -> Result<(), String> {
    match delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(()) => Ok(()),
        Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
        Err(err) => Err(describe_error("清理", err.code())),
    }
}

fn status_for(app: &AppHandle) -> ApiKeyStatus {
    match keychain_get() {
        Ok(Some(_)) => {
            delete_all_fallbacks(app);
            ApiKeyStatus::new("keychain")
        }
        Ok(None) | Err(_) => {
            if read_fallback_migrating(app).is_some() {
                ApiKeyStatus::new("fallback")
            } else {
                ApiKeyStatus::none()
            }
        }
    }
}

/// Internal helper used by the speech commands; never exposed over IPC.
pub fn load_api_key(app: &AppHandle) -> Option<String> {
    match keychain_get() {
        Ok(Some(key)) => {
            delete_all_fallbacks(app);
            Some(key)
        }
        Ok(None) | Err(_) => read_fallback_migrating(app),
    }
}

#[tauri::command]
pub fn speech_api_key_status(app: AppHandle) -> ApiKeyStatus {
    status_for(&app)
}

#[tauri::command]
pub fn speech_api_key_set(app: AppHandle, value: String) -> Result<ApiKeyStatus, String> {
    validate_key(&value)?;
    let path = fallback_path(&app)?;
    match set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, value.as_bytes()) {
        Ok(()) => {
            delete_all_fallbacks(&app);
            Ok(ApiKeyStatus::new("keychain"))
        }
        Err(_) => {
            write_private(&path, &value)?;
            if let Some(legacy) = legacy_fallback_path(&app) {
                delete_fallback(&legacy);
            }
            Ok(ApiKeyStatus::new("fallback"))
        }
    }
}

#[tauri::command]
pub fn speech_api_key_delete(app: AppHandle) -> Result<ApiKeyStatus, String> {
    keychain_delete()?;
    delete_all_fallbacks(&app);
    Ok(ApiKeyStatus::none())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_api_key_payloads_without_touching_keychain() {
        assert!(validate_key("sk-test-123").is_ok());
        assert!(validate_key("").is_err());
        assert!(validate_key(&"a".repeat(MAX_KEY_BYTES + 1)).is_err());
        assert!(validate_key("line\nbreak").is_err());
        assert!(validate_key("nul\0byte").is_err());
    }

    #[test]
    fn fallback_file_roundtrip_uses_private_directory_and_permissions() {
        let dir = std::env::temp_dir().join(format!("speech-secret-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("com.tauriview.reader.tts-secrets").join("api-key");
        assert!(read_fallback(&path).is_none());
        write_private(&path, "sk-fallback").unwrap();
        assert_eq!(read_fallback(&path).as_deref(), Some("sk-fallback"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let dir_mode = fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }
        // Symlinks must not be read or written as fallback files.
        let link = dir.join("link");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(read_fallback(&link).is_none());
            assert!(write_private(&link, "sk-overwrite").is_err());
            assert_eq!(read_fallback(&path).as_deref(), Some("sk-fallback"));
            // Read-back refuses files that became group/other readable.
            use std::os::unix::fs::PermissionsExt;
            let loose = dir.join("loose");
            fs::write(&loose, "sk-loose").unwrap();
            fs::set_permissions(&loose, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(read_fallback(&loose).is_none());
        }
        delete_fallback(&path);
        assert!(read_fallback(&path).is_none());
        let _ = fs::remove_dir_all(dir);
    }
}
