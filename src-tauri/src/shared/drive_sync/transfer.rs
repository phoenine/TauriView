//! Streaming resumable EPUB upload & Range resumable download with SHA-256 verification.

use crate::shared::drive_sync::bridge::PlatformDriveBridge;
use crate::shared::drive_sync::drive::{
    classify_drive_error, extract_google_reason, is_retryable, parse_retry_after, sleep_backoff,
    validate_drive_file_id, DriveApiError, DriveClient, DriveFileDto, DRIVE_FILE_FIELDS,
};
use crate::shared::sync::{validate_file_hash, verify_edition_impl};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use url::Url;

/// 4 MiB = 256 KiB * 16 (satisfies Google Drive resumable chunk alignment requirement).
pub const DEFAULT_UPLOAD_CHUNK_SIZE: usize = 4 * 1024 * 1024;
const DISK_HEADROOM_BYTES: u64 = 50 * 1024 * 1024;

/// Strictly validates a Google Drive resumable upload session URI before sending any Bearer token.
///
/// Production (`https://www.googleapis.com` default `api_base`):
/// - Requires `https` scheme
/// - Rejects any userinfo (`user:pass@host`)
/// - Host MUST be `www.googleapis.com` or `upload.googleapis.com`
/// - Path MUST start with `/upload/drive/v3/files` and contain no `..` traversal
///
/// Local mock testing (`http://127.0.0.1:<port>` `api_base`):
/// - Requires exact same scheme (`http`), host (`127.0.0.1`), and port as `api_base`, no userinfo,
///   and path starting with `/upload/`.
pub fn validate_resumable_session_uri(uri: &str, api_base: &str) -> Result<(), DriveApiError> {
    let parsed = Url::parse(uri)
        .map_err(|_| DriveApiError::new("invalid_session_uri", "无效的上传会话地址"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(DriveApiError::new(
            "invalid_session_uri",
            "上传会话地址不得包含认证信息",
        ));
    }
    if parsed.path().split('/').any(|seg| seg == "..") {
        return Err(DriveApiError::new(
            "invalid_session_uri",
            "上传会话路径不得包含目录穿越",
        ));
    }

    let base = Url::parse(api_base)
        .map_err(|_| DriveApiError::new("invalid_session_uri", "Drive API 基地址无效"))?;
    let is_local_mock = base.scheme() == "http" && base.host_str() == Some("127.0.0.1");
    if is_local_mock {
        if parsed.scheme() != "http"
            || parsed.host_str() != Some("127.0.0.1")
            || parsed.port() != base.port()
            || !parsed.path().starts_with("/upload/")
        {
            return Err(DriveApiError::new(
                "invalid_session_uri",
                "本地测试上传会话地址不在允许范围",
            ));
        }
        return Ok(());
    }

    if parsed.scheme() != "https" {
        return Err(DriveApiError::new(
            "invalid_session_uri",
            "上传会话地址必须使用 HTTPS",
        ));
    }
    let host_ok = matches!(
        parsed.host_str(),
        Some("www.googleapis.com") | Some("upload.googleapis.com")
    );
    if !host_ok {
        return Err(DriveApiError::new(
            "invalid_session_uri",
            "上传会话主机不在 Google 官方白名单内",
        ));
    }
    if !parsed.path().starts_with("/upload/drive/v3/files") {
        return Err(DriveApiError::new(
            "invalid_session_uri",
            "上传会话路径不符合 Google Drive 规范",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgressEvent {
    pub file_hash: String,
    pub direction: String,
    pub loaded_bytes: u64,
    pub total_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubUploadResultDto {
    pub file: DriveFileDto,
    pub sha256: String,
    pub size: u64,
    pub session_uri: Option<String>,
    /// true if Google Drive returned sha256Checksum and it matched fileHash;
    /// false if Drive omitted sha256Checksum (size + local stream SHA-256 still verified).
    pub remote_checksum_verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubDownloadResultDto {
    pub temp_path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone)]
pub struct UploadRequest {
    pub file_hash: String,
    pub local_path: PathBuf,
    pub file_name: String,
    pub books_folder_id: String,
    pub resume_session_uri: Option<String>,
    pub chunk_size: usize,
}

/// Resumable EPUB upload:
/// 1. Pre-verifies local file SHA-256 in spawn_blocking
/// 2. Reuses existing session_uri via probe `Content-Range: bytes */total` or initiates a new session
///    with mandatory JSON metadata (`name`, `parents`, `mimeType`, `appProperties`)
/// 3. Streams 256 KiB-aligned chunks with cancellation checks and retry backoff
/// 4. Verifies Drive's `sha256Checksum` when present; handles missing checksum cleanly
pub async fn resumable_upload_epub<F>(
    drive: &DriveClient,
    req: UploadRequest,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<EpubUploadResultDto, DriveApiError>
where
    F: FnMut(TransferProgressEvent) + Send,
{
    validate_file_hash(&req.file_hash)
        .map_err(|m| DriveApiError::new("invalid_hash", m))?;
    let chunk_size = if req.chunk_size > 0 && req.chunk_size % (256 * 1024) == 0 {
        req.chunk_size
    } else {
        DEFAULT_UPLOAD_CHUNK_SIZE
    };

    // 1. Pre-verify local file integrity in blocking thread pool.
    let verify_path = req.local_path.to_string_lossy().to_string();
    let expected_hash = req.file_hash.clone();
    let pre_verify = tauri::async_runtime::spawn_blocking(move || {
        verify_edition_impl(&verify_path, &expected_hash)
    })
    .await
    .map_err(|e| DriveApiError::new("io_error", format!("哈希任务失败：{e}")))?
    .map_err(|e| DriveApiError::new("io_error", e))?;
    if !pre_verify.ok {
        return Err(DriveApiError::new(
            "local_corrupt",
            "本地 EPUB 文件校验和与记录不一致，已中止上传",
        ));
    }
    let total_size = pre_verify.size;
    if total_size == 0 {
        return Err(DriveApiError::new("invalid_epub", "EPUB 文件为空，无法上传"));
    }

    // 2. Establish or resume upload session URI (strictly allowlisted before sending Bearer token).
    let valid_resume_uri = req
        .resume_session_uri
        .as_deref()
        .filter(|u| !u.is_empty())
        .filter(|u| validate_resumable_session_uri(u, drive.api_base()).is_ok());

    let (session_uri, mut offset) = match valid_resume_uri {
        Some(existing_uri) => {
            match probe_resumable_offset(drive, existing_uri, total_size).await? {
                ProbeResult::ResumeAt(pos) => (existing_uri.to_string(), pos),
                ProbeResult::Completed(file) => {
                    return finalize_upload_check(drive, file, &req.file_hash, total_size, true).await;
                }
                ProbeResult::Expired => {
                    let uri = initiate_resumable_session(
                        drive,
                        &req.file_name,
                        &req.books_folder_id,
                        &req.file_hash,
                        total_size,
                    )
                    .await?;
                    (uri, 0)
                }
            }
        }
        None => {
            let uri = initiate_resumable_session(
                drive,
                &req.file_name,
                &req.books_folder_id,
                &req.file_hash,
                total_size,
            )
            .await?;
            (uri, 0)
        }
    };

    on_progress(TransferProgressEvent {
        file_hash: req.file_hash.clone(),
        direction: "upload".to_string(),
        loaded_bytes: offset,
        total_bytes: total_size,
        session_uri: Some(session_uri.clone()),
    });

    // 3. Stream chunks from disk.
    let mut file = tokio::fs::File::open(&req.local_path)
        .await
        .map_err(|e| DriveApiError::new("io_error", format!("打开本地 EPUB 失败：{e}")))?;
    if offset > 0 {
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|e| DriveApiError::new("io_error", format!("定位断点偏移失败：{e}")))?;
    }

    let mut stream_hasher = if offset == 0 {
        Some(Sha256::new())
    } else {
        None
    };

    while offset < total_size {
        if cancel.load(Ordering::Relaxed) {
            return Err(DriveApiError::new("cancelled", "上传已取消（已保留断点）"));
        }
        let remaining = (total_size - offset) as usize;
        let to_read = remaining.min(chunk_size);
        let mut buf = vec![0u8; to_read];
        let mut filled = 0;
        while filled < to_read {
            let n = file
                .read(&mut buf[filled..])
                .await
                .map_err(|e| DriveApiError::new("io_error", format!("读取本地 EPUB 失败：{e}")))?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            return Err(DriveApiError::new("io_error", "本地 EPUB 在上传期间意外截断"));
        }
        buf.truncate(filled);
        if let Some(ref mut hasher) = stream_hasher {
            hasher.update(&buf);
        }

        let end = offset + (filled as u64) - 1;
        let range_header = format!("bytes {offset}-{end}/{total_size}");
        let resp = put_resumable_chunk(drive, &session_uri, &range_header, &buf).await?;
        let status = resp.status().as_u16();
        if status == 308 {
            offset = parse_committed_range(resp.headers())
                .map(|last| last + 1)
                .unwrap_or(end + 1);
            on_progress(TransferProgressEvent {
                file_hash: req.file_hash.clone(),
                direction: "upload".to_string(),
                loaded_bytes: offset,
                total_bytes: total_size,
                session_uri: Some(session_uri.clone()),
            });
            // Seek if server committed a different offset than our chunk end.
            if offset != end + 1 {
                stream_hasher = None;
                file.seek(std::io::SeekFrom::Start(offset))
                    .await
                    .map_err(|e| DriveApiError::new("io_error", format!("调整断点偏移失败：{e}")))?;
            }
            continue;
        }

        if status == 200 || status == 201 {
            if let Some(hasher) = stream_hasher.take() {
                let actual = format!("{:x}", hasher.finalize());
                if actual != req.file_hash {
                    return Err(DriveApiError::new(
                        "local_corrupt",
                        "上传过程中本地 EPUB 内容发生变化，校验失败",
                    ));
                }
            }
            let uploaded: DriveFileDto = resp
                .json()
                .await
                .map_err(|_| DriveApiError::new("parse_error", "解析 EPUB 上传完成响应失败"))?;
            on_progress(TransferProgressEvent {
                file_hash: req.file_hash.clone(),
                direction: "upload".to_string(),
                loaded_bytes: total_size,
                total_bytes: total_size,
                session_uri: None,
            });
            return finalize_upload_check(drive, uploaded, &req.file_hash, total_size, false).await;
        }

        let body = resp.text().await.unwrap_or_default();
        let reason = extract_google_reason(&body);
        return Err(classify_drive_error(status, reason, &body));
    }

    Err(DriveApiError::new(
        "upload_incomplete",
        "EPUB 上传循环结束但未收到 Drive 完成响应",
    ))
}

async fn finalize_upload_check(
    drive: &DriveClient,
    file: DriveFileDto,
    expected_hash: &str,
    expected_size: u64,
    from_probe: bool,
) -> Result<EpubUploadResultDto, DriveApiError> {
    if let Some(ref remote_size_str) = file.size {
        if let Ok(remote_size) = remote_size_str.parse::<u64>() {
            if remote_size != expected_size {
                let _ = drive.set_trashed(&file.id, true).await;
                return Err(DriveApiError::new(
                    "checksum_mismatch",
                    format!("远端 EPUB 大小不匹配（期望 {expected_size}，实际 {remote_size}）"),
                ));
            }
        }
    }

    if let Some(ref checksum) = file.sha256_checksum {
        if !checksum.is_empty() {
            if !checksum.eq_ignore_ascii_case(expected_hash) {
                let _ = drive.set_trashed(&file.id, true).await;
                return Err(DriveApiError::new(
                    "checksum_mismatch",
                    "远端 EPUB SHA-256 校验失败，已移入回收站待重试",
                ));
            }
            return Ok(EpubUploadResultDto {
                file,
                sha256: expected_hash.to_string(),
                size: expected_size,
                session_uri: None,
                remote_checksum_verified: true,
            });
        }
    }

    // Drive `sha256Checksum` is documented as "if available". When absent, do NOT misclassify as
    // failure: size + local streaming SHA-256 matched; mark remote_checksum_verified=false so caller
    // can re-verify when Drive later populates sha256Checksum.
    let _ = from_probe;
    Ok(EpubUploadResultDto {
        file,
        sha256: expected_hash.to_string(),
        size: expected_size,
        session_uri: None,
        remote_checksum_verified: false,
    })
}

enum ProbeResult {
    ResumeAt(u64),
    Completed(DriveFileDto),
    Expired,
}

async fn probe_resumable_offset(
    drive: &DriveClient,
    session_uri: &str,
    total_size: u64,
) -> Result<ProbeResult, DriveApiError> {
    let range = format!("bytes */{total_size}");
    let resp = drive
        .send_authed(|http, token| {
            http.put(session_uri)
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_LENGTH, "0")
                .header(reqwest::header::CONTENT_RANGE, &range)
                .timeout(Duration::from_secs(30))
        })
        .await;

    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            if status == 308 {
                let pos = parse_committed_range(r.headers()).map(|n| n + 1).unwrap_or(0);
                Ok(ProbeResult::ResumeAt(pos.min(total_size)))
            } else if status == 200 || status == 201 {
                let file: DriveFileDto = r
                    .json()
                    .await
                    .map_err(|_| DriveApiError::new("parse_error", "解析断点探针完成响应失败"))?;
                Ok(ProbeResult::Completed(file))
            } else {
                Ok(ProbeResult::Expired)
            }
        }
        Err(err) if matches!(err.status, Some(404 | 410)) => Ok(ProbeResult::Expired),
        Err(err) => Err(err),
    }
}

async fn initiate_resumable_session(
    drive: &DriveClient,
    file_name: &str,
    books_folder_id: &str,
    file_hash: &str,
    total_size: u64,
) -> Result<String, DriveApiError> {
    let mut app_props = HashMap::new();
    app_props.insert("tv_type".to_string(), "epub".to_string());
    app_props.insert("tv_file_hash".to_string(), file_hash.to_string());
    app_props.insert("tv_schema".to_string(), "2".to_string());

    let metadata = serde_json::json!({
        "name": file_name,
        "parents": [books_folder_id],
        "mimeType": "application/epub+zip",
        "appProperties": app_props,
    });

    let url = format!(
        "{}/upload/drive/v3/files?uploadType=resumable&fields={DRIVE_FILE_FIELDS}",
        drive.api_base()
    );
    let resp = drive
        .send_authed(|http, token| {
            http.post(&url)
                .bearer_auth(token)
                .header("X-Upload-Content-Type", "application/epub+zip")
                .header("X-Upload-Content-Length", total_size.to_string())
                .json(&metadata)
                .timeout(Duration::from_secs(30))
        })
        .await?;

    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            DriveApiError::new("missing_session_uri", "Google Drive 未返回 resumable Session URI")
        })?;
    validate_resumable_session_uri(location, drive.api_base())?;
    Ok(location.to_string())
}

async fn put_resumable_chunk(
    drive: &DriveClient,
    session_uri: &str,
    content_range: &str,
    chunk: &[u8],
) -> Result<reqwest::Response, DriveApiError> {
    let mut token = drive.oauth().get_access_token(false).await?;
    let mut refreshed_on_401 = false;
    let mut attempt: u32 = 0;

    loop {
        let resp = match drive
            .http()
            .put(session_uri)
            .bearer_auth(&token)
            .header(reqwest::header::CONTENT_TYPE, "application/epub+zip")
            .header(reqwest::header::CONTENT_RANGE, content_range)
            .body(chunk.to_vec())
            .timeout(Duration::from_secs(120))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                if attempt < drive.max_retries() {
                    attempt += 1;
                    sleep_backoff(drive.base_backoff_ms(), attempt, None).await;
                    continue;
                }
                return Err(DriveApiError::new(
                    "network_error",
                    format!("上传 EPUB 分块失败：{e}"),
                ));
            }
        };

        let status = resp.status().as_u16();
        if status == 401 && !refreshed_on_401 {
            refreshed_on_401 = true;
            token = drive.oauth().get_access_token(true).await?;
            continue;
        }
        if status == 308 || status == 200 || status == 201 {
            return Ok(resp);
        }

        let retry_after = parse_retry_after(resp.headers());
        let body = resp.text().await.unwrap_or_default();
        let reason = extract_google_reason(&body);
        if is_retryable(status, reason.as_deref()) && attempt < drive.max_retries() {
            attempt += 1;
            sleep_backoff(drive.base_backoff_ms(), attempt, retry_after).await;
            continue;
        }
        return Err(classify_drive_error(status, reason, &body));
    }
}

fn parse_committed_range(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers.get(reqwest::header::RANGE)?.to_str().ok()?;
    let range = raw.strip_prefix("bytes=")?;
    let (_, end_str) = range.split_once('-')?;
    end_str.trim().parse::<u64>().ok()
}

/// Resumable Range download to `.part` file + disk headroom check + strong SHA-256 verification.
pub async fn resumable_download_epub<F>(
    drive: &DriveClient,
    bridge: &dyn PlatformDriveBridge,
    file_hash: &str,
    drive_file_id: &str,
    temp_part_path: &Path,
    expected_size: u64,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<EpubDownloadResultDto, DriveApiError>
where
    F: FnMut(TransferProgressEvent) + Send,
{
    validate_file_hash(file_hash).map_err(|m| DriveApiError::new("invalid_hash", m))?;
    validate_drive_file_id(drive_file_id)?;

    if let Some(parent) = temp_part_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| DriveApiError::new("io_error", format!("创建下载临时目录失败：{e}")))?;
    }

    // Check existing `.part` file length for Range resume.
    let mut existing_len = match tokio::fs::metadata(temp_part_path).await {
        Ok(meta) if meta.is_file() => meta.len(),
        _ => 0,
    };
    if expected_size > 0 && existing_len > expected_size {
        let _ = tokio::fs::remove_file(temp_part_path).await;
        existing_len = 0;
    }

    // Pre-check disk space (`>= remaining * 1.2 + 50 MiB`); conservatively refuse if disk check fails.
    if expected_size > 0 {
        let remaining = expected_size.saturating_sub(existing_len);
        let needed = ((remaining as f64) * 1.2) as u64 + DISK_HEADROOM_BYTES;
        match bridge.available_disk_space(temp_part_path) {
            Ok(Some(avail)) => {
                if avail < needed {
                    return Err(DriveApiError::new(
                        "disk_full",
                        format!(
                            "本机磁盘剩余空间不足（需约 {} MB，剩余 {} MB）",
                            needed / (1024 * 1024),
                            avail / (1024 * 1024)
                        ),
                    ));
                }
            }
            Ok(None) | Err(_) => {
                return Err(DriveApiError::new(
                    "disk_full",
                    "无法查询本机可用磁盘空间，已保守暂停下载",
                ));
            }
        }
    }

    // If `.part` already has the full expected length, skip straight to SHA-256 verification.
    if expected_size == 0 || existing_len < expected_size {
        let url = format!("{}/drive/v3/files/{drive_file_id}?alt=media", drive.api_base());
        let mut resp = drive
            .send_authed(|http, token| {
                let mut req = http
                    .get(&url)
                    .bearer_auth(token)
                    .timeout(Duration::from_secs(300));
                if existing_len > 0 {
                    req = req.header(reqwest::header::RANGE, format!("bytes={existing_len}-"));
                }
                req
            })
            .await?;

        let status = resp.status().as_u16();
        let mut out_file = if status == 206 && existing_len > 0 {
            tokio::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(temp_part_path)
                .await
                .map_err(|e| DriveApiError::new("io_error", format!("打开断点文件失败：{e}")))?
        } else {
            existing_len = 0;
            tokio::fs::File::create(temp_part_path)
                .await
                .map_err(|e| DriveApiError::new("io_error", format!("创建临时下载文件失败：{e}")))?
        };

        let mut downloaded = existing_len;
        let total = if expected_size > 0 {
            expected_size
        } else {
            resp.content_length()
                .map(|cl| existing_len + cl)
                .unwrap_or(0)
        };

        on_progress(TransferProgressEvent {
            file_hash: file_hash.to_string(),
            direction: "download".to_string(),
            loaded_bytes: downloaded,
            total_bytes: total,
            session_uri: None,
        });

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| DriveApiError::new("network_error", format!("下载 EPUB 中断：{e}")))?
        {
            if cancel.load(Ordering::Relaxed) {
                let _ = out_file.flush().await;
                return Err(DriveApiError::new("cancelled", "下载已取消（已保留断点）"));
            }
            out_file
                .write_all(&chunk)
                .await
                .map_err(|e| DriveApiError::new("io_error", format!("写入临时文件失败：{e}")))?;
            downloaded += chunk.len() as u64;
            on_progress(TransferProgressEvent {
                file_hash: file_hash.to_string(),
                direction: "download".to_string(),
                loaded_bytes: downloaded,
                total_bytes: total,
                session_uri: None,
            });
        }
        out_file
            .flush()
            .await
            .map_err(|e| DriveApiError::new("io_error", format!("刷盘临时文件失败：{e}")))?;
    }

    // Strong end-to-end SHA-256 verification on local disk via spawn_blocking.
    let check_path = temp_part_path.to_string_lossy().to_string();
    let expected_hash = file_hash.to_string();
    let verified = tauri::async_runtime::spawn_blocking(move || {
        verify_edition_impl(&check_path, &expected_hash)
    })
    .await
    .map_err(|e| DriveApiError::new("io_error", format!("校验任务失败：{e}")))?
    .map_err(|e| DriveApiError::new("io_error", e))?;

    if !verified.ok {
        let _ = tokio::fs::remove_file(temp_part_path).await;
        return Err(DriveApiError::new(
            "checksum_mismatch",
            "下载的 EPUB 文件 SHA-256 校验失败，已清理损坏分片",
        ));
    }

    Ok(EpubDownloadResultDto {
        temp_path: temp_part_path.to_string_lossy().to_string(),
        size: verified.size,
        sha256: verified.sha256,
    })
}
