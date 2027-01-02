//! Google OAuth 2.0 (RFC 8252 Installed App: Loopback + PKCE S256) with single-flight refresh.
//! Tokens never leave Rust memory / OS SecretStore and are never written to logs.

use crate::shared::drive_sync::bridge::{PlatformDriveBridge, SecretStore};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex};
use url::Url;

fn encode_form_pairs(pairs: &[(&str, &str)]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        ser.append_pair(k, v);
    }
    ser.finish()
}

pub const GOOGLE_DRIVE_FILE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
pub const DEFAULT_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const DEFAULT_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
pub const DEFAULT_REVOKE_ENDPOINT: &str = "https://oauth2.googleapis.com/revoke";
pub const DEFAULT_DRIVE_API_BASE: &str = "https://www.googleapis.com";
const ACTIVE_ACCOUNT_POINTER_KEY: &str = "active_account";
const TOKEN_REFRESH_LEAD_SECS: u64 = 300;

#[derive(Debug, Clone)]
pub struct OAuthEndpoints {
    pub auth_url: String,
    pub token_url: String,
    pub revoke_url: String,
    pub drive_api_base: String,
}

impl Default for OAuthEndpoints {
    fn default() -> Self {
        Self {
            auth_url: DEFAULT_AUTH_ENDPOINT.to_string(),
            token_url: DEFAULT_TOKEN_ENDPOINT.to_string(),
            revoke_url: DEFAULT_REVOKE_ENDPOINT.to_string(),
            drive_api_base: DEFAULT_DRIVE_API_BASE.to_string(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CustomOAuthClient {
    pub client_id: String,
    #[serde(default)]
    pub client_secret: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ResolvedOAuthClient {
    pub client_id: String,
    pub client_secret: Option<String>,
}

/// Compile-time built-in OAuth Client (injected via CI env vars; empty in source repo).
fn parse_builtin_oauth_client(
    client_id: Option<&str>,
    client_secret: Option<&str>,
) -> Option<ResolvedOAuthClient> {
    let id = client_id
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let secret = client_secret
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(ResolvedOAuthClient {
        client_id: id.to_string(),
        client_secret: secret,
    })
}

pub fn builtin_oauth_client() -> Option<ResolvedOAuthClient> {
    parse_builtin_oauth_client(
        option_env!("TAURIVIEW_GDRIVE_CLIENT_ID"),
        option_env!("TAURIVIEW_GDRIVE_CLIENT_SECRET"),
    )
}

pub fn resolve_oauth_client(
    custom: Option<&CustomOAuthClient>,
) -> Result<ResolvedOAuthClient, String> {
    if let Some(c) = custom {
        let id = c.client_id.trim();
        if !id.is_empty() {
            let secret = c
                .client_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            return Ok(ResolvedOAuthClient {
                client_id: id.to_string(),
                client_secret: secret,
            });
        }
    }
    builtin_oauth_client().ok_or_else(|| {
        "尚未配置官方 Google OAuth Client ID：请在「设置 → 云同步 → 高级选项」中填入自定义 Desktop OAuth Client ID，或使用注入官方凭据的发布构建。".to_string()
    })
}

/// Compact JSON stored inside OS Keychain / Windows Credential Manager (well under 2560 bytes).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSecretPayload {
    pub refresh_token: String,
    pub client_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatusDto {
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_usage_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_limit_bytes: Option<u64>,
}

impl AuthStatusDto {
    pub fn disconnected() -> Self {
        Self {
            connected: false,
            account_id: None,
            email: None,
            display_name: None,
            quota_usage_bytes: None,
            quota_limit_bytes: None,
        }
    }
}

#[derive(Debug, Clone)]
pub enum OAuthError {
    Expired(String),
    Cancelled(String),
    Network(String),
    Other(String),
}

impl OAuthError {
    pub fn code(&self) -> &'static str {
        match self {
            OAuthError::Expired(_) => "auth_expired",
            OAuthError::Cancelled(_) => "auth_cancelled",
            OAuthError::Network(_) => "network_error",
            OAuthError::Other(_) => "auth_error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            OAuthError::Expired(m)
            | OAuthError::Cancelled(m)
            | OAuthError::Network(m)
            | OAuthError::Other(m) => m,
        }
    }
}

impl std::fmt::Display for OAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code(), self.message())
    }
}

/// 32 cryptographically random bytes -> 43-char Base64URL without padding (RFC 7636 compliant).
pub fn generate_pkce_verifier() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn pkce_challenge_s256(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

pub fn generate_state_token() -> String {
    let mut bytes = [0u8; 24];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn account_secret_key(account_id: &str) -> String {
    format!("account:{account_id}")
}

pub fn build_auth_url(
    endpoints: &OAuthEndpoints,
    client_id: &str,
    redirect_uri: &str,
    code_challenge: &str,
    state: &str,
) -> Result<Url, String> {
    let mut url = Url::parse(&endpoints.auth_url).map_err(|_| "无效的授权端点地址".to_string())?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", GOOGLE_DRIVE_FILE_SCOPE)
        .append_pair("code_challenge", code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent select_account");
    Ok(url)
}

#[derive(Debug, Deserialize)]
struct TokenEndpointResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct TokenErrorBody {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AboutResponse {
    #[serde(default)]
    user: Option<AboutUser>,
    #[serde(default, rename = "storageQuota")]
    storage_quota: Option<AboutStorageQuota>,
}

#[derive(Debug, Deserialize)]
struct AboutUser {
    #[serde(default, rename = "permissionId")]
    permission_id: Option<String>,
    #[serde(default, rename = "emailAddress")]
    email_address: Option<String>,
    #[serde(default, rename = "displayName")]
    display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AboutStorageQuota {
    #[serde(default)]
    usage: Option<String>,
    #[serde(default)]
    limit: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedAccessToken {
    access_token: String,
    expires_at: Instant,
}

pub struct OAuthManager {
    http: reqwest::Client,
    bridge: Arc<dyn PlatformDriveBridge>,
    endpoints: OAuthEndpoints,
    /// Single-flight guard for access token reads & refreshes.
    token_gate: Mutex<Option<CachedAccessToken>>,
    /// Cancel sender for an active loopback listener.
    active_auth_cancel: Mutex<Option<oneshot::Sender<()>>>,
}

impl OAuthManager {
    pub fn new(
        http: reqwest::Client,
        bridge: Arc<dyn PlatformDriveBridge>,
        endpoints: OAuthEndpoints,
    ) -> Self {
        Self {
            http,
            bridge,
            endpoints,
            token_gate: Mutex::new(None),
            active_auth_cancel: Mutex::new(None),
        }
    }

    pub fn endpoints(&self) -> &OAuthEndpoints {
        &self.endpoints
    }

    pub fn secrets(&self) -> &dyn SecretStore {
        self.bridge.secret_store()
    }

    pub async fn cancel_pending_auth(&self) {
        if let Some(tx) = self.active_auth_cancel.lock().await.take() {
            let _ = tx.send(());
        }
    }

    /// Bind 127.0.0.1:0, launch system browser (via bridge), receive code & exchange for tokens.
    pub async fn start_interactive_auth(
        &self,
        custom_client: Option<&CustomOAuthClient>,
        timeout: Duration,
    ) -> Result<AuthStatusDto, OAuthError> {
        let client = resolve_oauth_client(custom_client).map_err(OAuthError::Other)?;
        let verifier = generate_pkce_verifier();
        let challenge = pkce_challenge_s256(&verifier);
        let state = generate_state_token();

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| OAuthError::Other(format!("无法启动本地授权监听端口：{e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| OAuthError::Other(format!("读取本地授权端口失败：{e}")))?
            .port();
        // Root path loopback URI matches Google's Desktop App OAuth examples.
        let redirect_uri = format!("http://127.0.0.1:{port}");
        let auth_url = build_auth_url(
            &self.endpoints,
            &client.client_id,
            &redirect_uri,
            &challenge,
            &state,
        )
        .map_err(OAuthError::Other)?;

        let (cancel_tx, cancel_rx) = oneshot::channel();
        {
            let mut slot = self.active_auth_cancel.lock().await;
            if let Some(prev) = slot.replace(cancel_tx) {
                let _ = prev.send(());
            }
        }

        if let Err(err) = self.bridge.open_auth_url(&auth_url) {
            self.active_auth_cancel.lock().await.take();
            return Err(OAuthError::Other(err));
        }

        let code = wait_for_loopback_code(listener, &state, cancel_rx, timeout).await;
        self.active_auth_cancel.lock().await.take();
        let code = code?;

        self.exchange_and_store_tokens(&client, &code, &verifier, &redirect_uri)
            .await
    }

    pub async fn exchange_and_store_tokens(
        &self,
        client: &ResolvedOAuthClient,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<AuthStatusDto, OAuthError> {
        let mut form: Vec<(&str, &str)> = vec![
            ("code", code),
            ("client_id", &client.client_id),
            ("code_verifier", code_verifier),
            ("redirect_uri", redirect_uri),
            ("grant_type", "authorization_code"),
        ];
        if let Some(secret) = client.client_secret.as_deref() {
            if !secret.is_empty() {
                form.push(("client_secret", secret));
            }
        }

        let resp = self
            .http
            .post(&self.endpoints.token_url)
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(encode_form_pairs(&form))
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| OAuthError::Network(format!("连接 Google 授权令牌接口失败：{e}")))?;

        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(classify_token_error(status.as_u16(), &body_text));
        }

        let parsed: TokenEndpointResponse = serde_json::from_str(&body_text)
            .map_err(|_| OAuthError::Other("Google 授权令牌响应格式错误".into()))?;
        let refresh_token = parsed.refresh_token.filter(|s| !s.is_empty()).ok_or_else(|| {
            OAuthError::Other("Google 未返回 refresh_token，请重试授权并同意离线访问".into())
        })?;
        let expires_in = parsed.expires_in.unwrap_or(3600);

        let about = self.fetch_about(&parsed.access_token).await?;
        let account_id = about
            .account_id
            .clone()
            .ok_or_else(|| OAuthError::Other("无法从 Google Drive 获取账号标识 permissionId".into()))?;

        let payload = StoredSecretPayload {
            refresh_token,
            client_id: client.client_id.clone(),
            client_secret: client.client_secret.clone(),
        };
        let encoded = serde_json::to_string(&payload)
            .map_err(|_| OAuthError::Other("序列化同步凭据失败".into()))?;
        self.secrets()
            .set(&account_secret_key(&account_id), &encoded)
            .map_err(OAuthError::Other)?;
        self.secrets()
            .set(ACTIVE_ACCOUNT_POINTER_KEY, &account_id)
            .map_err(OAuthError::Other)?;

        let mut gate = self.token_gate.lock().await;
        *gate = Some(CachedAccessToken {
            access_token: parsed.access_token,
            expires_at: Instant::now() + Duration::from_secs(expires_in),
        });
        Ok(about)
    }

    /// Single-flight access token retrieval; refreshes if within lead window or force_refresh=true.
    pub async fn get_access_token(&self, force_refresh: bool) -> Result<String, OAuthError> {
        let mut gate = self.token_gate.lock().await;
        let now = Instant::now();
        if !force_refresh {
            if let Some(cached) = gate.as_ref() {
                if cached.expires_at > now + Duration::from_secs(TOKEN_REFRESH_LEAD_SECS) {
                    return Ok(cached.access_token.clone());
                }
            }
        }

        let account_id = self
            .secrets()
            .get(ACTIVE_ACCOUNT_POINTER_KEY)
            .map_err(OAuthError::Other)?
            .ok_or_else(|| OAuthError::Expired("尚未连接 Google Drive 账号".into()))?;
        let key = account_secret_key(&account_id);
        let raw = self
            .secrets()
            .get(&key)
            .map_err(OAuthError::Other)?
            .ok_or_else(|| OAuthError::Expired("本地同步凭据已丢失，请重新登录 Google 账号".into()))?;
        let mut payload: StoredSecretPayload = serde_json::from_str(&raw)
            .map_err(|_| OAuthError::Expired("本地同步凭据损坏，请重新登录 Google 账号".into()))?;

        let mut form: Vec<(&str, &str)> = vec![
            ("refresh_token", &payload.refresh_token),
            ("client_id", &payload.client_id),
            ("grant_type", "refresh_token"),
        ];
        if let Some(secret) = payload.client_secret.as_deref() {
            if !secret.is_empty() {
                form.push(("client_secret", secret));
            }
        }

        let resp = self
            .http
            .post(&self.endpoints.token_url)
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(encode_form_pairs(&form))
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| OAuthError::Network(format!("刷新 Google 令牌失败：{e}")))?;

        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let err = classify_token_error(status.as_u16(), &body_text);
            if matches!(err, OAuthError::Expired(_)) {
                // Clear invalid credentials while keeping all local books/shards/outbox intact.
                let _ = self.secrets().delete(&key);
                let _ = self.secrets().delete(ACTIVE_ACCOUNT_POINTER_KEY);
                *gate = None;
            }
            return Err(err);
        }

        let parsed: TokenEndpointResponse = serde_json::from_str(&body_text)
            .map_err(|_| OAuthError::Other("Google 刷新响应格式错误".into()))?;
        if let Some(new_refresh) = parsed.refresh_token.filter(|s| !s.is_empty()) {
            payload.refresh_token = new_refresh;
            if let Ok(encoded) = serde_json::to_string(&payload) {
                let _ = self.secrets().set(&key, &encoded);
            }
        }
        let expires_in = parsed.expires_in.unwrap_or(3600);
        *gate = Some(CachedAccessToken {
            access_token: parsed.access_token.clone(),
            expires_at: Instant::now() + Duration::from_secs(expires_in),
        });
        Ok(parsed.access_token)
    }

    pub async fn auth_status(&self) -> Result<AuthStatusDto, OAuthError> {
        let Some(_) = self
            .secrets()
            .get(ACTIVE_ACCOUNT_POINTER_KEY)
            .map_err(OAuthError::Other)?
        else {
            return Ok(AuthStatusDto::disconnected());
        };
        let token = self.get_access_token(false).await?;
        match self.fetch_about(&token).await {
            Ok(info) => Ok(info),
            Err(OAuthError::Expired(_)) => {
                let refreshed = self.get_access_token(true).await?;
                self.fetch_about(&refreshed).await
            }
            Err(err) => Err(err),
        }
    }

    pub async fn sign_out(&self) -> Result<(), String> {
        let mut gate = self.token_gate.lock().await;
        *gate = None;
        if let Some(account_id) = self.secrets().get(ACTIVE_ACCOUNT_POINTER_KEY)? {
            let key = account_secret_key(&account_id);
            if let Ok(Some(raw)) = self.secrets().get(&key) {
                if let Ok(payload) = serde_json::from_str::<StoredSecretPayload>(&raw) {
                    // Best-effort revoke; failure does not block local sign-out.
                    let _ = self
                        .http
                        .post(&self.endpoints.revoke_url)
                        .header(
                            reqwest::header::CONTENT_TYPE,
                            "application/x-www-form-urlencoded",
                        )
                        .body(encode_form_pairs(&[("token", payload.refresh_token.as_str())]))
                        .timeout(Duration::from_secs(10))
                        .send()
                        .await;
                }
            }
            let _ = self.secrets().delete(&key);
            let _ = self.secrets().delete(ACTIVE_ACCOUNT_POINTER_KEY);
        }
        Ok(())
    }

    pub async fn fetch_about(&self, access_token: &str) -> Result<AuthStatusDto, OAuthError> {
        let url = format!(
            "{}/drive/v3/about?fields=user(displayName,emailAddress,permissionId),storageQuota",
            self.endpoints.drive_api_base.trim_end_matches('/')
        );
        let resp = self
            .http
            .get(url)
            .bearer_auth(access_token)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| OAuthError::Network(format!("获取 Google Drive 账号信息失败：{e}")))?;

        let status = resp.status();
        if status.as_u16() == 401 {
            return Err(OAuthError::Expired("Google 访问令牌已过期".into()));
        }
        if !status.is_success() {
            return Err(OAuthError::Other(format!(
                "获取 Google Drive 账号信息失败（HTTP {}）",
                status.as_u16()
            )));
        }
        let about: AboutResponse = resp
            .json()
            .await
            .map_err(|_| OAuthError::Other("Google Drive 账号信息响应格式错误".into()))?;
        let user = about.user;
        let quota = about.storage_quota;
        Ok(AuthStatusDto {
            connected: true,
            account_id: user.as_ref().and_then(|u| u.permission_id.clone()),
            email: user
                .as_ref()
                .and_then(|u| u.email_address.clone())
                .filter(|s| !s.trim().is_empty()),
            display_name: user
                .as_ref()
                .and_then(|u| u.display_name.clone())
                .filter(|s| !s.trim().is_empty()),
            quota_usage_bytes: quota
                .as_ref()
                .and_then(|q| q.usage.as_deref())
                .and_then(|s| s.parse::<u64>().ok()),
            quota_limit_bytes: quota
                .as_ref()
                .and_then(|q| q.limit.as_deref())
                .and_then(|s| s.parse::<u64>().ok()),
        })
    }
}

fn classify_token_error(status: u16, body: &str) -> OAuthError {
    if let Ok(parsed) = serde_json::from_str::<TokenErrorBody>(body) {
        if parsed.error.as_deref() == Some("invalid_grant") {
            return OAuthError::Expired(
                "Google 同步授权已过期或被撤销，请重新登录（本地书籍与笔记不受影响）".into(),
            );
        }
        if let Some(err) = parsed.error {
            let desc = parsed
                .error_description
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_default();
            return OAuthError::Other(if desc.is_empty() {
                format!("Google OAuth 错误（{err}，HTTP {status}）")
            } else {
                format!("Google OAuth 错误（{err}：{desc}）")
            });
        }
    }
    if status == 401 {
        return OAuthError::Expired("Google 授权无效，请重新登录".into());
    }
    OAuthError::Other(format!("Google OAuth 请求失败（HTTP {status}）"))
}

async fn wait_for_loopback_code(
    listener: TcpListener,
    expected_state: &str,
    mut cancel_rx: oneshot::Receiver<()>,
    timeout: Duration,
) -> Result<String, OAuthError> {
    let deadline = Instant::now() + timeout;

    loop {
        match cancel_rx.try_recv() {
            Ok(()) | Err(oneshot::error::TryRecvError::Closed) => {
                return Err(OAuthError::Cancelled("已取消 Google 授权".into()));
            }
            Err(oneshot::error::TryRecvError::Empty) => {}
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(OAuthError::Cancelled("等待 Google 授权超时，请重试".into()));
        }
        let slice = (deadline - now).min(Duration::from_millis(150));
        let accepted = match tokio::time::timeout(slice, listener.accept()).await {
            Ok(res) => res,
            Err(_) => continue,
        };
        let (mut stream, _) = accepted
            .map_err(|e| OAuthError::Other(format!("接收授权回调连接失败：{e}")))?;
        let mut buf = vec![0u8; 8192];
        let n = stream
            .read(&mut buf)
            .await
            .map_err(|e| OAuthError::Other(format!("读取授权回调请求失败：{e}")))?;
        if n == 0 {
            continue;
        }
        let req = String::from_utf8_lossy(&buf[..n]);
        let first_line = req.lines().next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");

        // Ignore favicon probes gracefully.
        if target.starts_with("/favicon.ico") {
            let _ = send_http_response(&mut stream, 404, "Not Found", "Not Found").await;
            continue;
        }
        if method != "GET" {
            let _ = send_http_response(&mut stream, 405, "Method Not Allowed", "Method Not Allowed").await;
            continue;
        }

        let parsed = Url::parse(&format!("http://127.0.0.1{target}"))
            .map_err(|_| OAuthError::Other("授权回调请求路径无效".into()))?;
        if !matches!(parsed.path(), "/" | "/oauth/callback") {
            let _ = send_http_response(&mut stream, 404, "Not Found", "Not Found").await;
            continue;
        }

        let params: std::collections::HashMap<String, String> =
            parsed.query_pairs().into_owned().collect();
        let state_ok = params.get("state").map(String::as_str) == Some(expected_state);
        if let Some(error) = params.get("error") {
            if !state_ok {
                // Ignore spoofed error probes from unrelated local processes.
                let _ = send_http_response(&mut stream, 400, "Bad Request", "Invalid state").await;
                continue;
            }
            let html = "<!doctype html><html><meta charset=utf-8><body style='font-family:system-ui;padding:40px;text-align:center'><h2>授权未完成</h2><p>可以关闭此标签页并返回 TauriView。</p></body></html>";
            let _ = send_http_response(&mut stream, 200, "OK", html).await;
            return Err(OAuthError::Cancelled(format!(
                "Google 授权被拒绝或取消（{error}）"
            )));
        }

        let code = params.get("code").cloned().filter(|s| !s.is_empty());
        if !state_ok || code.is_none() {
            // Reject invalid probe and keep listening until legitimate browser callback or timeout/cancel.
            let html = "<!doctype html><html><meta charset=utf-8><body style='font-family:system-ui;padding:40px;text-align:center'><h2>授权校验失败</h2><p>回调参数无效或状态不匹配。</p></body></html>";
            let _ = send_http_response(&mut stream, 400, "Bad Request", html).await;
            continue;
        }

        let html = "<!doctype html><html><meta charset=utf-8><body style='font-family:system-ui;padding:40px;text-align:center'><h2>Google 授权完成</h2><p>您可以关闭此标签页并返回 TauriView。</p></body></html>";
        let _ = send_http_response(&mut stream, 200, "OK", html).await;
        return Ok(code.unwrap());
    }
}

async fn send_http_response(
    stream: &mut tokio::net::TcpStream,
    status: u16,
    reason: &str,
    body: &str,
) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_client_treats_empty_or_whitespace_env_as_unconfigured() {
        assert!(parse_builtin_oauth_client(None, None).is_none());
        assert!(parse_builtin_oauth_client(Some(""), Some("")).is_none());
        assert!(parse_builtin_oauth_client(Some(" \t\n"), Some("secret")).is_none());

        let id_only = parse_builtin_oauth_client(Some(" client-id "), Some("   "))
            .expect("non-empty client id should configure the builtin client");
        assert_eq!(id_only.client_id, "client-id");
        assert_eq!(id_only.client_secret, None);

        let full = parse_builtin_oauth_client(Some(" client-id "), Some(" secret "))
            .expect("non-empty client id should configure the builtin client");
        assert_eq!(full.client_id, "client-id");
        assert_eq!(full.client_secret.as_deref(), Some("secret"));
    }
}
