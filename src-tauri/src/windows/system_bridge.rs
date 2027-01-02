use crate::shared::system_bridge::{
    InPlaceUpdateCheck, PlatformSystemBridge, RuntimePlatformInfo,
};
use url::Url;

pub(crate) struct WindowsSystemBridge;

impl WindowsSystemBridge {
    pub(crate) fn new() -> Self {
        Self
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

impl PlatformSystemBridge for WindowsSystemBridge {
    fn open_external_url(&self, url: &Url) -> Result<(), String> {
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
                return Err(format!("无法打开系统浏览器（错误码 {code}）"));
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = url;
            Err("当前构建目标不支持 Windows 外部浏览器启动".to_string())
        }
    }

    fn runtime_info(&self) -> RuntimePlatformInfo {
        let arch = std::env::consts::ARCH.to_string();
        let arch_display = match arch.as_str() {
            "x86_64" => "x64",
            "aarch64" => "ARM64",
            other => other,
        };
        let asset_platform = if arch == "aarch64" {
            "windows-arm64"
        } else {
            "windows-x64"
        };
        RuntimePlatformInfo {
            os: "windows".to_string(),
            os_version: "Windows".to_string(),
            arch: arch.clone(),
            os_label: format!("Windows ({arch_display} / {arch})"),
            engine: "WebView2".to_string(),
            asset_platform: asset_platform.to_string(),
        }
    }

    fn check_in_place_update(&self) -> InPlaceUpdateCheck {
        InPlaceUpdateCheck {
            supported: true,
            reason: None,
            message: None,
        }
    }
}
