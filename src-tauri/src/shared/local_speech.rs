// OpenAI-compatible TTS transport: loopback HTTP/HTTPS and public remote HTTPS only.
// No redirects, no credentials in URLs, no secrets persisted in cache keys.
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    net::{Ipv4Addr, Ipv6Addr},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::Manager;
use url::Host;

const MAX_AUDIO: usize = 16 * 1024 * 1024;
const CACHE_LIMIT: u64 = 256 * 1024 * 1024;
const MAX_PCM_SECONDS: u64 = 300;
pub const OFFLINE: &str = "语音服务未连接，请确认服务已启动或检查网络。";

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

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct SpeechVoice {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
}

fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("localhost" | "127.0.0.1" | "[::1]"))
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    matches!(octets[0], 0 | 10 | 127)
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        || (octets[0] == 169 && octets[1] == 254)
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 2)
        || (octets[0] == 198 && matches!(octets[1], 18 | 19))
        || (octets[0] == 198 && octets[1] == 51 && octets[2] == 100)
        || (octets[0] == 203 && octets[1] == 0 && octets[2] == 113)
        || octets[0] >= 224
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    let segments = ip.segments();
    if segments[0] == 0
        && segments[1] == 0
        && segments[2] == 0
        && segments[3] == 0
        && segments[4] == 0
        && segments[5] == 0xffff
    {
        let mapped = Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            segments[6] as u8,
            (segments[7] >> 8) as u8,
            segments[7] as u8,
        );
        return is_forbidden_ipv4(mapped);
    }
    (segments[0] & 0xfe00) == 0xfc00 || (segments[0] & 0xffc0) == 0xfe80
}

fn validate_remote_host(url: &Url) -> Result<(), String> {
    match url.host() {
        Some(Host::Ipv4(ip)) if is_forbidden_ipv4(ip) => {
            Err("云端服务请使用公网 https:// 地址，不能指向私网或链路本地地址。".into())
        }
        Some(Host::Ipv6(ip)) if is_forbidden_ipv6(ip) => {
            Err("云端服务请使用公网 https:// 地址，不能指向私网或链路本地地址。".into())
        }
        Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) => Ok(()),
        Some(Host::Domain(name)) => {
            let lowered = name.trim_end_matches('.').to_ascii_lowercase();
            if lowered == "localhost"
                || lowered.ends_with(".localhost")
                || lowered == "metadata"
                || lowered == "metadata.google.internal"
                || lowered == "instance-data"
                || lowered.ends_with(".internal")
                || !lowered.contains('.')
            {
                Err("云端服务请使用公网 https:// 地址，不能指向本机或元数据地址。".into())
            } else {
                Ok(())
            }
        }
        None => Err("无效的语音服务地址。".into()),
    }
}

pub fn endpoint(base: &str, path: &str) -> Result<(Url, bool), String> {
    let mut url =
        Url::parse(base.trim().trim_end_matches('/')).map_err(|_| "无效的语音服务地址。")?;
    let loopback = is_loopback_host(url.host_str());
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("地址格式不支持，不能包含凭据、查询参数或片段。".into());
    }
    if !loopback {
        if url.scheme() != "https" {
            return Err("云端服务请使用 https:// 加密地址。".into());
        }
        validate_remote_host(&url)?;
    }
    let prefix = url.path().trim_end_matches('/');
    if prefix.ends_with("/audio/speech") {
        return Err("请填写基础地址，去掉 /audio/speech。".into());
    }
    url.set_path(&format!("{prefix}/{path}"));
    Ok((url, loopback))
}

/// Canonical base URL used for API key service binding.
pub fn canonical_base(base: &str) -> Result<String, String> {
    let (mut url, _) = endpoint(base, "audio/speech")?;
    let prefix = url
        .path()
        .trim_end_matches("/audio/speech")
        .trim_end_matches('/')
        .to_string();
    url.set_path(if prefix.is_empty() { "/" } else { &prefix });
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn origin_path(base: &str, path: &str) -> Result<(Url, bool), String> {
    let (mut url, loopback) = endpoint(base, "models")?;
    url.set_path(path);
    Ok((url, loopback))
}

fn client(loopback: bool) -> Result<Client, String> {
    let mut builder = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(120));
    if loopback {
        // Local services must never be routed through a system HTTP proxy.
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|_| "语音客户端初始化失败".to_string())
}

fn attach_auth(request: reqwest::RequestBuilder, api_key: Option<&str>) -> reqwest::RequestBuilder {
    match api_key.map(str::trim).filter(|key| !key.is_empty()) {
        Some(key) => request.bearer_auth(key),
        None => request,
    }
}

struct RawResponse {
    bytes: Vec<u8>,
    content_type: Option<String>,
}

async fn read_raw(request: reqwest::RequestBuilder, limit: usize) -> Result<RawResponse, String> {
    let mut response = request.send().await.map_err(|e| {
        if e.is_connect() {
            OFFLINE
        } else if e.is_timeout() {
            "语音服务响应超时"
        } else {
            "语音请求失败"
        }
    })?;
    let status = response.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(format!(
            "认证失败（HTTP {}），请检查 API Key。",
            status.as_u16()
        ));
    }
    if !status.is_success() {
        let hint = match status.as_u16() {
            400 | 422 => "请检查模型、音色或参数。",
            404 => "请检查接口地址与音色。",
            _ => "请检查接口、模型与音色。",
        };
        return Err(format!("语音服务返回 HTTP {}，{}", status.as_u16(), hint));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_ascii_lowercase());
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "语音数据接收中断")? {
        if data.len() + chunk.len() > limit {
            return Err("语音服务响应过大".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(RawResponse {
        bytes: data,
        content_type,
    })
}

pub async fn speech_models(base: &str, api_key: Option<&str>) -> Result<Vec<String>, String> {
    let (url, loopback) = endpoint(base, "models")?;
    let request = attach_auth(
        client(loopback)?
            .get(url)
            .timeout(Duration::from_secs(if loopback { 4 } else { 10 })),
        api_key,
    );
    let response = read_raw(request, 2 * 1024 * 1024).await?;
    let data: serde_json::Value =
        serde_json::from_slice(&response.bytes).map_err(|_| "模型列表格式错误")?;
    let ids = data["data"]
        .as_array()
        .ok_or("未返回模型列表")?
        .iter()
        .filter_map(|model| {
            model["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        })
        .collect();
    Ok(ids)
}

fn parse_voice_array(items: &[serde_json::Value]) -> Vec<SpeechVoice> {
    let mut out = Vec::new();
    for item in items {
        if let Some(id) = item.as_str().map(str::trim).filter(|id| !id.is_empty()) {
            out.push(SpeechVoice {
                id: id.to_owned(),
                label: id.to_owned(),
                lang: None,
            });
            continue;
        }
        let id = item["id"]
            .as_str()
            .or_else(|| item["voice"].as_str())
            .or_else(|| item["voice_id"].as_str())
            .or_else(|| item["name"].as_str())
            .map(str::trim)
            .filter(|id| !id.is_empty());
        if let Some(id) = id {
            let label = item["label"]
                .as_str()
                .or_else(|| item["display_name"].as_str())
                .or_else(|| item["title"].as_str())
                .or_else(|| item["name"].as_str())
                .map(str::trim)
                .filter(|label| !label.is_empty())
                .unwrap_or(id);
            let lang = item["lang"]
                .as_str()
                .or_else(|| item["language"].as_str())
                .or_else(|| item["locale"].as_str())
                .map(str::trim)
                .filter(|lang| !lang.is_empty())
                .map(str::to_owned);
            out.push(SpeechVoice {
                id: id.to_owned(),
                label: label.to_owned(),
                lang,
            });
        }
    }
    out
}

fn dedup_voices(voices: Vec<SpeechVoice>) -> Vec<SpeechVoice> {
    let mut seen = std::collections::HashSet::new();
    voices
        .into_iter()
        .filter(|voice| seen.insert(voice.id.clone()))
        .collect()
}

pub fn parse_voices_json(data: &serde_json::Value) -> Vec<SpeechVoice> {
    if let Some(array) = data.as_array() {
        return dedup_voices(parse_voice_array(array));
    }
    for key in ["voices", "data", "items"] {
        if let Some(array) = data[key].as_array() {
            let parsed = dedup_voices(parse_voice_array(array));
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }
    Vec::new()
}

pub async fn speech_voices(base: &str, api_key: Option<&str>) -> Result<Vec<SpeechVoice>, String> {
    let (v1, loopback) = endpoint(base, "audio/voices")?;
    let (v2, _) = endpoint(base, "voices")?;
    let mut candidates = vec![v1, v2];
    if loopback {
        if let Ok((health, _)) = origin_path(base, "/healthz") {
            candidates.push(health);
        }
    }
    let http = client(loopback)?;
    let timeout = Duration::from_secs(if loopback { 4 } else { 8 });
    for url in candidates {
        let request = attach_auth(http.get(url).timeout(timeout), api_key);
        let Ok(response) = read_raw(request, 2 * 1024 * 1024).await else {
            continue;
        };
        if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&response.bytes) {
            let voices = parse_voices_json(&json);
            if !voices.is_empty() {
                return Ok(voices);
            }
        }
    }
    // Services without a voice catalogue degrade to manual entry.
    Ok(Vec::new())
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
        let ext_ok = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| matches!(ext, "wav" | "audio"));
        if ext_ok && stem.len() == 64 && stem.bytes().all(|b| b.is_ascii_hexdigit()) {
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

fn mp3(data: &[u8]) -> bool {
    data.starts_with(b"ID3") || (data.len() >= 2 && data[0] == 0xFF && (data[1] & 0xE0) == 0xE0)
}

fn ogg(data: &[u8]) -> bool {
    data.starts_with(b"OggS")
}

fn flac(data: &[u8]) -> bool {
    data.starts_with(b"fLaC")
}

fn mp4(data: &[u8]) -> bool {
    data.len() >= 8 && &data[4..8] == b"ftyp"
}

fn supported_audio(data: &[u8]) -> bool {
    wav(data) || (data.len() >= 128 && (mp3(data) || ogg(data) || flac(data) || mp4(data)))
}

/// Wrap headerless PCM16LE audio into a playable WAV container.
pub fn wrap_pcm_wav(pcm: &[u8], sample_rate: u32, channels: u16, bits: u16) -> Vec<u8> {
    let bytes_per_sample = (bits / 8).max(1) as usize;
    let block_align = (channels.max(1) as usize * bytes_per_sample) as u16;
    let usable = pcm.len() - (pcm.len() % block_align.max(1) as usize);
    let data = &pcm[..usable];
    let mut out = Vec::with_capacity(44 + data.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data.len()) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.max(1).to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    let byte_rate = sample_rate * block_align as u32;
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(data);
    out
}

fn header_param(content_type: &str, names: &[&str]) -> Option<u32> {
    for part in content_type.split(';').skip(1) {
        let mut pair = part.splitn(2, '=');
        let key = pair.next()?.trim().to_ascii_lowercase();
        let value = pair.next()?.trim().trim_matches('"');
        if names.iter().any(|name| key == *name) {
            if let Ok(parsed) = value.parse::<u32>() {
                return Some(parsed);
            }
        }
    }
    None
}

/// Only explicit PCM/L16/RAW content types are wrapped, and only PCM16LE is supported.
fn pcm_format(content_type: Option<&str>) -> Option<(u32, u16)> {
    let ct = content_type?.to_ascii_lowercase();
    if !(ct.contains("pcm") || ct.contains("l16") || ct.contains("raw")) {
        return None;
    }
    let bits = header_param(&ct, &["bits", "bit-depth"]).unwrap_or(16);
    if bits != 16 {
        return None;
    }
    let channels = header_param(&ct, &["channels", "channel"]).unwrap_or(1);
    if !(1..=2).contains(&channels) {
        return None;
    }
    let rate = header_param(&ct, &["rate", "sample-rate", "samplerate"]).unwrap_or(24000);
    if !(8000..=192000).contains(&rate) {
        return None;
    }
    Some((rate, channels as u16))
}

/// Accept WAV, MP3, OGG, FLAC, MP4/M4A, and explicitly typed PCM16 (wrapped as WAV).
pub fn normalize_audio(bytes: &[u8], content_type: Option<&str>) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Err("语音服务未返回音频数据。".into());
    }
    if wav(bytes) || supported_audio(bytes) {
        return Ok(bytes.to_vec());
    }
    if let Some((rate, channels)) = pcm_format(content_type) {
        let frame_bytes = channels as usize * 2;
        if bytes.len() < frame_bytes || bytes.len() % frame_bytes != 0 {
            return Err("PCM 音频长度与格式不匹配。".into());
        }
        let frames = (bytes.len() / frame_bytes) as u64;
        if frames > rate as u64 * MAX_PCM_SECONDS {
            return Err("PCM 音频时长超出限制。".into());
        }
        return Ok(wrap_pcm_wav(bytes, rate, channels, 16));
    }
    Err("未返回有效的音频数据，请检查语音服务。".into())
}

pub fn cache_key(url: &Url, revision: &str, body: &serde_json::Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("{url}\n{revision}\n{body}").as_bytes())
    )
}

#[allow(clippy::too_many_arguments)]
pub async fn generate(
    dir: &Path,
    cache: &SpeechCache,
    profile: Profile,
    input: String,
    persist: bool,
    api_key: Option<&str>,
) -> Result<Vec<u8>, String> {
    let (url, loopback) = endpoint(&profile.base, "audio/speech")?;
    if input.trim().is_empty()
        || input.chars().count() > 1000
        || [&profile.model, &profile.voice]
            .iter()
            .any(|value| value.trim().is_empty() || value.len() > 256)
    {
        return Err("请检查语音模型、音色和朗读文本。".into());
    }
    let body = serde_json::json!({
        "input": input,
        "model": profile.model,
        "voice": profile.voice,
        "response_format": "wav"
    });
    // Never include api_key in the cache key or on-disk filename.
    let hash = cache_key(&url, &profile.revision, &body);
    let path = dir.join(format!("{hash}.wav"));
    let generation = {
        let generation = cache.0.lock().map_err(|_| "缓存忙")?;
        if persist
            && fs::symlink_metadata(&path)
                .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_AUDIO as u64)
        {
            if let Ok(data) = fs::read(&path) {
                if supported_audio(&data) {
                    return Ok(data);
                }
                let _ = fs::remove_file(&path);
            }
        }
        *generation
    };
    let req = attach_auth(client(loopback)?.post(url).json(&body), api_key);
    let response = read_raw(req, MAX_AUDIO).await?;
    let bytes = normalize_audio(&response.bytes, response.content_type.as_deref())?;
    if bytes.len() > MAX_AUDIO {
        return Err("语音服务响应过大".into());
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

pub async fn synthesize_wav(
    app: &tauri::AppHandle,
    cache: &SpeechCache,
    profile: Profile,
    input: String,
    persist: bool,
    api_key: Option<&str>,
) -> Result<tauri::ipc::Response, String> {
    generate(&directory(app)?, cache, profile, input, persist, api_key)
        .await
        .map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_loopback_and_public_https_endpoints() {
        for addr in [
            "http://127.0.0.1:7861/v1/",
            "http://localhost:9000/v1",
            "http://[::1]:8001/v1",
            "https://api.openai.com/v1",
            "https://tts.example.com/custom/v1/",
            "https://8.8.8.8/v1",
        ] {
            let (url, loopback) = endpoint(addr, "audio/speech").unwrap();
            assert!(url.path().ends_with("/audio/speech"));
            let local =
                addr.contains("127.0.0.1") || addr.contains("localhost") || addr.contains("[::1]");
            assert_eq!(loopback, local);
        }
        for addr in [
            "http://api.openai.com/v1",
            "http://localhost.example.com/v1",
            "http://127.0.0.1@host",
            "http://user@localhost",
            "https://127.0.0.1@host",
            "file:///tmp",
            "http://localhost?key",
            "http://localhost/v1/audio/speech",
            "https://example.com/v1?x=1",
            // SSRF protections: private, link-local, metadata and local domains.
            "https://10.0.0.1/v1",
            "https://172.16.0.1/v1",
            "https://192.168.1.10/v1",
            "https://169.254.169.254/latest",
            "https://100.64.0.1/v1",
            "https://0.0.0.0/v1",
            "https://224.0.0.1/v1",
            "https://[fc00::1]/v1",
            "https://[fe80::1]/v1",
            "https://[::ffff:192.168.1.1]/v1",
            "https://localhost./v1",
            "https://metadata.google.internal/computeMetadata/v1",
            "https://instance-data/latest",
            "https://tts/v1",
        ] {
            assert!(endpoint(addr, "models").is_err(), "should reject {addr}");
        }
        let loopback_ipv6 = endpoint("https://[::1]:9000/v1", "models");
        assert!(loopback_ipv6.is_ok());
        assert!(!wav(b"RIFF"));
        assert!(!wav(&[0; 100]));
    }

    #[test]
    fn parses_voice_lists_from_common_endpoint_shapes() {
        let strings = parse_voices_json(&serde_json::json!(["soft", "grimm"]));
        assert_eq!(strings.len(), 2);
        assert_eq!(strings[0].id, "soft");
        assert_eq!(strings[1].label, "grimm");

        let health =
            parse_voices_json(&serde_json::json!({"ok": true, "voices": ["soft", "story"]}));
        assert_eq!(health.len(), 2);
        assert_eq!(health[1].id, "story");

        let list = parse_voices_json(&serde_json::json!({
            "voices": [
                {"id": "grimm", "name": "格林", "lang": "zh"},
                {"voice_id": "nova", "label": "Nova", "language": "en-US"},
                {"id": "grimm", "name": "dup"},
                {"unrelated": true}
            ]
        }));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].label, "格林");
        assert_eq!(list[1].id, "nova");
        assert_eq!(list[1].lang.as_deref(), Some("en-US"));

        let openai = parse_voices_json(&serde_json::json!({"data": [{"id": "alloy"}]}));
        assert_eq!(openai.len(), 1);
        assert_eq!(openai[0].id, "alloy");
        assert!(parse_voices_json(&serde_json::json!({"ok": true})).is_empty());
    }

    #[test]
    fn accepts_wav_mp3_and_only_explicitly_typed_pcm16() {
        let wav_bytes = wrap_pcm_wav(&[0u8; 8], 24000, 1, 16);
        assert!(wav(&wav_bytes));
        assert_eq!(normalize_audio(&wav_bytes, None).unwrap(), wav_bytes);

        let mut mp3 = vec![0u8; 200];
        mp3[0] = 0xFF;
        mp3[1] = 0xFB;
        assert_eq!(normalize_audio(&mp3, Some("audio/mpeg")).unwrap(), mp3);

        let pcm = vec![0u8; 8];
        let wrapped = normalize_audio(&pcm, Some("audio/pcm; rate=16000; channels=1")).unwrap();
        assert!(wav(&wrapped));
        assert_eq!(
            u32::from_le_bytes(wrapped[24..28].try_into().unwrap()),
            16000
        );
        assert_eq!(wrapped.len(), 44 + 8);
        let l16 = normalize_audio(&pcm, Some("audio/L16; rate=24000; channels=2")).unwrap();
        assert_eq!(l16.len(), 44 + 8);

        // Missing or ambiguous Content-Type must not be treated as raw PCM.
        assert!(normalize_audio(&pcm, None).is_err());
        assert!(normalize_audio(&pcm, Some("application/octet-stream")).is_err());
        assert!(normalize_audio(&pcm, Some("audio/pcm; bits=24")).is_err());
        assert!(normalize_audio(&pcm, Some("audio/pcm; channels=3")).is_err());
        assert!(normalize_audio(&pcm, Some("audio/pcm; rate=4000")).is_err());
        // Stereo PCM16 requires 4-byte frames.
        assert!(normalize_audio(&vec![0u8; 6], Some("audio/pcm; channels=2")).is_err());
        // PCM duration ceiling: 300 seconds at 8 kHz mono PCM16 = 4.8 MB.
        let too_long = vec![0u8; 8000 * 2 * (MAX_PCM_SECONDS as usize + 1)];
        assert!(normalize_audio(&too_long, Some("audio/pcm; rate=8000")).is_err());

        assert!(normalize_audio(b"{}", Some("application/json")).is_err());
        assert!(normalize_audio(b"<html>error</html>", Some("text/html")).is_err());
        assert!(normalize_audio(b"", None).is_err());
    }

    #[test]
    fn cache_key_ignores_api_key_and_tracks_voice_revision() {
        let (url, _) = endpoint("https://tts.example.com/v1", "audio/speech").unwrap();
        let body =
            serde_json::json!({"input":" hi ","model":"m","voice":"v","response_format":"wav"});
        let first = cache_key(&url, "fingerprint-a", &body);
        assert_eq!(first, cache_key(&url, "fingerprint-a", &body));
        assert_ne!(first, cache_key(&url, "fingerprint-b", &body));
        assert_eq!(first.len(), 64);
    }

    #[test]
    fn eviction_leaves_unrelated_files() {
        let dir = std::env::temp_dir().join(format!("speech-cache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for file in ["a".repeat(64), "b".repeat(64), "unrelated".into()] {
            fs::write(dir.join(format!("{file}.wav")), b"123").unwrap();
        }
        assert_eq!(trim(&dir, 3).unwrap(), 3);
        assert_eq!(trim(&dir, 0).unwrap(), 0);
        assert!(dir.join("unrelated.wav").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
