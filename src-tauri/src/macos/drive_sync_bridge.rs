use crate::shared::drive_sync::bridge::{
    validate_google_auth_url, validate_secret_size, PlatformDriveBridge, SecretStore,
    KEYCHAIN_SERVICE,
};
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::Command;
use url::Url;

const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
const ERR_SEC_AUTH_FAILED: i32 = -25293;
const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

struct MacOsSecretStore;

impl SecretStore for MacOsSecretStore {
    fn get(&self, account_key: &str) -> Result<Option<String>, String> {
        match get_generic_password(KEYCHAIN_SERVICE, account_key) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| "钥匙串中的同步凭据编码无效，请重新授权".to_string()),
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(err)
                if err.code() == ERR_SEC_AUTH_FAILED
                    || err.code() == ERR_SEC_INTERACTION_NOT_ALLOWED =>
            {
                Err("无法访问 macOS 钥匙串（可能因应用重新签名或未授权），请在系统提示中允许或重新登录 Google 账号".into())
            }
            Err(err) => Err(format!("读取 macOS 钥匙串失败（错误码 {}）", err.code())),
        }
    }

    fn set(&self, account_key: &str, value: &str) -> Result<(), String> {
        validate_secret_size(value)?;
        set_generic_password(KEYCHAIN_SERVICE, account_key, value.as_bytes()).map_err(|err| {
            format!("写入 macOS 钥匙串失败（错误码 {}）", err.code())
        })
    }

    fn delete(&self, account_key: &str) -> Result<(), String> {
        match delete_generic_password(KEYCHAIN_SERVICE, account_key) {
            Ok(()) => Ok(()),
            Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(err) => Err(format!("清理 macOS 钥匙串失败（错误码 {}）", err.code())),
        }
    }
}

pub(crate) struct MacOsDriveBridge {
    secrets: MacOsSecretStore,
}

impl MacOsDriveBridge {
    pub(crate) fn new() -> Self {
        Self {
            secrets: MacOsSecretStore,
        }
    }
}

impl PlatformDriveBridge for MacOsDriveBridge {
    fn secret_store(&self) -> &dyn SecretStore {
        &self.secrets
    }

    fn open_auth_url(&self, url: &Url) -> Result<(), String> {
        validate_google_auth_url(url)?;
        Command::new("open")
            .arg(url.as_str())
            .spawn()
            .map_err(|e| format!("无法打开系统浏览器进行 Google 授权：{e}"))?;
        Ok(())
    }

    fn available_disk_space(&self, path: &Path) -> Result<Option<u64>, String> {
        let target = if path.exists() {
            path
        } else {
            path.parent().unwrap_or(path)
        };
        let c_path = CString::new(target.as_os_str().as_bytes())
            .map_err(|_| "磁盘路径包含非法空字节".to_string())?;
        // SAFETY: statvfs writes into a zeroed libc::statvfs struct for a valid NUL-terminated path.
        unsafe {
            let mut stat: libc::statvfs = std::mem::zeroed();
            if libc::statvfs(c_path.as_ptr(), &mut stat) == 0 {
                let avail = (stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64);
                return Ok(Some(avail));
            }
        }
        Ok(None)
    }

    fn is_metered_network(&self) -> Option<bool> {
        // macOS desktop rarely exposes metered links; treat unknown as non-metered so
        // background downloads are never blocked incorrectly. The shared engine still honors
        // the user's "非计量网络" preference whenever a platform provides a definitive answer.
        None
    }

    fn default_device_name(&self) -> String {
        if let Ok(output) = Command::new("scutil").args(["--get", "ComputerName"]).output() {
            if output.status.success() {
                let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !name.is_empty() {
                    return name;
                }
            }
        }
        std::env::var("HOSTNAME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Mac".to_string())
    }
}
