use crate::shared::system_bridge::PlatformSystemBridge;
use crate::shared::updater;
use serde::Serialize;
use std::sync::Arc;
use url::Url;

pub const GITHUB_REPO_URL: &str = "https://github.com/phoenine/TauriView";
const ALLOWED_REPO_PATH: &str = "/phoenine/TauriView";
const ALLOWED_REPO_PREFIX: &str = "/phoenine/TauriView/";

pub struct SystemBridgeState(pub Arc<dyn PlatformSystemBridge>);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppRuntimeInfo {
    pub version: String,
    pub os: String,
    pub os_version: String,
    pub arch: String,
    pub os_label: String,
    pub engine: String,
    pub asset_platform: String,
    pub repo_url: String,
    pub updater_mode: String,
    pub updater_reason: Option<String>,
    pub updater_hint: Option<String>,
}

/// Strict allowlist for external browser links triggered from the About / Updater UI.
pub fn validate_about_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2400 {
        return Err("外部链接长度无效".to_string());
    }
    let url = Url::parse(trimmed).map_err(|_| "外部链接格式无效".to_string())?;
    if url.scheme() != "https" {
        return Err("仅允许打开 HTTPS 链接".to_string());
    }
    if url.host_str() != Some("github.com") {
        return Err("目标域名不在允许列表内".to_string());
    }
    if url.port().is_some() {
        return Err("目标地址不得指定非标准端口".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("目标地址不得包含用户凭据".to_string());
    }
    let path = url.path();
    let lower_path = path.to_ascii_lowercase();
    if path.split('/').any(|seg| seg == "..")
        || path.contains('\\')
        || lower_path.contains("%2e")
        || lower_path.contains("%2f")
        || lower_path.contains("%5c")
    {
        return Err("目标路径包含非法跳转".to_string());
    }
    let allowed = path == ALLOWED_REPO_PATH || path.starts_with(ALLOWED_REPO_PREFIX);
    if !allowed {
        return Err("仅允许访问 TauriView 官方 GitHub 仓库页面".to_string());
    }
    Ok(url)
}

#[tauri::command]
pub fn open_about_url(
    state: tauri::State<'_, SystemBridgeState>,
    url: String,
) -> Result<(), String> {
    let parsed = validate_about_url(&url)?;
    state.0.open_external_url(&parsed)
}

#[tauri::command]
pub fn get_app_runtime_info(
    app: tauri::AppHandle,
    state: tauri::State<'_, SystemBridgeState>,
) -> AppRuntimeInfo {
    let rt = state.0.runtime_info();
    let version = app.package_info().version.to_string();
    let pubkey_ready = updater::has_configured_pubkey(&app);
    let in_place = state.0.check_in_place_update();

    let (updater_mode, updater_reason, updater_hint) = if !pubkey_ready {
        (
            "manual".to_string(),
            Some("unconfigured_pubkey".to_string()),
            Some("当前构建未启用签名自动更新，点击按钮将前往 GitHub 下载对应平台的最新安装包。".to_string()),
        )
    } else if !in_place.supported {
        ("manual".to_string(), in_place.reason, in_place.message)
    } else {
        ("auto".to_string(), None, None)
    };

    AppRuntimeInfo {
        version,
        os: rt.os,
        os_version: rt.os_version,
        arch: rt.arch,
        os_label: rt.os_label,
        engine: rt.engine,
        asset_platform: rt.asset_platform,
        repo_url: GITHUB_REPO_URL.to_string(),
        updater_mode,
        updater_reason,
        updater_hint,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_official_repo_and_subpaths() {
        for url in [
            "https://github.com/phoenine/TauriView",
            "https://github.com/phoenine/TauriView/releases",
            "https://github.com/phoenine/TauriView/releases/tag/v0.2.0",
            "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_aarch64.dmg",
            "https://github.com/phoenine/TauriView/issues/new?labels=feedback&body=hello",
            "https://github.com/phoenine/TauriView/blob/main/LICENSE",
        ] {
            assert!(validate_about_url(url).is_ok(), "should allow {url}");
        }
    }

    #[test]
    fn rejects_non_allowlisted_urls() {
        for url in [
            "http://github.com/phoenine/TauriView",
            "https://github.com/other/repo",
            "https://github.com/phoenine/TauriViewEvil",
            "https://evil.example.com/phoenine/TauriView",
            "https://user:pass@github.com/phoenine/TauriView",
            "https://github.com:8443/phoenine/TauriView",
            "https://github.com/phoenine/TauriView/%2e%2e%2f%2e%2e%2fsettings",
            "https://github.com/phoenine/TauriView/%2E%2E/other",
            "https://github.com/phoenine/TauriView/%5c..%5csettings",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "",
        ] {
            assert!(validate_about_url(url).is_err(), "should reject {url}");
        }
    }
}
