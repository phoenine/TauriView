//! Google Drive EPUB sync Rust shared layer.
//! Pure shared code: zero OS-conditional compilation or platform imports; OS specifics injected via PlatformDriveBridge.

pub mod bridge;
pub mod drive;
pub mod oauth;
pub mod transfer;

use bridge::PlatformDriveBridge;
use drive::{DriveChangesResponseDto, DriveClient, DriveFileDto, DriveLayoutDto};
use oauth::{builtin_oauth_client, AuthStatusDto, CustomOAuthClient, OAuthEndpoints, OAuthManager};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Manager;
use transfer::{
    resumable_download_epub, resumable_upload_epub, EpubDownloadResultDto, EpubUploadResultDto,
    TransferProgressEvent, UploadRequest, DEFAULT_UPLOAD_CHUNK_SIZE,
};

pub struct DriveSyncRuntime {
    bridge: Arc<dyn PlatformDriveBridge>,
    oauth: Arc<OAuthManager>,
    drive: DriveClient,
    active_cancels: Mutex<Vec<Arc<AtomicBool>>>,
}

impl DriveSyncRuntime {
    pub fn new(bridge: Arc<dyn PlatformDriveBridge>) -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(20))
            .build()
            .expect("无法初始化 Drive HTTP 客户端");
        let oauth = Arc::new(OAuthManager::new(
            http.clone(),
            bridge.clone(),
            OAuthEndpoints::default(),
        ));
        let drive = DriveClient::new(http, oauth.clone());
        Self {
            bridge,
            oauth,
            drive,
            active_cancels: Mutex::new(Vec::new()),
        }
    }

    fn register_cancel(&self) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut list) = self.active_cancels.lock() {
            list.retain(|f| !f.load(Ordering::Relaxed));
            list.push(flag.clone());
        }
        flag
    }

    fn cancel_all(&self) {
        if let Ok(mut list) = self.active_cancels.lock() {
            for flag in list.drain(..) {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }
}

pub fn configure(
    builder: tauri::Builder<tauri::Wry>,
    bridge: Arc<dyn PlatformDriveBridge>,
) -> tauri::Builder<tauri::Wry> {
    builder.manage(DriveSyncRuntime::new(bridge))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinClientInfoDto {
    pub configured: bool,
    pub default_device_name: String,
}

fn ensure_inside_app_data(app: &tauri::AppHandle, input: &str) -> Result<PathBuf, String> {
    if input.contains("..") {
        return Err("路径不得包含 ..".into());
    }
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    let target = PathBuf::from(input);
    let resolved = if target.is_absolute() {
        target
    } else {
        root.join(target)
    };
    let norm_root = root.canonicalize().unwrap_or(root);
    let probe = resolved
        .canonicalize()
        .or_else(|_| {
            resolved
                .parent()
                .and_then(|p| p.canonicalize().ok())
                .and_then(|p| resolved.file_name().map(|n| p.join(n)))
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no parent"))
        })
        .unwrap_or_else(|_| resolved.clone());
    if !probe.starts_with(&norm_root) {
        return Err("目标路径必须位于应用数据目录内".into());
    }
    Ok(resolved)
}

#[tauri::command]
pub(crate) fn drive_builtin_client_info(
    rt: tauri::State<'_, DriveSyncRuntime>,
) -> BuiltinClientInfoDto {
    BuiltinClientInfoDto {
        configured: builtin_oauth_client().is_some(),
        default_device_name: rt.bridge.default_device_name(),
    }
}

#[tauri::command]
pub(crate) async fn drive_auth_start(
    rt: tauri::State<'_, DriveSyncRuntime>,
    custom_client: Option<CustomOAuthClient>,
) -> Result<AuthStatusDto, String> {
    rt.oauth
        .start_interactive_auth(custom_client.as_ref(), Duration::from_secs(180))
        .await
        .map_err(|e| serde_json::json!({ "code": e.code(), "message": e.message() }).to_string())
}

#[tauri::command]
pub(crate) async fn drive_auth_cancel(
    rt: tauri::State<'_, DriveSyncRuntime>,
) -> Result<(), String> {
    rt.oauth.cancel_pending_auth().await;
    Ok(())
}

#[tauri::command]
pub(crate) async fn drive_auth_status(
    rt: tauri::State<'_, DriveSyncRuntime>,
) -> Result<AuthStatusDto, String> {
    rt.oauth
        .auth_status()
        .await
        .map_err(|e| serde_json::json!({ "code": e.code(), "message": e.message() }).to_string())
}

#[tauri::command]
pub(crate) async fn drive_auth_sign_out(
    rt: tauri::State<'_, DriveSyncRuntime>,
) -> Result<(), String> {
    rt.cancel_all();
    rt.oauth.sign_out().await
}

#[tauri::command]
pub(crate) async fn drive_ensure_layout(
    rt: tauri::State<'_, DriveSyncRuntime>,
) -> Result<DriveLayoutDto, String> {
    rt.drive
        .ensure_layout()
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_get_start_token(
    rt: tauri::State<'_, DriveSyncRuntime>,
) -> Result<String, String> {
    rt.drive
        .get_start_page_token()
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_list_changes(
    rt: tauri::State<'_, DriveSyncRuntime>,
    page_token: String,
) -> Result<DriveChangesResponseDto, String> {
    rt.drive
        .list_changes(&page_token)
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_list_files(
    rt: tauri::State<'_, DriveSyncRuntime>,
    query: String,
) -> Result<Vec<DriveFileDto>, String> {
    rt.drive
        .list_files(&query)
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_read_json(
    rt: tauri::State<'_, DriveSyncRuntime>,
    file_id: String,
) -> Result<String, String> {
    rt.drive
        .read_json(&file_id)
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_upsert_json(
    rt: tauri::State<'_, DriveSyncRuntime>,
    file_id: Option<String>,
    name: String,
    parent_id: String,
    app_properties: HashMap<String, String>,
    json_text: String,
) -> Result<DriveFileDto, String> {
    rt.drive
        .upsert_json(file_id.as_deref(), &name, &parent_id, app_properties, &json_text)
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_trash_file(
    rt: tauri::State<'_, DriveSyncRuntime>,
    file_id: String,
) -> Result<DriveFileDto, String> {
    rt.drive
        .set_trashed(&file_id, true)
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_untrash_file(
    rt: tauri::State<'_, DriveSyncRuntime>,
    file_id: String,
) -> Result<DriveFileDto, String> {
    rt.drive
        .set_trashed(&file_id, false)
        .await
        .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_epub_upload(
    app: tauri::AppHandle,
    rt: tauri::State<'_, DriveSyncRuntime>,
    file_hash: String,
    local_path: String,
    file_name: String,
    books_folder_id: String,
    resume_session_uri: Option<String>,
    progress: tauri::ipc::Channel<TransferProgressEvent>,
) -> Result<EpubUploadResultDto, String> {
    let safe_path = ensure_inside_app_data(&app, &local_path)?;
    let cancel = rt.register_cancel();
    let req = UploadRequest {
        file_hash,
        local_path: safe_path,
        file_name,
        books_folder_id,
        resume_session_uri,
        chunk_size: DEFAULT_UPLOAD_CHUNK_SIZE,
    };
    resumable_upload_epub(&rt.drive, req, cancel, |ev| {
        let _ = progress.send(ev);
    })
    .await
    .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) async fn drive_epub_download(
    app: tauri::AppHandle,
    rt: tauri::State<'_, DriveSyncRuntime>,
    file_hash: String,
    drive_file_id: String,
    temp_part_path: String,
    expected_size: u64,
    progress: tauri::ipc::Channel<TransferProgressEvent>,
) -> Result<EpubDownloadResultDto, String> {
    let safe_part = ensure_inside_app_data(&app, &temp_part_path)?;
    let cancel = rt.register_cancel();
    resumable_download_epub(
        &rt.drive,
        rt.bridge.as_ref(),
        &file_hash,
        &drive_file_id,
        &safe_part,
        expected_size,
        cancel,
        |ev| {
            let _ = progress.send(ev);
        },
    )
    .await
    .map_err(|e| e.to_ipc_string())
}

#[tauri::command]
pub(crate) fn drive_cancel_transfers(rt: tauri::State<'_, DriveSyncRuntime>) -> Result<(), String> {
    rt.cancel_all();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::bridge::{validate_google_auth_url, MemorySecretStore, PlatformDriveBridge, SecretStore};
    use super::drive::{DriveClient, DriveFileDto};
    use super::oauth::{
        generate_pkce_verifier, pkce_challenge_s256, CustomOAuthClient, OAuthEndpoints,
        OAuthManager,
    };
    use super::transfer::{resumable_download_epub, resumable_upload_epub, UploadRequest};
    use sha2::{Digest, Sha256};
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use url::Url;

    struct TestBridge {
        secrets: MemorySecretStore,
        opened_urls: Mutex<Vec<String>>,
        free_disk: Option<u64>,
        auto_callback: bool,
    }

    impl TestBridge {
        fn new(free_disk: Option<u64>, auto_callback: bool) -> Self {
            Self {
                secrets: MemorySecretStore::default(),
                opened_urls: Mutex::new(Vec::new()),
                free_disk,
                auto_callback,
            }
        }
    }

    impl PlatformDriveBridge for TestBridge {
        fn secret_store(&self) -> &dyn SecretStore {
            &self.secrets
        }

        fn open_auth_url(&self, url: &Url) -> Result<(), String> {
            self.opened_urls.lock().unwrap().push(url.to_string());
            if self.auto_callback {
                let params: HashMap<String, String> = url.query_pairs().into_owned().collect();
                let redirect_uri = params.get("redirect_uri").cloned().unwrap();
                let state = params.get("state").cloned().unwrap();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    let callback_url = format!("{redirect_uri}/?code=test-auth-code&state={state}");
                    let _ = reqwest::get(callback_url).await;
                });
            }
            Ok(())
        }

        fn available_disk_space(&self, _path: &Path) -> Result<Option<u64>, String> {
            Ok(self.free_disk)
        }

        fn default_device_name(&self) -> String {
            "TestDevice".to_string()
        }
    }

    struct MockHttpRequest {
        method: String,
        target: String,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    struct MockHttpResponse {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl MockHttpResponse {
        fn json(status: u16, val: serde_json::Value) -> Self {
            Self {
                status,
                headers: vec![("Content-Type".into(), "application/json".into())],
                body: serde_json::to_vec(&val).unwrap(),
            }
        }
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<MockHttpRequest> {
        let mut raw = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end;
        loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            raw.extend_from_slice(&tmp[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = pos;
                break;
            }
        }
        let head_str = String::from_utf8_lossy(&raw[..header_end]);
        let mut lines = head_str.lines();
        let first = lines.next()?;
        let mut parts = first.split_whitespace();
        let method = parts.next()?.to_string();
        let target = parts.next()?.to_string();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let content_len = headers
            .get("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = raw[(header_end + 4)..].to_vec();
        while body.len() < content_len {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(content_len);
        Some(MockHttpRequest {
            method,
            target,
            headers,
            body,
        })
    }

    async fn spawn_mock_server<F>(handler: F) -> String
    where
        F: Fn(MockHttpRequest) -> MockHttpResponse + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let h = handler.clone();
                tokio::spawn(async move {
                    if let Some(req) = read_http_request(&mut stream).await {
                        let resp = h(req);
                        let mut head = format!(
                            "HTTP/1.1 {} OK\r\nContent-Length: {}\r\nConnection: close\r\n",
                            resp.status,
                            resp.body.len()
                        );
                        for (k, v) in resp.headers {
                            head.push_str(&format!("{k}: {v}\r\n"));
                        }
                        head.push_str("\r\n");
                        let _ = stream.write_all(head.as_bytes()).await;
                        let _ = stream.write_all(&resp.body).await;
                        let _ = stream.flush().await;
                    }
                });
            }
        });
        format!("http://{addr}")
    }

    fn run_async<F: std::future::Future<Output = ()>>(fut: F) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(fut);
    }

    #[test]
    fn pkce_verifier_length_challenge_and_url_allowlist() {
        let v = generate_pkce_verifier();
        assert_eq!(v.len(), 43);
        let c = pkce_challenge_s256(&v);
        assert_eq!(c.len(), 43);
        assert!(validate_google_auth_url(
            &Url::parse("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc").unwrap()
        )
        .is_ok());
        assert!(validate_google_auth_url(
            &Url::parse("http://accounts.google.com/o/oauth2/v2/auth").unwrap()
        )
        .is_err());
        assert!(validate_google_auth_url(
            &Url::parse("https://evil.example/o/oauth2/v2/auth").unwrap()
        )
        .is_err());
    }

    #[test]
    fn oauth_loopback_pkce_optional_secret_refresh_and_signout() {
        run_async(async {
            let refresh_calls = Arc::new(AtomicUsize::new(0));
            let revoke_calls = Arc::new(AtomicUsize::new(0));
            let seen_token_body = Arc::new(Mutex::new(String::new()));
            let rc = refresh_calls.clone();
            let revc = revoke_calls.clone();
            let stb = seen_token_body.clone();

            let base = spawn_mock_server(move |req| {
                if req.target == "/token" {
                    let body_str = String::from_utf8_lossy(&req.body).to_string();
                    if body_str.contains("grant_type=authorization_code") {
                        *stb.lock().unwrap() = body_str;
                        return MockHttpResponse::json(
                            200,
                            serde_json::json!({
                                "access_token": "tok-initial",
                                "refresh_token": "ref-1",
                                "expires_in": 3600
                            }),
                        );
                    }
                    if body_str.contains("grant_type=refresh_token") {
                        let n = rc.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            return MockHttpResponse::json(
                                200,
                                serde_json::json!({
                                    "access_token": "tok-refreshed",
                                    "refresh_token": "ref-2",
                                    "expires_in": 3600
                                }),
                            );
                        }
                        return MockHttpResponse::json(
                            400,
                            serde_json::json!({
                                "error": "invalid_grant",
                                "error_description": "Token has been expired or revoked."
                            }),
                        );
                    }
                }
                if req.target.starts_with("/drive/v3/about") {
                    // Explicitly omit emailAddress & storageQuota.limit to verify optional handling.
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({
                            "user": { "permissionId": "perm-123", "displayName": "Reader" },
                            "storageQuota": { "usage": "1024" }
                        }),
                    );
                }
                if req.target == "/revoke" {
                    revc.fetch_add(1, Ordering::SeqCst);
                    return MockHttpResponse::json(200, serde_json::json!({}));
                }
                MockHttpResponse::json(404, serde_json::json!({}))
            })
            .await;

            let bridge = Arc::new(TestBridge::new(Some(10 * 1024 * 1024 * 1024), true));
            let http = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap();
            let endpoints = OAuthEndpoints {
                auth_url: format!("{base}/auth"),
                token_url: format!("{base}/token"),
                revoke_url: format!("{base}/revoke"),
                drive_api_base: base.clone(),
            };
            let oauth = OAuthManager::new(http, bridge.clone(), endpoints);
            let custom = CustomOAuthClient {
                client_id: "byo-client-id".into(),
                client_secret: None,
            };

            let status = oauth
                .start_interactive_auth(Some(&custom), Duration::from_secs(5))
                .await
                .unwrap();
            assert!(status.connected);
            assert_eq!(status.account_id.as_deref(), Some("perm-123"));
            assert_eq!(status.email, None);
            assert_eq!(status.quota_limit_bytes, None);
            // Verify optional client_secret was omitted in pure PKCE mode.
            let token_body = seen_token_body.lock().unwrap().clone();
            assert!(token_body.contains("code_verifier="));
            assert!(!token_body.contains("client_secret="));

            // Single-flight refresh updates rotated refresh_token.
            let tok2 = oauth.get_access_token(true).await.unwrap();
            assert_eq!(tok2, "tok-refreshed");
            assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);
            let stored = bridge.secrets.get("account:perm-123").unwrap().unwrap();
            assert!(stored.contains("ref-2"));

            // Sign out revokes and clears secret store.
            oauth.sign_out().await.unwrap();
            assert_eq!(revoke_calls.load(Ordering::SeqCst), 1);
            assert!(bridge.secrets.get("account:perm-123").unwrap().is_none());

            // Re-seed invalid refresh token -> invalid_grant clears secret store & returns auth_expired.
            bridge
                .secrets
                .set(
                    "account:perm-123",
                    r#"{"refreshToken":"bad","clientId":"byo-client-id"}"#,
                )
                .unwrap();
            bridge.secrets.set("active_account", "perm-123").unwrap();
            let err = oauth.get_access_token(true).await.unwrap_err();
            assert_eq!(err.code(), "auth_expired");
            assert!(bridge.secrets.get("account:perm-123").unwrap().is_none());
        });
    }

    #[test]
    fn drive_pagination_401_retry_429_backoff_and_resumable_transfers() {
        run_async(async {
            let list_calls = Arc::new(AtomicUsize::new(0));
            let rate_limit_once = Arc::new(AtomicBool::new(false));
            let auth_expired_once = Arc::new(AtomicBool::new(false));
            let uploaded_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
            let saw_upload_meta = Arc::new(Mutex::new(String::new()));

            // Create a 300 KiB test EPUB payload (> 256 KiB chunk to test multi-chunk resume).
            let mut epub_bytes = vec![0u8; 300 * 1024];
            for (i, b) in epub_bytes.iter_mut().enumerate() {
                *b = ((i * 31 + 7) % 251) as u8;
            }
            let expected_hash = format!("{:x}", Sha256::digest(&epub_bytes));
            let dl_payload = epub_bytes.clone();

            let lc = list_calls.clone();
            let rlo = rate_limit_once.clone();
            let aeo = auth_expired_once.clone();
            let ubuf = uploaded_buf.clone();
            let smeta = saw_upload_meta.clone();
            let exp_hash_clone = expected_hash.clone();
            let server_base_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
            let sbh = server_base_holder.clone();

            let base = spawn_mock_server(move |req| {
                if req.target == "/token" {
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({ "access_token": "tok-fresh", "expires_in": 3600 }),
                    );
                }
                if req.target.starts_with("/drive/v3/files?") && req.method == "GET" {
                    if !aeo.swap(true, Ordering::SeqCst) {
                        return MockHttpResponse::json(401, serde_json::json!({ "error": { "message": "expired" } }));
                    }
                    if !rlo.swap(true, Ordering::SeqCst) {
                        return MockHttpResponse {
                            status: 429,
                            headers: vec![
                                ("Content-Type".into(), "application/json".into()),
                                ("Retry-After".into(), "0".into()),
                            ],
                            body: br#"{"error":{"message":"rate limit","errors":[{"reason":"rateLimitExceeded"}]}}"#.to_vec(),
                        };
                    }
                    let n = lc.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        assert!(req.target.contains("createdTime"));
                        return MockHttpResponse::json(
                            200,
                            serde_json::json!({
                                "nextPageToken": "page-2",
                                "files": [{ "id": "f1", "name": "a.json", "createdTime": "2026-01-01T00:00:00Z" }]
                            }),
                        );
                    }
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({
                            "files": [{ "id": "f2", "name": "b.json", "createdTime": "2026-01-02T00:00:00Z" }]
                        }),
                    );
                }
                if req.target.starts_with("/upload/drive/v3/files?uploadType=resumable") && req.method == "POST" {
                    *smeta.lock().unwrap() = String::from_utf8_lossy(&req.body).to_string();
                    let b = sbh.lock().unwrap().clone();
                    return MockHttpResponse {
                        status: 200,
                        headers: vec![("Location".into(), format!("{b}/resumable/sess-1"))],
                        body: Vec::new(),
                    };
                }
                if req.target == "/resumable/sess-1" && req.method == "PUT" {
                    let range = req.headers.get("content-range").cloned().unwrap_or_default();
                    let mut guard = ubuf.lock().unwrap();
                    if range.starts_with("bytes */") {
                        let committed = guard.len();
                        let mut headers = Vec::new();
                        if committed > 0 {
                            headers.push(("Range".into(), format!("bytes=0-{}", committed - 1)));
                        }
                        return MockHttpResponse {
                            status: 308,
                            headers,
                            body: Vec::new(),
                        };
                    }
                    // Parse bytes start-end/total
                    let rest = range.strip_prefix("bytes ").unwrap();
                    let (span, total_str) = rest.split_once('/').unwrap();
                    let (start_str, end_str) = span.split_once('-').unwrap();
                    let start: usize = start_str.parse().unwrap();
                    let end: usize = end_str.parse().unwrap();
                    let total: usize = total_str.parse().unwrap();
                    if guard.len() < start {
                        guard.resize(start, 0);
                    }
                    guard.truncate(start);
                    guard.extend_from_slice(&req.body);
                    if end + 1 < total {
                        return MockHttpResponse {
                            status: 308,
                            headers: vec![("Range".into(), format!("bytes=0-{end}"))],
                            body: Vec::new(),
                        };
                    }
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({
                            "id": "epub-file-1",
                            "name": "book.epub",
                            "size": total.to_string(),
                            "sha256Checksum": exp_hash_clone
                        }),
                    );
                }
                if req.target == "/drive/v3/files/epub-file-1?alt=media" && req.method == "GET" {
                    if let Some(range) = req.headers.get("range") {
                        if let Some(start_s) = range.strip_prefix("bytes=").and_then(|s| s.strip_suffix('-')) {
                            let start: usize = start_s.parse().unwrap();
                            return MockHttpResponse {
                                status: 206,
                                headers: vec![("Content-Type".into(), "application/epub+zip".into())],
                                body: dl_payload[start..].to_vec(),
                            };
                        }
                    }
                    return MockHttpResponse {
                        status: 200,
                        headers: vec![("Content-Type".into(), "application/epub+zip".into())],
                        body: dl_payload.clone(),
                    };
                }
                MockHttpResponse::json(404, serde_json::json!({}))
            })
            .await;
            *server_base_holder.lock().unwrap() = base.clone();

            let bridge = Arc::new(TestBridge::new(Some(10 * 1024 * 1024 * 1024), false));
            bridge
                .secrets
                .set("account:u1", r#"{"refreshToken":"r1","clientId":"c1"}"#)
                .unwrap();
            bridge.secrets.set("active_account", "u1").unwrap();

            let http = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap();
            let oauth = Arc::new(OAuthManager::new(
                http.clone(),
                bridge.clone(),
                OAuthEndpoints {
                    auth_url: format!("{base}/auth"),
                    token_url: format!("{base}/token"),
                    revoke_url: format!("{base}/revoke"),
                    drive_api_base: base.clone(),
                },
            ));
            let drive = DriveClient::new(http, oauth).with_retry_config(5, 3);

            // 1. Multi-page list_files with 401 refresh + 429 retry-after backoff.
            let files: Vec<DriveFileDto> = drive.list_files("trashed = false").await.unwrap();
            assert_eq!(files.len(), 2);
            assert_eq!(files[0].id, "f1");
            assert_eq!(files[1].id, "f2");

            // 2. Resumable upload (256 KiB chunk -> 2 chunks) with mandatory metadata check.
            let tmp_dir = std::env::temp_dir().join(format!("tv-drive-test-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&tmp_dir);
            std::fs::create_dir_all(&tmp_dir).unwrap();
            let src_epub = tmp_dir.join("src.epub");
            std::fs::write(&src_epub, &epub_bytes).unwrap();

            let mut progress_events = Vec::new();
            let up = resumable_upload_epub(
                &drive,
                UploadRequest {
                    file_hash: expected_hash.clone(),
                    local_path: src_epub,
                    file_name: "Test__0123456789ab.epub".into(),
                    books_folder_id: "books-folder".into(),
                    resume_session_uri: None,
                    chunk_size: 256 * 1024,
                },
                Arc::new(AtomicBool::new(false)),
                |ev| progress_events.push(ev),
            )
            .await
            .unwrap();
            assert!(up.remote_checksum_verified);
            assert_eq!(up.file.id, "epub-file-1");
            assert!(progress_events.len() >= 3);
            let meta_json = saw_upload_meta.lock().unwrap().clone();
            assert!(meta_json.contains("\"parents\":[\"books-folder\"]"));
            assert!(meta_json.contains(&expected_hash));
            assert_eq!(*uploaded_buf.lock().unwrap(), epub_bytes);

            // 3. Resumable Range download (pre-populate first 100 KiB of `.part`).
            let part_path = tmp_dir.join("dl.epub.part");
            std::fs::write(&part_path, &epub_bytes[..100 * 1024]).unwrap();
            let dl = resumable_download_epub(
                &drive,
                bridge.as_ref(),
                &expected_hash,
                "epub-file-1",
                &part_path,
                epub_bytes.len() as u64,
                Arc::new(AtomicBool::new(false)),
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!(dl.sha256, expected_hash);
            assert_eq!(dl.size, epub_bytes.len() as u64);

            // 4. Corrupt `.part` is rejected and cleaned up.
            let bad_hash = "0".repeat(64);
            let bad_part = tmp_dir.join("bad.epub.part");
            let err = resumable_download_epub(
                &drive,
                bridge.as_ref(),
                &bad_hash,
                "epub-file-1",
                &bad_part,
                epub_bytes.len() as u64,
                Arc::new(AtomicBool::new(false)),
                |_| {},
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "checksum_mismatch");
            assert!(!bad_part.exists());

            let _ = std::fs::remove_dir_all(&tmp_dir);
        });
    }

    #[test]
    fn changes_pagination_layout_dedupe_optional_checksum_resume_probe_and_disk_full() {
        run_async(async {
            let payload_bytes: Vec<u8> = (0..(300 * 1024)).map(|i| ((i * 17 + 5) % 251) as u8).collect();
            let mut hasher = Sha256::new();
            hasher.update(&payload_bytes);
            let expected_hash = format!("{:x}", hasher.finalize());
            let uploaded = Arc::new(Mutex::new(payload_bytes[..(256 * 1024)].to_vec()));
            let up_clone = uploaded.clone();
            let created_names = Arc::new(Mutex::new(Vec::<String>::new()));
            let cn_clone = created_names.clone();

            let base = spawn_mock_server(move |req| {
                if req.target == "/token" {
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({
                            "access_token": "tok-edge",
                            "expires_in": 3600
                        }),
                    );
                }
                if req.target.starts_with("/drive/v3/changes") && !req.target.contains("startPageToken") {
                    if !req.target.contains("pageToken=ch-p2") {
                        return MockHttpResponse::json(
                            200,
                            serde_json::json!({
                                "changes": [{ "fileId": "c1", "removed": false }],
                                "nextPageToken": "ch-p2"
                            }),
                        );
                    }
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({
                            "changes": [{ "fileId": "c2", "removed": true }],
                            "newStartPageToken": "tok-99"
                        }),
                    );
                }
                if req.method == "GET" && req.target.starts_with("/drive/v3/files") {
                    // Simulate concurrent root creation: 2 TauriView roots with different createdTime.
                    if req.target.contains("tv_root") {
                        return MockHttpResponse::json(
                            200,
                            serde_json::json!({
                                "files": [
                                    { "id": "root-newer", "name": "TauriView", "createdTime": "2026-05-02T00:00:00Z" },
                                    { "id": "root-older", "name": "TauriView", "createdTime": "2026-05-01T00:00:00Z" }
                                ]
                            }),
                        );
                    }
                    return MockHttpResponse::json(200, serde_json::json!({ "files": [] }));
                }
                if req.method == "POST" && req.target.starts_with("/drive/v3/files") {
                    let v: serde_json::Value = serde_json::from_slice(&req.body).unwrap_or_default();
                    let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("x").to_string();
                    let id = format!("created-{name}");
                    cn_clone.lock().unwrap().push(name.clone());
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({ "id": id, "name": name }),
                    );
                }
                if req.method == "POST" && req.target.starts_with("/upload/drive/v3/files") {
                    // Multipart README upload or quota exceeded test
                    if req.target.contains("uploadType=multipart") {
                        return MockHttpResponse::json(
                            200,
                            serde_json::json!({ "id": "readme-1", "name": "README.txt" }),
                        );
                    }
                    return MockHttpResponse::json(
                        403,
                        serde_json::json!({
                            "error": { "errors": [{ "reason": "storageQuotaExceeded" }] }
                        }),
                    );
                }
                if req.method == "PUT" && req.target == "/upload/resume-probe" {
                    let cr = req
                        .headers
                        .get("content-range")
                        .cloned()
                        .unwrap_or_default();
                    if cr.starts_with("bytes */") {
                        // Report first 256 KiB already received.
                        return MockHttpResponse {
                            status: 308,
                            headers: vec![("Range".into(), format!("bytes=0-{}", 256 * 1024 - 1))],
                            body: Vec::new(),
                        };
                    }
                    up_clone.lock().unwrap().extend_from_slice(&req.body);
                    // Intentionally omit sha256Checksum to verify non-fatal handling.
                    return MockHttpResponse::json(
                        200,
                        serde_json::json!({
                            "id": "epub-resumed",
                            "name": "Resumed.epub",
                            "size": (300 * 1024).to_string()
                        }),
                    );
                }
                MockHttpResponse::json(404, serde_json::json!({}))
            })
            .await;

            // Low-disk bridge (only 10 MiB free -> below 50 MiB headroom)
            let bridge = Arc::new(TestBridge::new(Some(10 * 1024 * 1024), false));
            bridge
                .secrets
                .set("active_account", "perm-edge")
                .unwrap();
            bridge
                .secrets
                .set(
                    "account:perm-edge",
                    r#"{"refreshToken":"r-edge","clientId":"cid"}"#,
                )
                .unwrap();
            let http = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap();
            let endpoints = OAuthEndpoints {
                auth_url: format!("{base}/auth"),
                token_url: format!("{base}/token"),
                revoke_url: format!("{base}/revoke"),
                drive_api_base: base.clone(),
            };
            let oauth = Arc::new(OAuthManager::new(http.clone(), bridge.clone(), endpoints));
            let drive = DriveClient::new(http, oauth);

            // 1. changes.list pagination follows nextPageToken until newStartPageToken.
            let ch = drive.list_changes("tok-1").await.unwrap();
            assert_eq!(ch.changes.len(), 2);
            assert_eq!(ch.new_start_page_token.as_str(), "tok-99");

            // 2. ensure_layout picks earliest createdTime among duplicate TauriView roots.
            let layout = drive.ensure_layout().await.unwrap();
            assert_eq!(layout.root_folder_id, "root-older");
            assert_eq!(layout.books_folder_id, "created-books");
            assert_eq!(layout.stats_folder_id, "created-stats");

            // 3. Resumable upload probe resumes from 256 KiB and succeeds without sha256Checksum.
            let tmp_dir = std::env::temp_dir().join(format!("tv-drive-edge-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&tmp_dir);
            std::fs::create_dir_all(&tmp_dir).unwrap();
            let src_epub = tmp_dir.join("probe.epub");
            std::fs::write(&src_epub, &payload_bytes).unwrap();

            let up = resumable_upload_epub(
                &drive,
                UploadRequest {
                    file_hash: expected_hash.clone(),
                    local_path: src_epub.clone(),
                    file_name: "Resumed.epub".into(),
                    books_folder_id: "books-folder".into(),
                    resume_session_uri: Some(format!("{base}/upload/resume-probe")),
                    chunk_size: 256 * 1024,
                },
                Arc::new(AtomicBool::new(false)),
                |_| {},
            )
            .await
            .unwrap();
            assert!(!up.remote_checksum_verified);
            assert_eq!(*uploaded.lock().unwrap(), payload_bytes);

            // 4. storageQuotaExceeded maps to quota_exceeded without retrying.
            let qerr = resumable_upload_epub(
                &drive,
                UploadRequest {
                    file_hash: expected_hash.clone(),
                    local_path: src_epub,
                    file_name: "Quota.epub".into(),
                    books_folder_id: "books-folder".into(),
                    resume_session_uri: None,
                    chunk_size: 256 * 1024,
                },
                Arc::new(AtomicBool::new(false)),
                |_| {},
            )
            .await
            .unwrap_err();
            assert_eq!(qerr.code, "quota_exceeded");

            // 5. Low disk space rejects download with disk_full before HTTP request.
            let dl_err = resumable_download_epub(
                &drive,
                bridge.as_ref(),
                &expected_hash,
                "epub-resumed",
                &tmp_dir.join("diskfull.part"),
                1024 * 1024,
                Arc::new(AtomicBool::new(false)),
                |_| {},
            )
            .await
            .unwrap_err();
            assert_eq!(dl_err.code, "disk_full");

            let _ = std::fs::remove_dir_all(&tmp_dir);
        });
    }
}
