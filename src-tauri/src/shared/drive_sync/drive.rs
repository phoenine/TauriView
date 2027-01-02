//! Google Drive API v3 client with single-flight 401 refresh, 429/403 backoff,
//! mandatory nextPageToken pagination, createdTime retrieval, and fixed 7-folder layout.

use crate::shared::drive_sync::oauth::{OAuthError, OAuthManager};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

pub const DRIVE_FOLDER_MIME: &str = "application/vnd.google-apps.folder";
pub const DRIVE_FILE_FIELDS: &str =
    "id,name,mimeType,size,sha256Checksum,md5Checksum,createdTime,modifiedTime,headRevisionId,trashed,parents,appProperties";
pub const MAX_JSON_READ_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_MAX_RETRIES: u32 = 5;

const README_CONTENT: &str = "TauriView Google Drive 同步目录\n\n\
- books/: 存放您的 EPUB 电子书文件，可直接查看或下载备份。受限于最小权限 drive.file，请通过 TauriView 应用导入书籍，直接手动拖入的文件对应用不可见。\n\
- data/: 存放按设备分区的同步分片数据（书架元数据、批注、书签、阅读进度、同书链接、阅读时长、设备状态）与轻量 WebP 封面缩略图（data/covers/）。请勿手动编辑或删除 data/ 内的文件。\n";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveFileDto {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub size: Option<String>,
    #[serde(default)]
    pub sha256_checksum: Option<String>,
    #[serde(default)]
    pub md5_checksum: Option<String>,
    #[serde(default)]
    pub created_time: Option<String>,
    #[serde(default)]
    pub modified_time: Option<String>,
    #[serde(default)]
    pub head_revision_id: Option<String>,
    #[serde(default)]
    pub trashed: Option<bool>,
    #[serde(default)]
    pub parents: Option<Vec<String>>,
    #[serde(default)]
    pub app_properties: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveChangeDto {
    pub file_id: String,
    #[serde(default)]
    pub removed: Option<bool>,
    #[serde(default)]
    pub file: Option<DriveFileDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveChangesResponseDto {
    pub changes: Vec<DriveChangeDto>,
    pub new_start_page_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveLayoutDto {
    pub root_folder_id: String,
    pub books_folder_id: String,
    pub data_folder_id: String,
    pub devices_folder_id: String,
    pub links_folder_id: String,
    pub stats_folder_id: String,
    pub book_shards_folder_id: String,
    pub covers_folder_id: String,
}

#[derive(Debug, Clone)]
pub struct DriveApiError {
    pub code: String,
    pub message: String,
    pub status: Option<u16>,
    pub reason: Option<String>,
}

impl DriveApiError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            status: None,
            reason: None,
        }
    }

    pub fn to_ipc_string(&self) -> String {
        serde_json::json!({
            "code": self.code,
            "message": self.message,
            "status": self.status,
            "reason": self.reason,
        })
        .to_string()
    }
}

impl From<OAuthError> for DriveApiError {
    fn from(err: OAuthError) -> Self {
        Self {
            code: err.code().to_string(),
            message: err.message().to_string(),
            status: None,
            reason: None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct FilesListPage {
    #[serde(default)]
    files: Vec<DriveFileDto>,
    #[serde(default, rename = "nextPageToken")]
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct StartPageTokenResponse {
    #[serde(rename = "startPageToken")]
    start_page_token: String,
}

#[derive(Debug, Deserialize)]
struct ChangesPage {
    #[serde(default)]
    changes: Vec<DriveChangeDto>,
    #[serde(default, rename = "nextPageToken")]
    next_page_token: Option<String>,
    #[serde(default, rename = "newStartPageToken")]
    new_start_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GoogleErrorEnvelope {
    error: Option<GoogleErrorDetail>,
}

#[derive(Debug, Deserialize)]
struct GoogleErrorDetail {
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    errors: Vec<GoogleErrorReason>,
}

#[derive(Debug, Deserialize)]
struct GoogleErrorReason {
    #[serde(default)]
    reason: Option<String>,
}

pub struct DriveClient {
    http: reqwest::Client,
    oauth: Arc<OAuthManager>,
    base_backoff_ms: u64,
    max_retries: u32,
}

impl DriveClient {
    pub fn new(http: reqwest::Client, oauth: Arc<OAuthManager>) -> Self {
        Self {
            http,
            oauth,
            base_backoff_ms: 1500,
            max_retries: DEFAULT_MAX_RETRIES,
        }
    }

    #[allow(dead_code)]
    pub fn with_retry_config(mut self, base_backoff_ms: u64, max_retries: u32) -> Self {
        self.base_backoff_ms = base_backoff_ms;
        self.max_retries = max_retries;
        self
    }

    pub fn api_base(&self) -> &str {
        self.oauth.endpoints().drive_api_base.trim_end_matches('/')
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn oauth(&self) -> &Arc<OAuthManager> {
        &self.oauth
    }

    pub fn base_backoff_ms(&self) -> u64 {
        self.base_backoff_ms
    }

    pub fn max_retries(&self) -> u32 {
        self.max_retries
    }

    /// Execute an authenticated Drive HTTP request with single-flight 401 refresh and 429/5xx backoff.
    pub async fn send_authed<F>(
        &self,
        mut build_request: F,
    ) -> Result<reqwest::Response, DriveApiError>
    where
        F: FnMut(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    {
        let mut token = self.oauth.get_access_token(false).await?;
        let mut refreshed_on_401 = false;
        let mut attempt: u32 = 0;

        loop {
            let resp = match build_request(&self.http, &token).send().await {
                Ok(r) => r,
                Err(e) => {
                    if attempt < self.max_retries {
                        attempt += 1;
                        sleep_backoff(self.base_backoff_ms, attempt, None).await;
                        continue;
                    }
                    return Err(DriveApiError::new(
                        "network_error",
                        format!("连接 Google Drive 失败：{e}"),
                    ));
                }
            };

            let status = resp.status().as_u16();
            if status == 401 && !refreshed_on_401 {
                refreshed_on_401 = true;
                token = self.oauth.get_access_token(true).await?;
                continue;
            }
            if resp.status().is_success() || status == 308 {
                return Ok(resp);
            }

            let retry_after = parse_retry_after(resp.headers());
            let body = resp.text().await.unwrap_or_default();
            let reason = extract_google_reason(&body);

            if is_retryable(status, reason.as_deref()) && attempt < self.max_retries {
                attempt += 1;
                sleep_backoff(self.base_backoff_ms, attempt, retry_after).await;
                continue;
            }

            return Err(classify_drive_error(status, reason, &body));
        }
    }

    /// Lists all files matching `q`, ALWAYS following `nextPageToken` until exhausted.
    pub async fn list_files(&self, query: &str) -> Result<Vec<DriveFileDto>, DriveApiError> {
        let mut all = Vec::new();
        let mut page_token: Option<String> = None;

        loop {
            let mut url = Url::parse(&format!("{}/drive/v3/files", self.api_base()))
                .map_err(|_| DriveApiError::new("invalid_url", "无效的 Drive files 地址"))?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("q", query);
                pairs.append_pair("pageSize", "1000");
                pairs.append_pair("supportsAllDrives", "false");
                pairs.append_pair("includeItemsFromAllDrives", "false");
                pairs.append_pair("fields", &format!("nextPageToken,files({DRIVE_FILE_FIELDS})"));
                if let Some(ref pt) = page_token {
                    pairs.append_pair("pageToken", pt);
                }
            }
            let url_str = url.to_string();
            let resp = self
                .send_authed(|http, token| {
                    http.get(&url_str)
                        .bearer_auth(token)
                        .timeout(Duration::from_secs(30))
                })
                .await?;
            let page: FilesListPage = resp
                .json()
                .await
                .map_err(|_| DriveApiError::new("parse_error", "解析 Drive 文件列表失败"))?;
            all.extend(page.files);
            match page.next_page_token.filter(|t| !t.is_empty()) {
                Some(next) => page_token = Some(next),
                None => break,
            }
        }
        Ok(all)
    }

    pub async fn get_start_page_token(&self) -> Result<String, DriveApiError> {
        let url = format!(
            "{}/drive/v3/changes/startPageToken?supportsAllDrives=false",
            self.api_base()
        );
        let resp = self
            .send_authed(|http, token| {
                http.get(&url)
                    .bearer_auth(token)
                    .timeout(Duration::from_secs(20))
            })
            .await?;
        let parsed: StartPageTokenResponse = resp
            .json()
            .await
            .map_err(|_| DriveApiError::new("parse_error", "解析 startPageToken 响应失败"))?;
        Ok(parsed.start_page_token)
    }

    /// Follows `changes.list` pagination until `newStartPageToken` is returned.
    pub async fn list_changes(
        &self,
        initial_page_token: &str,
    ) -> Result<DriveChangesResponseDto, DriveApiError> {
        let mut all_changes = Vec::new();
        let mut cursor = initial_page_token.to_string();

        loop {
            let mut url = Url::parse(&format!("{}/drive/v3/changes", self.api_base()))
                .map_err(|_| DriveApiError::new("invalid_url", "无效的 Drive changes 地址"))?;
            url.query_pairs_mut()
                .append_pair("pageToken", &cursor)
                .append_pair("pageSize", "1000")
                .append_pair("includeRemoved", "true")
                .append_pair("restrictToMyDrive", "true")
                .append_pair("supportsAllDrives", "false")
                .append_pair("includeItemsFromAllDrives", "false")
                .append_pair(
                    "fields",
                    &format!(
                        "nextPageToken,newStartPageToken,changes(fileId,removed,file({DRIVE_FILE_FIELDS}))"
                    ),
                );
            let url_str = url.to_string();
            let resp = self
                .send_authed(|http, token| {
                    http.get(&url_str)
                        .bearer_auth(token)
                        .timeout(Duration::from_secs(30))
                })
                .await
                .map_err(|mut err| {
                    if matches!(err.status, Some(400 | 404 | 410))
                        && matches!(
                            err.code.as_str(),
                            "invalid_request" | "not_found" | "drive_api_error"
                        )
                    {
                        err.code = "invalid_page_token".to_string();
                    }
                    err
                })?;
            let page: ChangesPage = resp
                .json()
                .await
                .map_err(|_| DriveApiError::new("parse_error", "解析 Drive 变更列表失败"))?;
            all_changes.extend(page.changes);
            if let Some(next) = page.next_page_token.filter(|t| !t.is_empty()) {
                cursor = next;
                continue;
            }
            let new_token = page
                .new_start_page_token
                .filter(|t| !t.is_empty())
                .unwrap_or(cursor);
            return Ok(DriveChangesResponseDto {
                changes: all_changes,
                new_start_page_token: new_token,
            });
        }
    }

    pub async fn read_json(&self, file_id: &str) -> Result<String, DriveApiError> {
        validate_drive_file_id(file_id)?;
        let url = format!("{}/drive/v3/files/{file_id}?alt=media", self.api_base());
        let mut resp = self
            .send_authed(|http, token| {
                http.get(&url)
                    .bearer_auth(token)
                    .timeout(Duration::from_secs(60))
            })
            .await?;
        let mut buf = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| DriveApiError::new("network_error", format!("读取远端分片失败：{e}")))?
        {
            if buf.len() + chunk.len() > MAX_JSON_READ_BYTES {
                return Err(DriveApiError::new("payload_too_large", "远端 JSON 分片体积超限"));
            }
            buf.extend_from_slice(&chunk);
        }
        String::from_utf8(buf)
            .map_err(|_| DriveApiError::new("parse_error", "远端 JSON 分片不是有效的 UTF-8"))
    }

    /// Live metadata lookup by file id (used by the local eviction safety gate).
    pub async fn get_file(&self, file_id: &str) -> Result<DriveFileDto, DriveApiError> {
        validate_drive_file_id(file_id)?;
        let url = format!(
            "{}/drive/v3/files/{file_id}?fields={DRIVE_FILE_FIELDS}&supportsAllDrives=false",
            self.api_base()
        );
        let resp = self
            .send_authed(|http, token| {
                http.get(&url)
                    .bearer_auth(token)
                    .timeout(Duration::from_secs(30))
            })
            .await?;
        resp.json()
            .await
            .map_err(|_| DriveApiError::new("parse_error", "解析云端文件元数据失败"))
    }

    /// Read a small binary file (e.g. WebP cover thumbnail) with a strict byte cap.
    pub async fn read_binary(&self, file_id: &str, max_bytes: usize) -> Result<Vec<u8>, DriveApiError> {
        validate_drive_file_id(file_id)?;
        let url = format!("{}/drive/v3/files/{file_id}?alt=media", self.api_base());
        let mut resp = self
            .send_authed(|http, token| {
                http.get(&url)
                    .bearer_auth(token)
                    .timeout(Duration::from_secs(30))
            })
            .await?;
        let mut buf = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| DriveApiError::new("network_error", format!("下载云端封面失败：{e}")))?
        {
            if buf.len() + chunk.len() > max_bytes {
                return Err(DriveApiError::new("payload_too_large", "云端封面文件体积超限"));
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    /// Upload a lightweight WebP cover thumbnail via multipart into `data/covers/`.
    pub async fn upload_cover_binary(
        &self,
        file_hash: &str,
        file_name: &str,
        covers_folder_id: &str,
        bytes: &[u8],
    ) -> Result<DriveFileDto, DriveApiError> {
        let mut props = HashMap::new();
        props.insert("tv_type".to_string(), "cover".to_string());
        props.insert("tv_file_hash".to_string(), file_hash.to_string());
        props.insert("tv_schema".to_string(), "2".to_string());
        let metadata = serde_json::json!({
            "name": file_name,
            "parents": [covers_folder_id],
            "mimeType": "image/webp",
            "appProperties": props,
        });
        let (content_type, body) = build_multipart_related(&metadata, "image/webp", bytes);
        let url = format!(
            "{}/upload/drive/v3/files?uploadType=multipart&fields={DRIVE_FILE_FIELDS}",
            self.api_base()
        );
        let resp = self
            .send_authed(|http, token| {
                http.post(&url)
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, content_type.clone())
                    .body(body.clone())
                    .timeout(Duration::from_secs(60))
            })
            .await?;
        resp.json()
            .await
            .map_err(|_| DriveApiError::new("parse_error", "解析封面上传响应失败"))
    }

    /// Creates a new JSON file (multipart with mandatory name/parents/mimeType/appProperties)
    /// or updates an existing file's media content.
    pub async fn upsert_json(
        &self,
        file_id: Option<&str>,
        name: &str,
        parent_id: &str,
        app_properties: HashMap<String, String>,
        json_text: &str,
    ) -> Result<DriveFileDto, DriveApiError> {
        if let Some(id) = file_id {
            validate_drive_file_id(id)?;
            let url = format!(
                "{}/upload/drive/v3/files/{id}?uploadType=media&fields={DRIVE_FILE_FIELDS}",
                self.api_base()
            );
            let body_bytes = json_text.as_bytes().to_vec();
            let resp = self
                .send_authed(|http, token| {
                    http.patch(&url)
                        .bearer_auth(token)
                        .header(reqwest::header::CONTENT_TYPE, "application/json; charset=UTF-8")
                        .body(body_bytes.clone())
                        .timeout(Duration::from_secs(60))
                })
                .await?;
            return resp
                .json()
                .await
                .map_err(|_| DriveApiError::new("parse_error", "解析分片更新响应失败"));
        }

        let metadata = serde_json::json!({
            "name": name,
            "parents": [parent_id],
            "mimeType": "application/json",
            "appProperties": app_properties,
        });
        let (content_type, body) = build_multipart_related(&metadata, "application/json", json_text.as_bytes());
        let url = format!(
            "{}/upload/drive/v3/files?uploadType=multipart&fields={DRIVE_FILE_FIELDS}",
            self.api_base()
        );
        let resp = self
            .send_authed(|http, token| {
                http.post(&url)
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, content_type.clone())
                    .body(body.clone())
                    .timeout(Duration::from_secs(60))
            })
            .await?;
        resp.json()
            .await
            .map_err(|_| DriveApiError::new("parse_error", "解析分片创建响应失败"))
    }

    pub async fn create_folder(
        &self,
        name: &str,
        parent_id: Option<&str>,
        app_properties: HashMap<String, String>,
    ) -> Result<DriveFileDto, DriveApiError> {
        let mut meta = serde_json::json!({
            "name": name,
            "mimeType": DRIVE_FOLDER_MIME,
            "appProperties": app_properties,
        });
        if let Some(pid) = parent_id {
            meta["parents"] = serde_json::json!([pid]);
        }
        let url = format!(
            "{}/drive/v3/files?fields={DRIVE_FILE_FIELDS}",
            self.api_base()
        );
        let resp = self
            .send_authed(|http, token| {
                http.post(&url)
                    .bearer_auth(token)
                    .json(&meta)
                    .timeout(Duration::from_secs(30))
            })
            .await?;
        resp.json()
            .await
            .map_err(|_| DriveApiError::new("parse_error", "解析目录创建响应失败"))
    }

    pub async fn set_trashed(&self, file_id: &str, trashed: bool) -> Result<DriveFileDto, DriveApiError> {
        validate_drive_file_id(file_id)?;
        let url = format!(
            "{}/drive/v3/files/{file_id}?fields={DRIVE_FILE_FIELDS}",
            self.api_base()
        );
        let body = serde_json::json!({ "trashed": trashed });
        let resp = self
            .send_authed(|http, token| {
                http.patch(&url)
                    .bearer_auth(token)
                    .json(&body)
                    .timeout(Duration::from_secs(30))
            })
            .await?;
        resp.json()
            .await
            .map_err(|_| DriveApiError::new("parse_error", "解析回收站状态更新响应失败"))
    }

    /// Ensures the fixed 7-folder layout My Drive/TauriView/{books,data/{devices,links,stats,books}} + README.txt.
    /// Deduplicates concurrent root/sub-folder creations deterministically by (createdTime, id).
    pub async fn ensure_layout(&self) -> Result<DriveLayoutDto, DriveApiError> {
        let root_id = self
            .ensure_single_folder(
                "TauriView",
                None,
                "tv_root",
                "tauriview-v2",
            )
            .await?;
        let books_id = self
            .ensure_single_folder("books", Some(&root_id), "tv_dir", "files")
            .await?;
        let data_id = self
            .ensure_single_folder("data", Some(&root_id), "tv_dir", "sync")
            .await?;
        let devices_id = self
            .ensure_single_folder("devices", Some(&data_id), "tv_dir", "devices")
            .await?;
        let links_id = self
            .ensure_single_folder("links", Some(&data_id), "tv_dir", "links")
            .await?;
        let stats_id = self
            .ensure_single_folder("stats", Some(&data_id), "tv_dir", "stats")
            .await?;
        let book_shards_id = self
            .ensure_single_folder("books", Some(&data_id), "tv_dir", "book_shards")
            .await?;
        let covers_id = self
            .ensure_single_folder("covers", Some(&data_id), "tv_dir", "covers")
            .await?;

        // Best-effort README.txt in root folder so users understand the visible TauriView/ layout.
        let readme_q = format!(
            "'{root_id}' in parents and appProperties has {{ key='tv_type' and value='readme' }} and trashed = false"
        );
        if self.list_files(&readme_q).await.map(|v| v.is_empty()).unwrap_or(false) {
            let mut props = HashMap::new();
            props.insert("tv_type".to_string(), "readme".to_string());
            props.insert("tv_schema".to_string(), "2".to_string());
            let meta = serde_json::json!({
                "name": "README.txt",
                "parents": [root_id],
                "mimeType": "text/plain",
                "appProperties": props,
            });
            let (content_type, body) =
                build_multipart_related(&meta, "text/plain; charset=UTF-8", README_CONTENT.as_bytes());
            let url = format!("{}/upload/drive/v3/files?uploadType=multipart", self.api_base());
            let _ = self
                .send_authed(|http, token| {
                    http.post(&url)
                        .bearer_auth(token)
                        .header(reqwest::header::CONTENT_TYPE, content_type.clone())
                        .body(body.clone())
                        .timeout(Duration::from_secs(30))
                })
                .await;
        }

        Ok(DriveLayoutDto {
            root_folder_id: root_id,
            books_folder_id: books_id,
            data_folder_id: data_id,
            devices_folder_id: devices_id,
            links_folder_id: links_id,
            stats_folder_id: stats_id,
            book_shards_folder_id: book_shards_id,
            covers_folder_id: covers_id,
        })
    }

    async fn ensure_single_folder(
        &self,
        name: &str,
        parent_id: Option<&str>,
        prop_key: &str,
        prop_value: &str,
    ) -> Result<String, DriveApiError> {
        let mut q = format!(
            "mimeType = '{DRIVE_FOLDER_MIME}' and appProperties has {{ key='{prop_key}' and value='{prop_value}' }} and trashed = false"
        );
        if let Some(pid) = parent_id {
            q.push_str(&format!(" and '{pid}' in parents"));
        }
        let mut found = self.list_files(&q).await?;
        if found.is_empty() {
            let mut props = HashMap::new();
            props.insert(prop_key.to_string(), prop_value.to_string());
            props.insert("tv_schema".to_string(), "2".to_string());
            let created = self.create_folder(name, parent_id, props).await?;
            return Ok(created.id);
        }

        // Deterministic earliest selection: (createdTime, id).
        found.sort_by(|a, b| {
            let ta = a.created_time.as_deref().unwrap_or("9999-99-99T99:99:99Z");
            let tb = b.created_time.as_deref().unwrap_or("9999-99-99T99:99:99Z");
            ta.cmp(tb).then_with(|| a.id.cmp(&b.id))
        });
        let primary = found[0].id.clone();

        // Trash empty duplicate folders created concurrently.
        for dup in found.iter().skip(1) {
            let child_q = format!("'{}' in parents and trashed = false", dup.id);
            if let Ok(children) = self.list_files(&child_q).await {
                if children.is_empty() {
                    let _ = self.set_trashed(&dup.id, true).await;
                }
            }
        }
        Ok(primary)
    }
}

pub fn build_multipart_related(
    metadata: &serde_json::Value,
    media_mime: &str,
    media_bytes: &[u8],
) -> (String, Vec<u8>) {
    let boundary = "tauriview_drive_multipart_boundary_7f9a3e21";
    let meta_json = serde_json::to_string(metadata).unwrap_or_else(|_| "{}".to_string());
    let mut body = Vec::with_capacity(meta_json.len() + media_bytes.len() + 256);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: application/json; charset=UTF-8\r\n\r\n");
    body.extend_from_slice(meta_json.as_bytes());
    body.extend_from_slice(format!("\r\n--{boundary}\r\n").as_bytes());
    body.extend_from_slice(format!("Content-Type: {media_mime}\r\n\r\n").as_bytes());
    body.extend_from_slice(media_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/related; boundary={boundary}"), body)
}

pub fn validate_drive_file_id(id: &str) -> Result<(), DriveApiError> {
    if id.is_empty()
        || id.len() > 256
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(DriveApiError::new("invalid_file_id", "无效的 Google Drive 文件标识"));
    }
    Ok(())
}

pub fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
    raw.parse::<u64>().ok().map(Duration::from_secs)
}

pub fn extract_google_reason(body: &str) -> Option<String> {
    serde_json::from_str::<GoogleErrorEnvelope>(body)
        .ok()
        .and_then(|e| e.error)
        .and_then(|d| d.errors.into_iter().find_map(|r| r.reason))
}

pub fn is_retryable(status: u16, reason: Option<&str>) -> bool {
    if status == 429 || (500..600).contains(&status) {
        return true;
    }
    if status == 403 {
        return matches!(
            reason,
            Some("rateLimitExceeded" | "userRateLimitExceeded" | "backendError")
        );
    }
    false
}

pub fn classify_drive_error(status: u16, reason: Option<String>, body: &str) -> DriveApiError {
    let msg = serde_json::from_str::<GoogleErrorEnvelope>(body)
        .ok()
        .and_then(|e| e.error)
        .and_then(|d| d.message)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("Google Drive API 请求失败（HTTP {status}）"));

    let code = match (status, reason.as_deref()) {
        (401, _) => "auth_expired",
        (403, Some("storageQuotaExceeded")) => "quota_exceeded",
        (403, Some("rateLimitExceeded" | "userRateLimitExceeded")) | (429, _) => "rate_limited",
        (404, _) => "not_found",
        (400, Some("invalid" | "invalidParameter" | "badRequest")) => "invalid_request",
        _ => "drive_api_error",
    };

    DriveApiError {
        code: code.to_string(),
        message: msg,
        status: Some(status),
        reason,
    }
}

pub async fn sleep_backoff(base_ms: u64, attempt: u32, retry_after: Option<Duration>) {
    let delay = if let Some(ra) = retry_after {
        ra.min(Duration::from_secs(60))
    } else {
        let exp = 1u64.checked_shl(attempt.saturating_sub(1).min(5)).unwrap_or(32);
        let raw = base_ms.saturating_mul(exp).min(60_000);
        // Full jitter in [raw/2, raw] to avoid thundering herd.
        let jitter_span = (raw / 2).max(1);
        let offset = rand::random::<u64>() % jitter_span;
        Duration::from_millis((raw / 2) + offset)
    };
    tokio::time::sleep(delay).await;
}
