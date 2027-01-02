//! Platform abstraction boundary for About page & Updater capabilities.
//! Shared code only calls this trait; OS implementations live in macos/ and windows/.

use serde::Serialize;
use url::Url;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePlatformInfo {
    pub os: String,
    pub os_version: String,
    pub arch: String,
    pub os_label: String,
    pub engine: String,
    pub asset_platform: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InPlaceUpdateCheck {
    pub supported: bool,
    pub reason: Option<String>,
    pub message: Option<String>,
}

pub trait PlatformSystemBridge: Send + Sync {
    fn open_external_url(&self, url: &Url) -> Result<(), String>;
    fn runtime_info(&self) -> RuntimePlatformInfo;
    fn check_in_place_update(&self) -> InPlaceUpdateCheck;
}
