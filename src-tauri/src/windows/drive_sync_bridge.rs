use crate::shared::drive_sync::bridge::{
    validate_google_auth_url, validate_secret_size, PlatformDriveBridge, SecretStore,
    KEYCHAIN_SERVICE,
};
use std::path::Path;
use url::Url;

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn cred_target_name(account_key: &str) -> String {
    format!("{KEYCHAIN_SERVICE}:{account_key}")
}

struct WindowsSecretStore;

#[cfg(windows)]
impl SecretStore for WindowsSecretStore {
    fn get(&self, account_key: &str) -> Result<Option<String>, String> {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
        use windows_sys::Win32::Security::Credentials::{
            CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
        };

        let target = to_wide_null(&cred_target_name(account_key));
        let mut cred_ptr: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: CredReadW writes a valid CREDENTIALW pointer on success, which we always CredFree.
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) };
        if ok == 0 {
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(format!("读取 Windows 凭据管理器失败（错误码 {code}）"));
        }
        let result = unsafe {
            let cred = &*cred_ptr;
            if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                Ok(None)
            } else {
                let bytes = std::slice::from_raw_parts(
                    cred.CredentialBlob,
                    cred.CredentialBlobSize as usize,
                );
                String::from_utf8(bytes.to_vec())
                    .map(Some)
                    .map_err(|_| "Windows 凭据管理器中的同步凭据编码无效，请重新授权".to_string())
            }
        };
        unsafe { CredFree(cred_ptr.cast()) };
        result
    }

    fn set(&self, account_key: &str, value: &str) -> Result<(), String> {
        use windows_sys::Win32::Foundation::GetLastError;
        use windows_sys::Win32::Security::Credentials::{
            CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        };

        validate_secret_size(value)?;
        let mut target = to_wide_null(&cred_target_name(account_key));
        let mut user = to_wide_null(account_key);
        let mut blob = value.as_bytes().to_vec();
        let cred = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            Comment: std::ptr::null_mut(),
            LastWritten: unsafe { std::mem::zeroed() },
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: std::ptr::null_mut(),
            TargetAlias: std::ptr::null_mut(),
            UserName: user.as_mut_ptr(),
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            let code = unsafe { GetLastError() };
            return Err(format!("写入 Windows 凭据管理器失败（错误码 {code}）"));
        }
        Ok(())
    }

    fn delete(&self, account_key: &str) -> Result<(), String> {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
        use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};

        let target = to_wide_null(&cred_target_name(account_key));
        let ok = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(());
            }
            return Err(format!("清理 Windows 凭据管理器失败（错误码 {code}）"));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
impl SecretStore for WindowsSecretStore {
    fn get(&self, _account_key: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account_key: &str, value: &str) -> Result<(), String> {
        validate_secret_size(value)
    }

    fn delete(&self, _account_key: &str) -> Result<(), String> {
        Ok(())
    }
}

pub(crate) struct WindowsDriveBridge {
    secrets: WindowsSecretStore,
}

impl WindowsDriveBridge {
    pub(crate) fn new() -> Self {
        Self {
            secrets: WindowsSecretStore,
        }
    }
}

impl PlatformDriveBridge for WindowsDriveBridge {
    fn secret_store(&self) -> &dyn SecretStore {
        &self.secrets
    }

    fn open_auth_url(&self, url: &Url) -> Result<(), String> {
        validate_google_auth_url(url)?;
        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::Shell::ShellExecuteW;
            use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
            let verb = to_wide_null("open");
            let target = to_wide_null(url.as_str());
            let code = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    verb.as_ptr(),
                    target.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOWNORMAL,
                )
            } as isize;
            if code <= 32 {
                return Err(format!("无法打开系统浏览器进行 Google 授权（错误码 {code}）"));
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            Err("当前目标不支持 Windows 外部浏览器启动".into())
        }
    }

    fn available_disk_space(&self, path: &Path) -> Result<Option<u64>, String> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
            let target = if path.exists() {
                path
            } else {
                path.parent().unwrap_or(path)
            };
            let wide = to_wide_null(&target.to_string_lossy());
            let mut free_bytes: u64 = 0;
            let ok = unsafe {
                GetDiskFreeSpaceExW(
                    wide.as_ptr(),
                    &mut free_bytes,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if ok != 0 {
                return Ok(Some(free_bytes));
            }
            return Ok(None);
        }
        #[cfg(not(windows))]
        {
            let _ = path;
            Ok(None)
        }
    }

    fn is_metered_network(&self) -> Option<bool> {
        // Safe fallback: querying WinRT ConnectionCost requires additional COM bindings;
        // unknown is treated as non-metered so user-initiated and background downloads are not
        // wrongly blocked. The shared preference still pauses auto-downloads when a value is known.
        None
    }

    fn default_device_name(&self) -> String {
        std::env::var("COMPUTERNAME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Windows PC".to_string())
    }
}
