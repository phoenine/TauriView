use crate::shared::system_bridge::{
    InPlaceUpdateCheck, PlatformSystemBridge, RuntimePlatformInfo,
};
use std::path::Path;
use std::process::Command;
use url::Url;

pub(crate) struct MacOsSystemBridge;

impl MacOsSystemBridge {
    pub(crate) fn new() -> Self {
        Self
    }
}

fn macos_product_version() -> String {
    Command::new("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
}

fn find_app_bundle_root(exe: &Path) -> Option<&Path> {
    exe.ancestors().find(|p| {
        p.extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    })
}

fn is_dir_writable(dir: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: access(2) checks write permission on a valid NUL-terminated path.
    unsafe { libc::access(c_path.as_ptr(), libc::W_OK) == 0 }
}

impl PlatformSystemBridge for MacOsSystemBridge {
    fn open_external_url(&self, url: &Url) -> Result<(), String> {
        Command::new("open")
            .arg(url.as_str())
            .spawn()
            .map_err(|e| format!("无法打开系统浏览器：{e}"))?;
        Ok(())
    }

    fn runtime_info(&self) -> RuntimePlatformInfo {
        let arch = std::env::consts::ARCH.to_string();
        let arch_display = match arch.as_str() {
            "aarch64" => "Apple Silicon",
            "x86_64" => "Intel",
            other => other,
        };
        let ver = macos_product_version();
        let os_version = if ver.is_empty() {
            "macOS".to_string()
        } else {
            format!("macOS {ver}")
        };
        let asset_platform = if arch == "aarch64" {
            "macos-arm64"
        } else {
            "macos-x64"
        };
        RuntimePlatformInfo {
            os: "macos".to_string(),
            os_version: os_version.clone(),
            arch: arch.clone(),
            os_label: format!("{os_version} ({arch_display} / {arch})"),
            engine: "WKWebView".to_string(),
            asset_platform: asset_platform.to_string(),
        }
    }

    fn check_in_place_update(&self) -> InPlaceUpdateCheck {
        let Ok(exe) = std::env::current_exe() else {
            return InPlaceUpdateCheck {
                supported: false,
                reason: Some("unknown_exe_path".to_string()),
                message: Some(
                    "无法确认当前应用安装路径，暂不支持原地自动更新，请前往 GitHub 手动下载安装包。"
                        .to_string(),
                ),
            };
        };
        let exe_str = exe.to_string_lossy();
        if exe_str.contains("/AppTranslocation/") || exe_str.starts_with("/Volumes/") {
            return InPlaceUpdateCheck {
                supported: false,
                reason: Some("app_translocation".to_string()),
                message: Some(
                    "检测到当前正从磁盘映像或系统隔离路径运行，暂不支持原地自动更新。请先将 TauriView 拖入「应用程序」文件夹，或直接前往 GitHub 下载安装包。"
                        .to_string(),
                ),
            };
        }
        if let Some(bundle) = find_app_bundle_root(&exe) {
            if let Some(parent) = bundle.parent() {
                if !is_dir_writable(parent) {
                    return InPlaceUpdateCheck {
                        supported: false,
                        reason: Some("readonly_bundle".to_string()),
                        message: Some(
                            "当前应用所在目录缺少写入权限，无法原地自动更新。可点击下方按钮前往 GitHub 手动下载新版本。"
                                .to_string(),
                        ),
                    };
                }
            }
        }
        InPlaceUpdateCheck {
            supported: true,
            reason: None,
            message: None,
        }
    }
}
