// Local OpenAI-compatible WAV transport. No redirects, proxies or remote hosts.
use reqwest::{Client, Url};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::Manager;

const MAX_WAV: usize = 16 * 1024 * 1024;
const CACHE_LIMIT: u64 = 256 * 1024 * 1024;
pub const OFFLINE: &str = "本机语音服务未连接，请在听书设置中启动服务。";

#[derive(Default)]
pub struct SpeechCache(Mutex<u64>);

#[derive(Deserialize)]
pub struct Profile {
    pub base: String,
    pub model: String,
    pub voice: String,
    #[serde(default)]
    pub revision: String,
}

fn endpoint(base: &str, path: &str) -> Result<Url, String> {
    let mut url =
        Url::parse(base.trim().trim_end_matches('/')).map_err(|_| "无效的本机语音地址")?;
    if !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("听书只允许本机回环地址，不能包含凭据、查询参数或片段。".into());
    }
    let prefix = url.path().trim_end_matches('/');
    if prefix.ends_with("/audio/speech") {
        return Err("请填写基础地址，去掉 /audio/speech。".into());
    }
    url.set_path(&format!("{prefix}/{path}"));
    Ok(url)
}

fn client() -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| "语音客户端初始化失败".to_string())
}

async fn read(request: reqwest::RequestBuilder, limit: usize) -> Result<Vec<u8>, String> {
    let mut response = request.send().await.map_err(|e| {
        if e.is_connect() {
            OFFLINE
        } else if e.is_timeout() {
            "语音服务响应超时"
        } else {
            "语音请求失败"
        }
    })?;
    if !response.status().is_success() {
        return Err(format!(
            "语音服务返回 HTTP {}，请检查接口、模型与音色。",
            response.status().as_u16()
        ));
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "语音数据接收中断")? {
        if data.len() + chunk.len() > limit {
            return Err("语音服务响应过大".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

#[tauri::command]
pub async fn speech_models(base: String) -> Result<Vec<String>, String> {
    let request = client()?
        .get(endpoint(&base, "models")?)
        .timeout(Duration::from_secs(4));
    let bytes = read(request, 1024 * 1024).await?;
    let data: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| "模型列表格式错误")?;
    let ids = data["data"]
        .as_array()
        .ok_or("未返回模型列表")?
        .iter()
        .filter_map(|m| {
            m["id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect();
    Ok(ids)
}

fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法读取缓存目录")?
        .join("local-speech-v1"))
}

fn trim(dir: &Path, limit: u64) -> Result<u64, String> {
    if !dir.exists() {
        return Ok(0);
    }
    let mut entries = Vec::new();
    let mut total = 0;
    for file in fs::read_dir(dir).map_err(|_| "无法打开听书缓存")? {
        let file = file.map_err(|_| "无法读取听书缓存")?;
        let path = file.path();
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if path.extension().is_some_and(|ext| ext == "wav")
            && stem.len() == 64
            && stem.bytes().all(|b| b.is_ascii_hexdigit())
        {
            let meta = fs::symlink_metadata(&path).map_err(|_| "无法读取缓存信息")?;
            if !meta.is_file() {
                continue;
            }
            total += meta.len();
            entries.push((meta.modified().ok(), meta.len(), path));
        }
    }
    entries.sort_unstable();
    for (_, size, path) in entries {
        if limit > 0 && total <= limit {
            break;
        }
        fs::remove_file(path).map_err(|_| "无法清理听书缓存")?;
        total -= size;
    }
    Ok(total)
}

#[tauri::command]
pub async fn speech_cache(
    app: tauri::AppHandle,
    cache: tauri::State<'_, SpeechCache>,
    clear: bool,
) -> Result<u64, String> {
    let mut generation = cache.0.lock().map_err(|_| "缓存忙")?;
    if clear {
        *generation += 1;
    }
    trim(&directory(&app)?, if clear { 0 } else { CACHE_LIMIT })
}

fn wav(data: &[u8]) -> bool {
    data.len() > 44
        && data.starts_with(b"RIFF")
        && &data[8..12] == b"WAVE"
        && u32::from_le_bytes(data[4..8].try_into().unwrap()) as usize + 8 == data.len()
}

pub async fn generate(
    dir: &Path,
    cache: &SpeechCache,
    profile: Profile,
    input: String,
    persist: bool,
) -> Result<Vec<u8>, String> {
    let url = endpoint(&profile.base, "audio/speech")?;
    if input.trim().is_empty()
        || input.chars().count() > 1000
        || [&profile.model, &profile.voice]
            .iter()
            .any(|v| v.trim().is_empty() || v.len() > 256)
    {
        return Err("请检查语音模型、音色和朗读文本。".into());
    }
    let body = serde_json::json!({"input":input,"model":profile.model,"voice":profile.voice,"response_format":"wav"});
    let hash = Sha256::digest(format!("{url}\n{}\n{body}", profile.revision).as_bytes());
    let path = dir.join(format!("{hash:x}.wav"));
    let generation = {
        let generation = cache.0.lock().map_err(|_| "缓存忙")?;
        if persist
            && fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= MAX_WAV as u64)
        {
            if let Ok(data) = fs::read(&path) {
                if wav(&data) {
                    return Ok(data);
                }
                let _ = fs::remove_file(&path);
            }
        }
        *generation
    };
    let bytes = read(client()?.post(url).json(&body), MAX_WAV).await?;
    if !wav(&bytes) {
        return Err("未返回完整的 WAV 音频，请检查语音服务。".into());
    }
    if persist {
        let current = cache.0.lock().map_err(|_| "缓存忙")?;
        if *current == generation && fs::create_dir_all(dir).is_ok() {
            // Cache failures must not prevent playback. Never write through a preexisting link.
            use std::io::Write;
            if let Ok(mut file) = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                if file.write_all(&bytes).is_err() {
                    let _ = fs::remove_file(&path);
                }
                let _ = trim(dir, CACHE_LIMIT);
            }
        }
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn speech_wav(
    app: tauri::AppHandle,
    cache: tauri::State<'_, SpeechCache>,
    profile: Profile,
    input: String,
    persist: bool,
) -> Result<tauri::ipc::Response, String> {
    generate(&directory(&app)?, &cache, profile, input, persist)
        .await
        .map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_loopback_without_credentials() {
        for addr in [
            "http://127.0.0.1:7861/v1/",
            "http://localhost:9000/v1",
            "http://[::1]:8001/v1",
        ] {
            assert_eq!(
                endpoint(addr, "audio/speech").unwrap().path(),
                "/v1/audio/speech"
            );
        }
        for addr in [
            "https://example.com",
            "http://localhost.example.com",
            "http://127.0.0.1@host",
            "http://user@localhost",
            "file:///tmp",
            "http://localhost?key",
            "http://localhost/v1/audio/speech",
        ] {
            assert!(endpoint(addr, "models").is_err());
        }
        assert!(!wav(b"RIFF"));
        assert!(!wav(&[0; 100]));
    }

    #[test]
    fn eviction_leaves_unrelated_files() {
        let dir = std::env::temp_dir().join(format!("speech-cache-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        for file in ["a".repeat(64), "b".repeat(64), "unrelated".into()] {
            fs::write(dir.join(format!("{file}.wav")), b"123").unwrap();
        }
        assert_eq!(trim(&dir, 3).unwrap(), 3);
        assert_eq!(trim(&dir, 0).unwrap(), 0);
        assert!(dir.join("unrelated.wav").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
