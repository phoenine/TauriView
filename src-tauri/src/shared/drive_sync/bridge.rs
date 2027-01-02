//! Platform abstraction boundary for Google Drive sync.
//! Shared code only calls these traits; OS implementations live in macos/ and windows/.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use url::Url;

pub const KEYCHAIN_SERVICE: &str = "com.tauriview.reader.gdrive";
/// Windows CRED_MAX_CREDENTIAL_BLOB_SIZE is 2560 bytes; enforce a stricter cross-platform cap.
pub const MAX_SECRET_BYTES: usize = 2048;

pub trait SecretStore: Send + Sync {
    fn get(&self, account_key: &str) -> Result<Option<String>, String>;
    fn set(&self, account_key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, account_key: &str) -> Result<(), String>;
}

pub trait PlatformDriveBridge: Send + Sync {
    fn secret_store(&self) -> &dyn SecretStore;
    fn open_auth_url(&self, url: &Url) -> Result<(), String>;
    fn available_disk_space(&self, path: &Path) -> Result<Option<u64>, String>;
    fn default_device_name(&self) -> String;
    /// Best-effort metered / expensive network detection (personal hotspot / metered link).
    /// Returning `None` or `Some(false)` means "not known to be metered" (never blocks downloads).
    fn is_metered_network(&self) -> Option<bool> {
        None
    }
}

/// Strict allowlist for external browser launch during OAuth authorization.
pub fn validate_google_auth_url(url: &Url) -> Result<(), String> {
    if url.scheme() != "https" {
        return Err("授权地址必须使用 HTTPS".into());
    }
    if url.host_str() != Some("accounts.google.com") {
        return Err("授权地址域名不在允许列表内".into());
    }
    if url.path() != "/o/oauth2/v2/auth" {
        return Err("授权地址路径不在允许列表内".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("授权地址不得包含用户凭据".into());
    }
    Ok(())
}

pub fn validate_secret_size(value: &str) -> Result<(), String> {
    if value.len() > MAX_SECRET_BYTES {
        return Err(format!(
            "凭据载荷过大（{} 字节，上限 {} 字节）",
            value.len(),
            MAX_SECRET_BYTES
        ));
    }
    Ok(())
}

/// In-memory secret store for tests (never touches OS Keychain / Credential Manager).
#[derive(Default)]
pub struct MemorySecretStore {
    entries: Mutex<HashMap<String, String>>,
}

impl MemorySecretStore {
    #[allow(dead_code)]
    pub fn snapshot(&self) -> HashMap<String, String> {
        self.entries.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

impl SecretStore for MemorySecretStore {
    fn get(&self, account_key: &str) -> Result<Option<String>, String> {
        let guard = self.entries.lock().map_err(|e| e.to_string())?;
        Ok(guard.get(account_key).cloned())
    }

    fn set(&self, account_key: &str, value: &str) -> Result<(), String> {
        validate_secret_size(value)?;
        let mut guard = self.entries.lock().map_err(|e| e.to_string())?;
        guard.insert(account_key.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account_key: &str) -> Result<(), String> {
        let mut guard = self.entries.lock().map_err(|e| e.to_string())?;
        guard.remove(account_key);
        Ok(())
    }
}
