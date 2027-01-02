use crate::local_speech::{speech_models, OFFLINE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

const BASE: &str = "http://127.0.0.1:7861/v1";
const MAX_IMPORT_BYTES: u64 = 30 * 1024 * 1024;
const SOFT_REF_TEXT: &str = "五只胡萝卜，六只胡萝卜，七只胡萝卜。";
const MODEL_DIR_NAME: &str = "Fun-CosyVoice3-0.5B-2512-8bit";
const TOKENIZER_FOLDER: &str = "models--mlx-community--S3TokenizerV3";

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct CosyDownloadState {
    pub status: String, // idle | downloading | paused | error | ready
    pub done: u64,
    pub total: u64,
    pub percent: u8,
    pub phase: String,
    pub error: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CosyVoiceInfo {
    pub id: String,
    pub name: String,
    pub mode: String,
    pub source: String,
    pub ref_path: String,
    pub ref_text: String,
    pub tempo: f64,
    pub fingerprint: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CosySkippedVoice {
    pub id: String,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct CosyStatus {
    pub supported: bool,
    pub ready: bool,
    pub model_dir: Option<String>,
    pub project_dir: Option<String>,
    pub voices: Vec<CosyVoiceInfo>,
    pub skipped: Vec<CosySkippedVoice>,
    pub download: CosyDownloadState,
}

#[derive(Serialize, Clone, Debug)]
pub struct CosyImportResult {
    pub status: CosyStatus,
    pub voice_id: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ReferencePick {
    pub path: String,
    pub name: String,
    pub size: u64,
}

#[derive(Serialize, Deserialize, Default)]
struct StoredConfig {
    #[serde(default)]
    model_dir: Option<PathBuf>,
    #[serde(default)]
    project_dir: Option<PathBuf>,
    #[serde(default)]
    cleared: bool,
}

#[derive(Deserialize)]
struct LegacyProject {
    root: PathBuf,
}

#[derive(Deserialize)]
struct VoiceJson {
    #[serde(default)]
    voice: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(rename = "ref", default)]
    ref_file: Option<String>,
    #[serde(default)]
    ref_text: Option<String>,
    #[serde(default)]
    tempo: Option<f64>,
}

#[derive(Deserialize)]
struct ManifestFile {
    path: String,
    size: u64,
    sha256: String,
}

#[derive(Deserialize)]
struct ManifestRepo {
    repo: String,
    revision: String,
    #[serde(default)]
    dir: String,
    files: Vec<ManifestFile>,
}

#[derive(Deserialize)]
struct CosyManifest {
    model: ManifestRepo,
    tokenizer: ManifestRepo,
}

pub struct Cosy {
    child: Mutex<Option<Child>>,
    download: Arc<Mutex<CosyDownloadState>>,
    cancel_download: Arc<AtomicBool>,
}

impl Default for Cosy {
    fn default() -> Self {
        Self {
            child: Mutex::new(None),
            download: Arc::new(Mutex::new(CosyDownloadState {
                status: "idle".into(),
                ..Default::default()
            })),
            cancel_download: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl Cosy {
    pub fn shutdown(&self) {
        self.cancel_download.store(true, Ordering::SeqCst);
        if let Ok(mut slot) = self.child.lock() {
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl Drop for Cosy {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn is_supported_arch() -> bool {
    cfg!(target_arch = "aarch64")
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .home_dir()
        .map_err(|_| "无法定位配置目录")?
        .join("Library/Preferences")
        .join(format!("{}.cosyvoice-model.json", app.config().identifier)))
}

fn legacy_config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().home_dir().ok().map(|home| {
        home.join("Library/Preferences")
            .join(format!("{}.cosyvoice.json", app.config().identifier))
    })
}

fn load_config(app: &AppHandle) -> StoredConfig {
    // Legacy ownership of the model path is only read here; never written back.
    config_path(app)
        .ok()
        .and_then(|path| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_config(app: &AppHandle, cfg: &StoredConfig) -> Result<(), String> {
    let file = config_path(app)?;
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建设置目录")?;
    }
    fs::write(
        file,
        serde_json::to_vec_pretty(cfg).map_err(|_| "无法序列化配置")?,
    )
    .map_err(|_| "无法保存模型设置".to_string())
}

fn tts_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法定位应用数据目录")?
        .join("tts");
    fs::create_dir_all(&dir).map_err(|_| "无法创建听书数据目录")?;
    Ok(dir)
}

fn default_model_dir(app: &AppHandle) -> Option<PathBuf> {
    tts_data_dir(app)
        .ok()
        .map(|dir| dir.join("models").join(MODEL_DIR_NAME))
}

fn resource_tts_path(app: &AppHandle, rel: &str) -> Option<PathBuf> {
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../resources/tts")
        .join(rel);
    if cfg!(debug_assertions) && dev.exists() {
        return Some(dev);
    }
    let bundled = app.path().resource_dir().ok()?.join("tts").join(rel);
    if bundled.exists() {
        Some(bundled)
    } else if dev.exists() {
        Some(dev)
    } else {
        None
    }
}

pub fn is_valid_model_dir(dir: &Path) -> bool {
    dir.is_dir() && dir.join("config.json").is_file() && dir.join("model.safetensors").is_file()
}

pub fn is_project_root(dir: &Path) -> bool {
    dir.is_dir()
        && dir.join(".venv/bin/python").is_file()
        && (dir.join("runtime").is_dir()
            || dir.join("outputs/try-soft-voice.py").is_file()
            || dir.join("outputs/voice_server.py").is_file())
}

fn find_hf_snapshot(hub_dir: &Path, repo_folder: &str) -> Option<PathBuf> {
    let snapshots = hub_dir.join(repo_folder).join("snapshots");
    let mut entries: Vec<PathBuf> = fs::read_dir(snapshots)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| is_valid_model_dir(path))
        .collect();
    entries.sort();
    entries.pop()
}

fn model_dir_in_or_below(root: &Path) -> Option<PathBuf> {
    if is_valid_model_dir(root) {
        return Some(root.to_path_buf());
    }
    let nested = root.join(MODEL_DIR_NAME);
    if is_valid_model_dir(&nested) {
        return Some(nested);
    }
    None
}

fn resolve_model_dir(app: &AppHandle) -> Option<PathBuf> {
    let cfg = load_config(app);
    if let Some(dir) = cfg.model_dir {
        if is_valid_model_dir(&dir) {
            return Some(dir);
        }
    }
    if cfg.cleared {
        return None;
    }
    if let Some(dir) = default_model_dir(app) {
        if is_valid_model_dir(&dir) {
            return Some(dir);
        }
    }
    if let Ok(home) = app.path().home_dir() {
        let lmstudio = home
            .join(".lmstudio/models/mlx-community")
            .join(MODEL_DIR_NAME);
        if is_valid_model_dir(&lmstudio) {
            return Some(lmstudio);
        }
        let hf_hub = home.join(".cache/huggingface/hub");
        if let Some(snapshot) =
            find_hf_snapshot(&hf_hub, &format!("models--mlx-community--{MODEL_DIR_NAME}"))
        {
            return Some(snapshot);
        }
    }
    None
}

fn legacy_project_root(app: &AppHandle) -> Option<PathBuf> {
    let path = legacy_config_path(app)?;
    let bytes = fs::read(path).ok()?;
    let saved: LegacyProject = serde_json::from_slice(&bytes).ok()?;
    is_project_root(&saved.root).then_some(saved.root)
}

fn resolve_project_dir(app: &AppHandle) -> Option<PathBuf> {
    let cfg = load_config(app);
    if let Some(dir) = cfg.project_dir.clone() {
        if is_project_root(&dir) {
            return Some(dir);
        }
    }
    if let Some(dir) = legacy_project_root(app) {
        return Some(dir);
    }
    if let Ok(root) = std::env::var("TAURIVIEW_MLX_PROJECT") {
        let path = PathBuf::from(root);
        if is_project_root(&path) {
            return Some(path);
        }
    }
    if let Ok(home) = app.path().home_dir() {
        for rel in [
            "Documents/workbench/Projects/mlx-audio-plus",
            "Projects/mlx-audio-plus",
        ] {
            let path = home.join(rel);
            if is_project_root(&path) {
                return Some(path);
            }
        }
    }
    None
}

fn find_python(app: &AppHandle, project_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("TAURIVIEW_COSY_PYTHON") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    if let Some(root) = project_dir {
        let path = root.join(".venv/bin/python");
        if path.is_file() {
            return Some(path);
        }
    }
    if let Ok(dir) = tts_data_dir(app) {
        let path = dir.join("runtime/bin/python");
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

fn find_tokenizer_cache(app: &AppHandle, project_dir: Option<&Path>) -> Option<PathBuf> {
    if let Ok(data) = tts_data_dir(app) {
        let managed = data.join("hf");
        if managed.join("hub").join(TOKENIZER_FOLDER).is_dir() {
            return Some(managed);
        }
    }
    if let Some(root) = project_dir {
        let legacy_hf = root.join("runtime/soft-voice/hf");
        if legacy_hf.join("hub").join(TOKENIZER_FOLDER).is_dir() {
            return Some(legacy_hf);
        }
    }
    if let Ok(home) = app.path().home_dir() {
        let hf = home.join(".cache/huggingface");
        if hf.join("hub").join(TOKENIZER_FOLDER).is_dir() {
            return Some(hf);
        }
    }
    None
}

fn hash_file(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(_) => return None,
        }
    }
    Some(format!("{:x}", hasher.finalize()))
}

fn file_fingerprint(ref_path: &Path, ref_text: &str, tempo: f64) -> String {
    let content = hash_file(ref_path).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    hasher.update(b"\n");
    hasher.update(ref_text.as_bytes());
    hasher.update(format!("\n{tempo:.5}").as_bytes());
    format!("{:x}", hasher.finalize())[..16].to_owned()
}

fn is_explicit_reference_wav(file_name: &str) -> bool {
    let lower = file_name.to_lowercase();
    if !lower.ends_with(".wav") {
        return false;
    }
    lower == "reference.wav" || lower == "zero_shot_prompt.wav" || file_name.contains("参考")
}

fn is_ignored_dir(name: &str) -> bool {
    let lower = name.to_lowercase();
    name.starts_with('.')
        || matches!(
            lower.as_str(),
            "output" | "outputs" | "test" | "tests" | "samples" | "tmp"
        )
}

fn friendly_voice_name(id: &str, explicit: Option<&str>) -> String {
    if let Some(name) = explicit.map(str::trim).filter(|name| !name.is_empty()) {
        return name.to_owned();
    }
    match id {
        "soft" => "轻声女声 · soft".into(),
        "grimm" => "格林童话 · 温柔女声 (grimm)".into(),
        "serena" => "温柔女声 · Serena".into(),
        "uncle_fu" => "沉稳男声 · 福叔".into(),
        "fairy" => "童话女声 · Fairy".into(),
        other => other.to_owned(),
    }
}

fn voice_mode(ref_text: &str, tempo: f64) -> String {
    if ref_text.is_empty() {
        "Cross-Lingual".to_owned()
    } else if (tempo - 1.0).abs() > 0.01 {
        format!("Zero-Shot · {tempo:.2}× 原调")
    } else {
        "Zero-Shot".to_owned()
    }
}

fn safe_tempo(value: Option<f64>) -> f64 {
    match value {
        Some(tempo) if tempo.is_finite() && (0.25..=4.0).contains(&tempo) => tempo,
        _ => 1.0,
    }
}

pub fn scan_voice_dir(
    root: &Path,
    source_prefix: &str,
    voices: &mut HashMap<String, CosyVoiceInfo>,
    skipped: &mut Vec<CosySkippedVoice>,
) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    dirs.sort();
    for dir in dirs {
        let dir_name = dir
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .trim();
        if dir_name.is_empty() || is_ignored_dir(dir_name) {
            continue;
        }
        let manifest_path = dir.join("voice.json");
        if manifest_path.is_file() {
            let Ok(bytes) = fs::read(&manifest_path) else {
                skipped.push(CosySkippedVoice {
                    id: dir_name.to_owned(),
                    reason: "无法读取 voice.json".into(),
                });
                continue;
            };
            let Ok(parsed) = serde_json::from_slice::<VoiceJson>(&bytes) else {
                skipped.push(CosySkippedVoice {
                    id: dir_name.to_owned(),
                    reason: "voice.json 格式无效".into(),
                });
                continue;
            };
            let id = parsed
                .voice
                .or(parsed.id)
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| dir_name.to_owned());
            let ref_rel = parsed
                .ref_file
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "reference.wav".to_owned());
            let ref_path = if Path::new(&ref_rel).is_absolute() {
                PathBuf::from(&ref_rel)
            } else {
                dir.join(&ref_rel)
            };
            if !ref_path.is_file() {
                skipped.push(CosySkippedVoice {
                    id,
                    reason: "参考音频缺失，已自动跳过".into(),
                });
                continue;
            }
            if hash_file(&ref_path).is_none() {
                skipped.push(CosySkippedVoice {
                    id,
                    reason: "参考音频不可读，已自动跳过".into(),
                });
                continue;
            }
            let ref_text = parsed.ref_text.unwrap_or_default().trim().to_owned();
            let tempo = safe_tempo(parsed.tempo);
            let fingerprint = file_fingerprint(&ref_path, &ref_text, tempo);
            voices.insert(
                id.clone(),
                CosyVoiceInfo {
                    name: friendly_voice_name(&id, parsed.name.as_deref()),
                    id,
                    mode: voice_mode(&ref_text, tempo),
                    source: format!("{source_prefix}/{dir_name}/voice.json"),
                    ref_path: ref_path.to_string_lossy().into_owned(),
                    ref_text,
                    tempo,
                    fingerprint,
                },
            );
            continue;
        }

        // Legacy folders without voice.json: only explicit reference names,
        // never test outputs such as 月光.wav or 小松鼠-1.15x.wav.
        let Ok(files) = fs::read_dir(&dir) else {
            continue;
        };
        let mut refs: Vec<PathBuf> = files
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_file()
                    && path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(is_explicit_reference_wav)
            })
            .collect();
        refs.sort_by_key(|path| {
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("");
            if name.contains("参考") {
                0
            } else if name.eq_ignore_ascii_case("reference.wav") {
                1
            } else {
                2
            }
        });
        let Some(ref_path) = refs.into_iter().next() else {
            continue;
        };
        if hash_file(&ref_path).is_none() {
            skipped.push(CosySkippedVoice {
                id: dir_name.to_owned(),
                reason: "参考音频不可读，已自动跳过".into(),
            });
            continue;
        }
        let is_soft = dir_name == "soft-voice";
        let id = if is_soft {
            "soft".to_owned()
        } else {
            dir_name.to_owned()
        };
        let ref_text = if is_soft {
            SOFT_REF_TEXT.to_owned()
        } else {
            String::new()
        };
        let tempo = if is_soft { 1.15752 } else { 1.0 };
        let file_name = ref_path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("reference.wav");
        let fingerprint = file_fingerprint(&ref_path, &ref_text, tempo);
        voices.insert(
            id.clone(),
            CosyVoiceInfo {
                name: friendly_voice_name(&id, None),
                id,
                mode: voice_mode(&ref_text, tempo),
                source: format!("{source_prefix}/{dir_name}/{file_name}"),
                ref_path: ref_path.to_string_lossy().into_owned(),
                ref_text,
                tempo,
                fingerprint,
            },
        );
    }
}

fn scan_all_voices(app: &AppHandle) -> (Vec<CosyVoiceInfo>, Vec<CosySkippedVoice>) {
    let mut map: HashMap<String, CosyVoiceInfo> = HashMap::new();
    let mut skipped = Vec::new();

    // 1. Bundled lightweight reference voices.
    for (id, file) in [
        ("serena", "references/Serena.wav"),
        ("uncle_fu", "references/Uncle_Fu.wav"),
        ("fairy", "references/Fairy.wav"),
    ] {
        if let Some(ref_path) = resource_tts_path(app, file) {
            let fingerprint = file_fingerprint(&ref_path, "", 1.0);
            map.insert(
                id.to_owned(),
                CosyVoiceInfo {
                    id: id.to_owned(),
                    name: friendly_voice_name(id, None),
                    mode: "Cross-Lingual · 内置参考".into(),
                    source: file.to_owned(),
                    ref_path: ref_path.to_string_lossy().into_owned(),
                    ref_text: String::new(),
                    tempo: 1.0,
                    fingerprint,
                },
            );
        }
    }

    // 2. Existing local mlx-audio-plus runtime voices.
    let mut runtime_roots: Vec<PathBuf> = Vec::new();
    let project = resolve_project_dir(app);
    if let Some(root) = project.as_ref() {
        runtime_roots.push(root.join("runtime"));
    }
    if let Some(legacy) = legacy_project_root(app) {
        let legacy_runtime = legacy.join("runtime");
        if !runtime_roots.contains(&legacy_runtime) && legacy_runtime.is_dir() {
            runtime_roots.push(legacy_runtime);
        }
    }
    for root in runtime_roots {
        if root.is_dir() {
            scan_voice_dir(&root, "runtime", &mut map, &mut skipped);
        }
    }

    // 3. User-imported voices in app data (highest priority).
    if let Ok(data) = tts_data_dir(app) {
        let imported = data.join("voices");
        if imported.is_dir() {
            scan_voice_dir(&imported, "voices", &mut map, &mut skipped);
        }
    }

    let mut list: Vec<CosyVoiceInfo> = map.into_values().collect();
    list.sort_by(|a, b| {
        let rank = |id: &str| match id {
            "soft" => 0,
            "grimm" => 1,
            "serena" => 2,
            "uncle_fu" => 3,
            "fairy" => 4,
            _ => 10,
        };
        rank(&a.id).cmp(&rank(&b.id)).then(a.name.cmp(&b.name))
    });
    (list, skipped)
}

fn build_status(app: &AppHandle, service: &Cosy) -> CosyStatus {
    let supported = is_supported_arch();
    let model_dir = resolve_model_dir(app);
    let project_dir = resolve_project_dir(app);
    let python = find_python(app, project_dir.as_deref());
    let ready = supported && model_dir.is_some() && python.is_some();
    let (voices, skipped) = if ready {
        scan_all_voices(app)
    } else {
        (Vec::new(), Vec::new())
    };
    let download = service
        .download
        .lock()
        .map(|state| state.clone())
        .unwrap_or_default();
    CosyStatus {
        supported,
        ready,
        model_dir: model_dir.map(|path| path.to_string_lossy().into_owned()),
        project_dir: project_dir.map(|path| path.to_string_lossy().into_owned()),
        voices,
        skipped,
        download,
    }
}

#[tauri::command]
pub fn cosy_available(app: AppHandle) -> bool {
    is_supported_arch() && resolve_model_dir(&app).is_some()
}

#[tauri::command]
pub fn cosy_status(app: AppHandle, service: tauri::State<'_, Cosy>) -> CosyStatus {
    build_status(&app, &service)
}

#[tauri::command]
pub async fn cosy_select_model_dir(
    app: AppHandle,
    service: tauri::State<'_, Cosy>,
) -> Result<Option<CosyStatus>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("选择 CosyVoice 3 模型或工程文件夹")
        .blocking_pick_folder();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let dir = picked
        .into_path()
        .map_err(|_| "无法读取所选文件夹路径。")?
        .canonicalize()
        .map_err(|_| "所选文件夹不存在。")?;
    let mut cfg = load_config(&app);
    if let Some(model_dir) = model_dir_in_or_below(&dir) {
        cfg.model_dir = Some(model_dir);
        cfg.cleared = false;
    } else if is_project_root(&dir) {
        cfg.project_dir = Some(dir);
        cfg.cleared = false;
    } else {
        return Err(
            "所选文件夹缺少 config.json 或 model.safetensors，请选择 CosyVoice 3 模型目录或 mlx-audio-plus 工程目录。"
                .into(),
        );
    }
    save_config(&app, &cfg)?;
    service.shutdown();
    Ok(Some(build_status(&app, &service)))
}

#[tauri::command]
pub fn cosy_clear_model_dir(
    app: AppHandle,
    service: tauri::State<'_, Cosy>,
) -> Result<CosyStatus, String> {
    let mut cfg = load_config(&app);
    cfg.model_dir = None;
    cfg.cleared = true;
    save_config(&app, &cfg)?;
    service.shutdown();
    Ok(build_status(&app, &service))
}

fn pick_audio(app: &AppHandle) -> Result<Option<(PathBuf, u64)>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("选择参考音频文件")
        .add_filter("音频文件", &["wav", "m4a", "mp3", "flac"])
        .blocking_pick_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let src = picked.into_path().map_err(|_| "无法读取所选音频路径。")?;
    let meta = fs::metadata(&src).map_err(|_| "无法读取音频文件。")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_IMPORT_BYTES {
        return Err("参考音频文件无效或超过 30 MB。".into());
    }
    src.extension()
        .and_then(|value| value.to_str())
        .map(str::to_lowercase)
        .filter(|ext| matches!(ext.as_str(), "wav" | "m4a" | "mp3" | "flac"))
        .ok_or("仅支持 WAV、M4A、MP3 或 FLAC 格式。")?;
    Ok(Some((src, meta.len())))
}

#[tauri::command]
pub async fn cosy_pick_reference_audio(app: AppHandle) -> Result<Option<ReferencePick>, String> {
    let Some((src, size)) = pick_audio(&app)? else {
        return Ok(None);
    };
    let name = src
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("reference")
        .to_owned();
    Ok(Some(ReferencePick {
        path: src.to_string_lossy().into_owned(),
        name,
        size,
    }))
}

fn import_voice_file(
    voices_root: &Path,
    src: &Path,
    name: &str,
    ref_text: &str,
) -> Result<String, String> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() || trimmed_name.chars().count() > 64 {
        return Err("请填写 1–64 字以内的音色名称。".into());
    }
    if ref_text.chars().count() > 2000 {
        return Err("参考逐字稿过长，请控制在 2000 字以内。".into());
    }
    let meta = fs::metadata(src).map_err(|_| "无法读取音频文件。")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_IMPORT_BYTES {
        return Err("参考音频文件无效或超过 30 MB。".into());
    }
    let ext = src
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_lowercase)
        .filter(|ext| matches!(ext.as_str(), "wav" | "m4a" | "mp3" | "flac"))
        .ok_or("仅支持 WAV、M4A、MP3 或 FLAC 格式。")?;
    let content_hash = hash_file(src).ok_or("无法读取参考音频内容。")?;
    let mut hasher = Sha256::new();
    hasher.update(trimmed_name.as_bytes());
    hasher.update(b"\n");
    hasher.update(content_hash.as_bytes());
    let voice_id = format!("custom_{}", &format!("{:x}", hasher.finalize())[..8]);
    let target_dir = voices_root.join(&voice_id);
    fs::create_dir_all(&target_dir).map_err(|_| "无法创建音色目录。")?;
    let ref_filename = format!("reference.{ext}");
    let target_ref = target_dir.join(&ref_filename);
    if target_ref != src {
        fs::copy(src, &target_ref).map_err(|_| "无法复制参考音频。")?;
    }
    let meta_json = serde_json::json!({
        "voice": voice_id,
        "name": trimmed_name,
        "ref": ref_filename,
        "ref_text": ref_text.trim(),
        "tempo": 1.0,
    });
    let manifest = serde_json::to_vec_pretty(&meta_json).map_err(|_| "无法生成音色配置。")?;
    fs::write(target_dir.join("voice.json"), manifest).map_err(|_| "无法保存音色配置。")?;
    Ok(voice_id)
}

#[tauri::command]
pub async fn cosy_import_voice(
    app: AppHandle,
    service: tauri::State<'_, Cosy>,
    source_path: String,
    name: String,
    ref_text: String,
) -> Result<Option<CosyImportResult>, String> {
    let src = PathBuf::from(&source_path);
    let voices_root = tts_data_dir(&app)?.join("voices");
    let voice_id = import_voice_file(&voices_root, &src, &name, &ref_text)?;
    let _ = write_voices_manifest(&app);
    Ok(Some(CosyImportResult {
        status: build_status(&app, &service),
        voice_id,
    }))
}

fn load_manifest(app: &AppHandle) -> Result<CosyManifest, String> {
    let path = resource_tts_path(app, "cosyvoice3-manifest.json")
        .ok_or("缺少 CosyVoice 3 模型清单文件。")?;
    let bytes = fs::read(path).map_err(|_| "无法读取模型清单。")?;
    serde_json::from_slice(&bytes).map_err(|_| "模型清单格式无效。".to_string())
}

fn verify_file(path: &Path, expected_size: u64, expected_sha256: &str) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if meta.len() != expected_size {
        return false;
    }
    hash_file(path).is_some_and(|hash| hash == expected_sha256)
}

#[allow(clippy::too_many_arguments)]
async fn download_one_file(
    client: &reqwest::Client,
    repo: &str,
    revision: &str,
    item: &ManifestFile,
    dest: &Path,
    done_base: u64,
    total: u64,
    state: &Arc<Mutex<CosyDownloadState>>,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    if verify_file(dest, item.size, &item.sha256) {
        if let Ok(mut status) = state.lock() {
            status.done = done_base + item.size;
            status.percent = ((status.done * 100) / total.max(1)).min(100) as u8;
        }
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建模型目录。")?;
    }
    let part = dest.with_extension("part");
    let mut offset = fs::metadata(&part).map(|meta| meta.len()).unwrap_or(0);
    if offset > item.size {
        let _ = fs::remove_file(&part);
        offset = 0;
    }

    let mirrors = ["https://hf-mirror.com", "https://huggingface.co"];
    let mut last_err = String::from("下载失败，请检查网络。");

    if offset < item.size {
        let mut downloaded = false;
        for host in mirrors {
            if cancel.load(Ordering::SeqCst) {
                return Err("已取消下载。".into());
            }
            let url = format!("{host}/{repo}/resolve/{revision}/{}", item.path);
            let mut req = client.get(&url).header("User-Agent", "TauriView/0.2");
            if offset > 0 {
                req = req.header("Range", format!("bytes={offset}-"));
            }
            let resp = match req.send().await {
                Ok(resp) if resp.status().is_success() || resp.status().as_u16() == 206 => resp,
                Ok(resp) => {
                    last_err = format!("下载源返回 HTTP {}。", resp.status().as_u16());
                    continue;
                }
                Err(_) => {
                    last_err = "连接超时，已保留断点。".into();
                    continue;
                }
            };
            let resumed = offset > 0 && resp.status().as_u16() == 206;
            if !resumed {
                offset = 0;
            }
            let mut file = fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(resumed)
                .truncate(!resumed)
                .open(&part)
                .map_err(|_| "无法写入模型临时文件。")?;
            let mut stream = resp;
            let mut ok = true;
            loop {
                if cancel.load(Ordering::SeqCst) {
                    return Err("已取消下载。".into());
                }
                match stream.chunk().await {
                    Ok(Some(chunk)) => {
                        file.write_all(&chunk)
                            .map_err(|_| "磁盘写入失败，请检查剩余空间。")?;
                        offset += chunk.len() as u64;
                        if offset > item.size {
                            let _ = fs::remove_file(&part);
                            return Err("模型文件大小异常，请重试。".into());
                        }
                        if let Ok(mut status) = state.lock() {
                            status.done = done_base + offset;
                            status.percent = ((status.done * 100) / total.max(1)).min(99) as u8;
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        last_err = "下载中断，已保留断点。".into();
                        ok = false;
                        break;
                    }
                }
            }
            if ok && offset == item.size {
                downloaded = true;
                break;
            }
        }
        if !downloaded {
            return Err(last_err);
        }
    }

    if let Ok(mut status) = state.lock() {
        status.phase = "正在校验文件完整性…".into();
    }
    if !verify_file(&part, item.size, &item.sha256) {
        let _ = fs::remove_file(&part);
        return Err("文件校验失败，请重试下载。".into());
    }
    fs::rename(&part, dest).map_err(|_| "无法保存模型文件。")?;
    Ok(())
}

#[tauri::command]
pub fn cosy_download_start(
    app: AppHandle,
    service: tauri::State<'_, Cosy>,
) -> Result<CosyStatus, String> {
    if !is_supported_arch() {
        return Err("MLX 仅支持 Apple Silicon 芯片。".into());
    }
    let manifest = load_manifest(&app)?;
    let total: u64 = manifest
        .model
        .files
        .iter()
        .chain(manifest.tokenizer.files.iter())
        .map(|file| file.size)
        .sum();
    {
        let mut status = service.download.lock().map_err(|_| "下载状态忙")?;
        if status.status == "downloading" {
            return Ok(build_status(&app, &service));
        }
        service.cancel_download.store(false, Ordering::SeqCst);
        *status = CosyDownloadState {
            status: "downloading".into(),
            done: 0,
            total,
            percent: 0,
            phase: "正在下载 CosyVoice 3 模型…".into(),
            error: String::new(),
        };
    }

    let state = service.download.clone();
    let cancel = service.cancel_download.clone();
    let app_handle = app.clone();
    let data_dir = tts_data_dir(&app)?;
    let model_root = data_dir.join("models").join(&manifest.model.dir);
    let tok_root = data_dir
        .join("hf/hub")
        .join(TOKENIZER_FOLDER)
        .join("snapshots")
        .join(&manifest.tokenizer.revision);

    tauri::async_runtime::spawn(async move {
        let client = match reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(600))
            .build()
        {
            Ok(client) => client,
            Err(_) => {
                if let Ok(mut status) = state.lock() {
                    status.status = "error".into();
                    status.error = "无法初始化下载客户端。".into();
                }
                return;
            }
        };

        let mut done_base = 0u64;
        for item in &manifest.model.files {
            if let Ok(mut status) = state.lock() {
                status.phase = "正在下载 CosyVoice 3 模型…".into();
            }
            if let Err(err) = download_one_file(
                &client,
                &manifest.model.repo,
                &manifest.model.revision,
                item,
                &model_root.join(&item.path),
                done_base,
                total,
                &state,
                &cancel,
            )
            .await
            {
                if let Ok(mut status) = state.lock() {
                    status.status = if cancel.load(Ordering::SeqCst) {
                        "paused".into()
                    } else {
                        "error".into()
                    };
                    status.error = err;
                }
                return;
            }
            done_base += item.size;
        }

        for item in &manifest.tokenizer.files {
            if let Ok(mut status) = state.lock() {
                status.phase = "正在下载语音分词器…".into();
            }
            if let Err(err) = download_one_file(
                &client,
                &manifest.tokenizer.repo,
                &manifest.tokenizer.revision,
                item,
                &tok_root.join(&item.path),
                done_base,
                total,
                &state,
                &cancel,
            )
            .await
            {
                if let Ok(mut status) = state.lock() {
                    status.status = if cancel.load(Ordering::SeqCst) {
                        "paused".into()
                    } else {
                        "error".into()
                    };
                    status.error = err;
                }
                return;
            }
            done_base += item.size;
        }

        let refs_dir = data_dir.join("hf/hub").join(TOKENIZER_FOLDER).join("refs");
        let _ = fs::create_dir_all(&refs_dir);
        let _ = fs::write(refs_dir.join("main"), &manifest.tokenizer.revision);

        let mut cfg = load_config(&app_handle);
        cfg.model_dir = Some(model_root);
        cfg.cleared = false;
        let _ = save_config(&app_handle, &cfg);
        if let Ok(mut status) = state.lock() {
            status.status = "ready".into();
            status.done = total;
            status.percent = 100;
            status.phase = "已就绪".into();
            status.error.clear();
        }
    });

    Ok(build_status(&app, &service))
}

#[tauri::command]
pub fn cosy_download_cancel(app: AppHandle, service: tauri::State<'_, Cosy>) -> CosyStatus {
    service.cancel_download.store(true, Ordering::SeqCst);
    if let Ok(mut status) = service.download.lock() {
        if status.status == "downloading" {
            status.status = "paused".into();
            status.error = format!("已取消下载，已保留 {}% 断点。", status.percent);
        }
    }
    build_status(&app, &service)
}

fn write_voices_manifest(app: &AppHandle) -> Result<PathBuf, String> {
    let (voices, _) = scan_all_voices(app);
    let manifest: Vec<serde_json::Value> = voices
        .iter()
        .map(|voice| {
            serde_json::json!({
                "id": voice.id,
                "name": voice.name,
                "ref_path": voice.ref_path,
                "ref_text": voice.ref_text,
                "tempo": voice.tempo,
                "fingerprint": voice.fingerprint,
            })
        })
        .collect();
    let path = tts_data_dir(app)?.join("voices-manifest.json");
    fs::write(
        &path,
        serde_json::to_vec_pretty(&manifest).map_err(|_| "无法序列化音色清单")?,
    )
    .map_err(|_| "无法写入音色清单。")?;
    Ok(path)
}

fn running(child: &mut Option<Child>) -> bool {
    child
        .as_mut()
        .is_some_and(|process| matches!(process.try_wait(), Ok(None)))
}

async fn ready() -> Result<bool, String> {
    match speech_models(BASE.into(), None).await {
        Ok(models)
            if models
                .iter()
                .any(|id| id == "cosyvoice3" || id.starts_with("cosyvoice3-")) =>
        {
            Ok(true)
        }
        Err(error) if error == OFFLINE => Ok(false),
        _ => Err("7861 端口已被占用或未提供 CosyVoice 3 服务。".into()),
    }
}

fn spawn_server(app: &AppHandle) -> Result<Child, String> {
    let model_dir =
        resolve_model_dir(app).ok_or("未检测到 CosyVoice 3 模型，请先下载或选择模型文件夹。")?;
    let project_dir = resolve_project_dir(app);
    let python = find_python(app, project_dir.as_deref())
        .ok_or("未检测到 mlx-audio-plus 工程的 Python 环境，请选择工程文件夹。")?;
    let script =
        resource_tts_path(app, "cosy_server.py").ok_or("缺少内置语音服务脚本 cosy_server.py。")?;
    let manifest = write_voices_manifest(app)?;

    let path_env = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    paths.extend(std::env::split_paths(&path_env));

    let mut command = Command::new(python);
    command
        .arg(&script)
        .arg("--serve")
        .arg("--model-dir")
        .arg(model_dir)
        .arg("--voices-manifest")
        .arg(manifest)
        .env(
            "PATH",
            std::env::join_paths(paths).map_err(|_| "无法设置运行 PATH。")?,
        )
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(project) = project_dir {
        command.current_dir(project);
    }
    if let Some(cache) = find_tokenizer_cache(app, resolve_project_dir(app).as_deref()) {
        command.arg("--tokenizer-cache").arg(cache);
    }
    command
        .spawn()
        .map_err(|_| "无法启动 CosyVoice 3 语音服务。".to_string())
}

#[tauri::command]
pub async fn cosy_start(app: AppHandle, service: tauri::State<'_, Cosy>) -> Result<(), String> {
    if !is_supported_arch() {
        return Err("MLX 仅支持 Apple Silicon 芯片。".into());
    }
    if ready().await? {
        let _ = write_voices_manifest(&app);
        return Ok(());
    }
    {
        let mut child = service.child.lock().map_err(|_| "语音服务忙")?;
        if !running(&mut child) {
            *child = Some(spawn_server(&app)?);
        }
    }
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if ready().await? {
            return Ok(());
        }
        if !running(&mut *service.child.lock().map_err(|_| "语音服务忙")?) {
            return Err("启动 CosyVoice 3 失败，请检查模型文件与本机 mlx-audio 环境。".into());
        }
    }
    Err("模型加载超时，请稍后重试。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("cosy-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn scans_voice_json_and_filters_test_outputs() {
        let root = temp_root("scan");
        fs::create_dir_all(root.join("grimm")).unwrap();
        fs::write(root.join("grimm/reference.wav"), b"RIFFdemo").unwrap();
        fs::write(root.join("grimm/月光.wav"), b"RIFFtest-output").unwrap();
        fs::write(root.join("grimm/小松鼠-1.15x.wav"), b"RIFFtest-output").unwrap();
        fs::write(
            root.join("grimm/voice.json"),
            r#"{"voice":"grimm","ref":"reference.wav","ref_text":"小金球","tempo":1.0}"#,
        )
        .unwrap();

        fs::create_dir_all(root.join("soft-voice")).unwrap();
        fs::write(root.join("soft-voice/轻声女声-参考片段.wav"), b"RIFFsoft").unwrap();
        fs::write(root.join("soft-voice/小松鼠-1.15x.wav"), b"RIFFignore").unwrap();

        fs::create_dir_all(root.join("broken")).unwrap();
        fs::write(
            root.join("broken/voice.json"),
            r#"{"voice":"story_e","ref":"missing.wav"}"#,
        )
        .unwrap();

        fs::create_dir_all(root.join("bad-json")).unwrap();
        fs::write(root.join("bad-json/voice.json"), b"{broken").unwrap();

        fs::create_dir_all(root.join("outputs")).unwrap();
        fs::write(
            root.join("outputs/voice.json"),
            r#"{"voice":"hidden","ref":"reference.wav"}"#,
        )
        .unwrap();
        fs::write(root.join("outputs/reference.wav"), b"RIFFhidden").unwrap();

        fs::create_dir_all(root.join("test")).unwrap();
        fs::write(root.join("test/reference.wav"), b"RIFFhidden").unwrap();

        let mut voices = HashMap::new();
        let mut skipped = Vec::new();
        scan_voice_dir(&root, "voices", &mut voices, &mut skipped);

        assert!(voices.contains_key("grimm"));
        assert!(voices.contains_key("soft"));
        assert!(!voices.contains_key("hidden"));
        assert_eq!(voices.len(), 2);
        assert_eq!(voices["soft"].tempo, 1.15752);
        assert_eq!(voices["soft"].ref_text, SOFT_REF_TEXT);
        assert!(!voices["grimm"].fingerprint.is_empty());
        let skipped_ids: Vec<&str> = skipped.iter().map(|entry| entry.id.as_str()).collect();
        assert!(skipped_ids.contains(&"story_e"));
        assert!(skipped_ids.contains(&"bad-json"));
        assert_eq!(skipped.len(), 2);

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn fingerprint_tracks_reference_content_and_parameters() {
        let root = temp_root("fingerprint");
        let ref_path = root.join("reference.wav");
        fs::write(&ref_path, b"RIFFfirst").unwrap();
        let first = file_fingerprint(&ref_path, "text", 1.0);
        assert_eq!(first, file_fingerprint(&ref_path, "text", 1.0));
        assert_ne!(first, file_fingerprint(&ref_path, "other", 1.0));
        assert_ne!(first, file_fingerprint(&ref_path, "text", 1.16));
        fs::write(&ref_path, b"RIFFsecond").unwrap();
        assert_ne!(first, file_fingerprint(&ref_path, "text", 1.0));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validates_model_and_project_directories() {
        let dir = temp_root("model");
        assert!(!is_valid_model_dir(&dir));
        fs::write(dir.join("config.json"), b"{}").unwrap();
        assert!(!is_valid_model_dir(&dir));
        fs::write(dir.join("model.safetensors"), b"123").unwrap();
        assert!(is_valid_model_dir(&dir));
        assert!(model_dir_in_or_below(&dir).is_some());
        assert!(!is_project_root(&dir));

        let nested = dir.join("parent");
        fs::create_dir_all(nested.join(MODEL_DIR_NAME)).unwrap();
        fs::write(nested.join(MODEL_DIR_NAME).join("config.json"), b"{}").unwrap();
        fs::write(
            nested.join(MODEL_DIR_NAME).join("model.safetensors"),
            b"123",
        )
        .unwrap();
        assert_eq!(
            model_dir_in_or_below(&nested).unwrap(),
            nested.join(MODEL_DIR_NAME)
        );

        let project = temp_root("project");
        assert!(!is_project_root(&project));
        fs::create_dir_all(project.join(".venv/bin")).unwrap();
        fs::write(project.join(".venv/bin/python"), b"#!/bin/sh\n").unwrap();
        assert!(!is_project_root(&project));
        fs::create_dir_all(project.join("runtime")).unwrap();
        assert!(is_project_root(&project));
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(project).unwrap();
    }

    #[test]
    fn importing_voice_writes_voice_json_and_is_rescanned() {
        let root = temp_root("import");
        let voices_root = root.join("voices");
        let source = root.join("sample.wav");
        fs::write(&source, b"RIFFsample-audio").unwrap();
        let id = import_voice_file(&voices_root, &source, "深夜电台", "参考文本").unwrap();
        assert!(id.starts_with("custom_"));
        assert!(voices_root.join(&id).join("voice.json").is_file());
        assert!(voices_root.join(&id).join("reference.wav").is_file());

        let mut voices = HashMap::new();
        let mut skipped = Vec::new();
        scan_voice_dir(&voices_root, "voices", &mut voices, &mut skipped);
        assert_eq!(voices.len(), 1);
        let voice = &voices[&id];
        assert_eq!(voice.name, "深夜电台");
        assert_eq!(voice.ref_text, "参考文本");
        assert_eq!(voice.mode, "Zero-Shot");

        // Re-importing the same content and name updates in place rather than duplicating.
        let again = import_voice_file(&voices_root, &source, "深夜电台", "新文本").unwrap();
        assert_eq!(again, id);

        fs::write(&source, b"RIFFdifferent").unwrap();
        let other = import_voice_file(&voices_root, &source, "深夜电台", "").unwrap();
        assert_ne!(other, id);
        assert!(import_voice_file(&voices_root, &source, "", "").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bundled_manifest_is_well_formed() {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources/tts/cosyvoice3-manifest.json");
        let bytes = fs::read(path).unwrap();
        let manifest: CosyManifest = serde_json::from_slice(&bytes).expect("valid manifest json");
        assert!(!manifest.model.files.is_empty());
        assert!(!manifest.tokenizer.files.is_empty());
        assert!(!manifest.model.dir.is_empty());
        for file in manifest
            .model
            .files
            .iter()
            .chain(manifest.tokenizer.files.iter())
        {
            assert!(file.size > 0);
            assert_eq!(file.sha256.len(), 64);
        }
    }

    #[test]
    #[ignore = "explicitly run with a trusted local MLX_AUDIO_PROJECT"]
    fn live_cosy() {
        use crate::local_speech::{generate, Profile, SpeechCache};
        tauri::async_runtime::block_on(async {
            let root = std::env::var_os("MLX_AUDIO_PROJECT").expect("provide a local project");
            assert!(is_project_root(Path::new(&root)));
            assert!(ready().await.is_ok());
            let dir = std::env::temp_dir().join(format!("cosy-check-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir(&dir).unwrap();
            let cache = SpeechCache::default();
            let audio = generate(
                &dir,
                &cache,
                Profile {
                    base: BASE.into(),
                    model: "cosyvoice3".into(),
                    voice: "soft".into(),
                    api_key: String::new(),
                    revision: String::new(),
                },
                "你好，欢迎使用本地听书。".into(),
                true,
            )
            .await
            .unwrap();
            assert!(audio.len() > 24000);
            assert!(audio.windows(4).any(|b| b == 24000u32.to_le_bytes()));
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
            fs::remove_dir_all(dir).unwrap();
        });
    }
}
