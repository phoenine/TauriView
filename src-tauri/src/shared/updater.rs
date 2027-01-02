use crate::shared::about::{validate_about_url, SystemBridgeState, GITHUB_REPO_URL};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::time::Duration;

const GITHUB_LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/phoenine/TauriView/releases/latest";

pub fn env_updater_pubkey() -> Option<&'static str> {
    option_env!("TAURIVIEW_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub fn has_configured_pubkey(app: &tauri::AppHandle) -> bool {
    if env_updater_pubkey().is_some() {
        return true;
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
}

pub fn configure(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    let mut updater = tauri_plugin_updater::Builder::new();
    if let Some(key) = env_updater_pubkey() {
        updater = updater.pubkey(key);
    }
    builder
        .plugin(tauri_plugin_process::init())
        .plugin(updater.build())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Option<String>,
}

impl SemVer {
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let stripped = trimmed
            .strip_prefix('v')
            .or_else(|| trimmed.strip_prefix('V'))
            .unwrap_or(trimmed);
        let without_build = stripped.split('+').next().unwrap_or(stripped);
        let (core, pre) = match without_build.split_once('-') {
            Some((c, p)) if !p.trim().is_empty() => (c, Some(p.trim().to_string())),
            Some((c, _)) => (c, None),
            None => (without_build, None),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse::<u64>().ok()?;
        let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
        let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
        if parts.next().is_some() {
            return None;
        }
        Some(Self {
            major,
            minor,
            patch,
            prerelease: pre,
        })
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (&self.prerelease, &other.prerelease) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => compare_prerelease(a, b),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn compare_prerelease(a: &str, b: &str) -> Ordering {
    let mut ia = a.split('.');
    let mut ib = b.split('.');
    loop {
        match (ia.next(), ib.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(sa), Some(sb)) => {
                let ord = match (sa.parse::<u64>(), sb.parse::<u64>()) {
                    (Ok(na), Ok(nb)) => na.cmp(&nb),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => sa.cmp(sb),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

pub fn is_remote_newer(current: &str, remote: &str) -> bool {
    match (SemVer::parse(current), SemVer::parse(remote)) {
        (Some(cur), Some(rem)) => rem > cur,
        _ => false,
    }
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct GithubReleasePayload {
    tag_name: String,
    published_at: Option<String>,
    body: Option<String>,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubReleaseCheckResult {
    pub status: String,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub published_at: Option<String>,
    pub notes: Option<String>,
    pub release_url: Option<String>,
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub etag: Option<String>,
}

fn select_platform_asset<'a>(
    assets: &'a [GithubAsset],
    asset_platform: &str,
) -> Option<&'a GithubAsset> {
    let lower_assets: Vec<(&GithubAsset, String)> = assets
        .iter()
        .map(|a| (a, a.name.to_ascii_lowercase()))
        .collect();

    if asset_platform.starts_with("macos") {
        let wants_arm = asset_platform.contains("arm64");
        if let Some((a, _)) = lower_assets.iter().find(|(_, n)| {
            n.ends_with(".dmg")
                && if wants_arm {
                    n.contains("aarch64") || n.contains("arm64")
                } else {
                    n.contains("x64") || n.contains("x86_64")
                }
        }) {
            return Some(*a);
        }
        if let Some((a, _)) = lower_assets.iter().find(|(_, n)| n.ends_with(".dmg")) {
            return Some(*a);
        }
    } else if asset_platform.starts_with("windows") {
        if let Some((a, _)) = lower_assets
            .iter()
            .find(|(_, n)| n.ends_with("-setup.exe") || (n.ends_with(".exe") && !n.contains(".sig")))
        {
            return Some(*a);
        }
    }
    None
}

fn sanitize_github_url(url: &str) -> Option<String> {
    validate_about_url(url).ok().map(|u| u.to_string())
}

#[tauri::command]
pub async fn check_github_release(
    app: tauri::AppHandle,
    state: tauri::State<'_, SystemBridgeState>,
    etag: Option<String>,
) -> Result<GithubReleaseCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let rt = state.0.runtime_info();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("初始化网络客户端失败：{e}"))?;

    let mut req = client
        .get(GITHUB_LATEST_RELEASE_API)
        .header("User-Agent", format!("TauriView/{current_version}"))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28");

    if let Some(tag) = etag.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("If-None-Match", tag);
    }

    let resp = req
        .send()
        .await
        .map_err(|_| "无法连接到 GitHub 更新服务器，请检查网络连接后重试。".to_string())?;

    let next_etag = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let status = resp.status();
    if status == reqwest::StatusCode::NOT_MODIFIED {
        return Ok(GithubReleaseCheckResult {
            status: "not_modified".to_string(),
            current_version,
            latest_version: None,
            published_at: None,
            notes: None,
            release_url: None,
            download_url: None,
            asset_name: None,
            asset_size: None,
            etag: next_etag.or(etag),
        });
    }

    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(GithubReleaseCheckResult {
            status: "no_releases".to_string(),
            current_version,
            latest_version: None,
            published_at: None,
            notes: None,
            release_url: Some(format!("{GITHUB_REPO_URL}/releases")),
            download_url: None,
            asset_name: None,
            asset_size: None,
            etag: next_etag,
        });
    }

    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        return Err(
            "GitHub API 请求达到频率限制，请稍后重试，或直接前往 Releases 页面手动查看。"
                .to_string(),
        );
    }

    if !status.is_success() {
        return Err(format!(
            "检查更新失败（GitHub 返回状态码 {}），请稍后重试。",
            status.as_u16()
        ));
    }

    let payload: GithubReleasePayload = resp
        .json()
        .await
        .map_err(|_| "解析 GitHub Release 数据失败，请前往 Releases 页面查看。".to_string())?;

    if payload.draft || payload.prerelease {
        return Ok(GithubReleaseCheckResult {
            status: "up_to_date".to_string(),
            current_version,
            latest_version: None,
            published_at: None,
            notes: None,
            release_url: Some(format!("{GITHUB_REPO_URL}/releases")),
            download_url: None,
            asset_name: None,
            asset_size: None,
            etag: next_etag,
        });
    }

    let remote_ver = payload
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();

    if !is_remote_newer(&current_version, &remote_ver) {
        return Ok(GithubReleaseCheckResult {
            status: "up_to_date".to_string(),
            current_version,
            latest_version: Some(remote_ver),
            published_at: payload.published_at,
            notes: None,
            release_url: sanitize_github_url(&payload.html_url)
                .or_else(|| Some(format!("{GITHUB_REPO_URL}/releases"))),
            download_url: None,
            asset_name: None,
            asset_size: None,
            etag: next_etag,
        });
    }

    let safe_release_url = sanitize_github_url(&payload.html_url)
        .unwrap_or_else(|| format!("{GITHUB_REPO_URL}/releases"));
    let matched = select_platform_asset(&payload.assets, &rt.asset_platform);
    let safe_download_url = matched
        .and_then(|a| sanitize_github_url(&a.browser_download_url))
        .unwrap_or_else(|| safe_release_url.clone());

    Ok(GithubReleaseCheckResult {
        status: "available".to_string(),
        current_version,
        latest_version: Some(remote_ver),
        published_at: payload.published_at,
        notes: payload.body,
        release_url: Some(safe_release_url),
        download_url: Some(safe_download_url),
        asset_name: matched.map(|a| a.name.clone()),
        asset_size: matched.and_then(|a| a.size),
        etag: next_etag,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_prereleases() {
        assert!(is_remote_newer("0.1.0", "0.2.0"));
        assert!(is_remote_newer("0.1.0", "v0.1.1"));
        assert!(is_remote_newer("0.1.9", "0.1.10"));
        assert!(is_remote_newer("0.2.0-beta.1", "0.2.0"));
        assert!(is_remote_newer("0.2.0-beta.2", "0.2.0-beta.10"));
        assert!(!is_remote_newer("0.2.0", "0.2.0"));
        assert!(!is_remote_newer("0.2.0", "0.1.9"));
        assert!(!is_remote_newer("0.2.0", "0.2.0-rc.1"));
        assert!(!is_remote_newer("0.1.0", "invalid"));
    }

    #[test]
    fn platform_asset_selection_prefers_matching_installer() {
        let assets = vec![
            GithubAsset {
                name: "TauriView_0.2.0_aarch64.dmg".into(),
                browser_download_url:
                    "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_aarch64.dmg"
                        .into(),
                size: Some(24_000_000),
            },
            GithubAsset {
                name: "TauriView_0.2.0_x64-setup.exe".into(),
                browser_download_url:
                    "https://github.com/phoenine/TauriView/releases/download/v0.2.0/TauriView_0.2.0_x64-setup.exe"
                        .into(),
                size: Some(26_000_000),
            },
        ];
        assert_eq!(
            select_platform_asset(&assets, "macos-arm64").map(|a| a.name.as_str()),
            Some("TauriView_0.2.0_aarch64.dmg")
        );
        assert_eq!(
            select_platform_asset(&assets, "windows-x64").map(|a| a.name.as_str()),
            Some("TauriView_0.2.0_x64-setup.exe")
        );
    }
}
