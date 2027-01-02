use crate::local_speech::{speech_models, OFFLINE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

pub(crate) const BASE: &str = "http://127.0.0.1:7861/v1";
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
pub struct CosyServiceStatus {
    pub mode: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CosyServiceKind {
    Multi,
    Legacy,
    Offline,
    Foreign,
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

#[derive(Clone, Debug)]
struct PendingImport {
    path: PathBuf,
    size: u64,
    hash: String,
}

#[derive(Serialize, Deserialize, Default)]
struct StoredConfig {
    #[serde(default)]
    model_dir: Option<PathBuf>,
    #[serde(default)]
    project_dir: Option<PathBuf>,
    #[serde(default)]
    cleared: bool,
    #[serde(default)]
    project_cleared: bool,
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
    pending_import: Mutex<Option<PendingImport>>,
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
            pending_import: Mutex::new(None),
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

fn canonicalize_existing(path: PathBuf) -> Option<PathBuf> {
    path.exists().then(|| path.canonicalize().unwrap_or(path))
}

fn resource_tts_path(app: &AppHandle, rel: &str) -> Option<PathBuf> {
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../resources/tts")
        .join(rel);
    if cfg!(debug_assertions) {
        if let Some(path) = canonicalize_existing(dev.clone()) {
            return Some(path);
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        if let Some(path) = canonicalize_existing(resource_dir.join("tts").join(rel)) {
            return Some(path);
        }
    }
    canonicalize_existing(dev)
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
    if cfg.project_cleared {
        return None;
    }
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

fn find_python(_app: &AppHandle, project_dir: Option<&Path>) -> Option<PathBuf> {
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

fn hash_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn file_fingerprint(ref_path: &Path, ref_text: &str, tempo: f64) -> String {
    let content = hash_file(ref_path).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    hasher.update(b"\n");
    hasher.update(ref_text.as_bytes());
    hasher.update(format!("\n{tempo:.5}").as_bytes());
    format!("{:x}", hasher.finalize())
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_dir() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_file() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

fn resolve_voice_ref(dir: &Path, ref_rel: &str) -> Result<PathBuf, String> {
    let trimmed = ref_rel.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("参考音频路径无效，已自动跳过".into());
    }
    let relative = Path::new(trimmed);
    if relative.is_absolute() {
        return Err("参考音频不能使用绝对路径，已自动跳过".into());
    }
    let mut current = dir.to_path_buf();
    let mut saw_file = false;
    for component in relative.components() {
        match component {
            Component::CurDir => continue,
            Component::Normal(part) => {
                saw_file = true;
                current.push(part);
                let meta = fs::symlink_metadata(&current)
                    .map_err(|_| "参考音频缺失，已自动跳过".to_string())?;
                if meta.file_type().is_symlink() {
                    return Err("参考音频不能是符号链接，已自动跳过".into());
                }
            }
            _ => return Err("参考音频路径不能包含上级目录，已自动跳过".into()),
        }
    }
    if !saw_file {
        return Err("参考音频路径无效，已自动跳过".into());
    }
    if !is_regular_file(&current) {
        return Err("参考音频必须是普通文件，已自动跳过".into());
    }
    let canonical_dir = dir
        .canonicalize()
        .map_err(|_| "音色目录无效，已自动跳过".to_string())?;
    let canonical_ref = current
        .canonicalize()
        .map_err(|_| "参考音频缺失，已自动跳过".to_string())?;
    if !canonical_ref.starts_with(&canonical_dir) {
        return Err("参考音频超出音色目录，已自动跳过".into());
    }
    Ok(current)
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
    if !is_real_dir(root) {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| is_real_dir(path))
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
        if is_regular_file(&manifest_path) {
            let manifest_size = fs::symlink_metadata(&manifest_path)
                .map(|meta| meta.len())
                .unwrap_or(0);
            if manifest_size > 64 * 1024 {
                skipped.push(CosySkippedVoice {
                    id: dir_name.to_owned(),
                    reason: "voice.json 过大，已自动跳过".into(),
                });
                continue;
            }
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
            let ref_path = match resolve_voice_ref(&dir, &ref_rel) {
                Ok(path) => path,
                Err(reason) => {
                    skipped.push(CosySkippedVoice { id, reason });
                    continue;
                }
            };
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
                is_regular_file(path)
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
        let file_name = ref_path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("reference.wav");
        let ref_path = match resolve_voice_ref(&dir, file_name) {
            Ok(path) => path,
            Err(reason) => {
                skipped.push(CosySkippedVoice {
                    id: dir_name.to_owned(),
                    reason,
                });
                continue;
            }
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

fn push_legacy_runtime(
    roots: &mut Vec<PathBuf>,
    legacy: impl FnOnce() -> Option<PathBuf>,
    project_cleared: bool,
) {
    if project_cleared {
        return;
    }
    let Some(legacy) = legacy() else {
        return;
    };
    let legacy_runtime = legacy.join("runtime");
    if !roots.contains(&legacy_runtime) && is_real_dir(&legacy_runtime) {
        roots.push(legacy_runtime);
    }
}

fn project_runtime_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut runtime_roots: Vec<PathBuf> = Vec::new();
    if let Some(root) = resolve_project_dir(app) {
        let runtime = root.join("runtime");
        if is_real_dir(&runtime) {
            runtime_roots.push(runtime);
        }
    }
    let cleared = load_config(app).project_cleared;
    push_legacy_runtime(&mut runtime_roots, || legacy_project_root(app), cleared);
    runtime_roots
}

fn allowed_voice_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let cleared = load_config(app).project_cleared;
    if let Some(project) = resolve_project_dir(app) {
        // Pre-register a future runtime directory; Python resolves roots on every
        // manifest read and requires the directory to exist and not be a link.
        roots.push(project.join("runtime"));
    }
    if !cleared {
        if let Some(legacy) = legacy_project_root(app) {
            let legacy_runtime = legacy.join("runtime");
            if !roots.contains(&legacy_runtime) {
                roots.push(legacy_runtime);
            }
        }
    }
    if let Ok(data) = tts_data_dir(app) {
        // Keep the future import root even before the first import so a running
        // server accepts newly imported voices once the directory appears.
        roots.push(data.join("voices"));
    }
    if let Some(references) = resource_tts_path(app, "references") {
        if is_real_dir(&references) {
            roots.push(references);
        }
    }
    roots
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

    // 2. Existing local mlx-audio-plus runtime voices (legacy scan respects cancellation).
    for root in project_runtime_roots(app) {
        scan_voice_dir(&root, "runtime", &mut map, &mut skipped);
    }

    // 3. User-imported voices in app data (highest priority).
    if let Ok(data) = tts_data_dir(app) {
        let imported = data.join("voices");
        if is_real_dir(&imported) {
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
    let status = build_status(&app, &service);
    if status.ready {
        let _ = write_voices_manifest(&app);
    }
    status
}

#[tauri::command]
pub async fn cosy_service_probe() -> CosyServiceStatus {
    service_status(probe_service_at(BASE).await)
}

#[tauri::command]
pub async fn cosy_select_project(
    app: AppHandle,
    service: tauri::State<'_, Cosy>,
) -> Result<Option<CosyStatus>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("选择 mlx-audio-plus 工程目录")
        .blocking_pick_folder();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let dir = picked
        .into_path()
        .map_err(|_| "无法读取所选文件夹路径。")?
        .canonicalize()
        .map_err(|_| "所选文件夹不存在。")?;
    if !is_project_root(&dir) {
        return Err(
            "所选文件夹不是有效的 mlx-audio-plus 工程（缺少 .venv/bin/python 或 runtime/outputs）。"
                .into(),
        );
    }
    let mut cfg = load_config(&app);
    cfg.project_dir = Some(dir);
    cfg.project_cleared = false;
    cfg.cleared = false;
    save_config(&app, &cfg)?;
    service.shutdown();
    Ok(Some(build_status(&app, &service)))
}

#[tauri::command]
pub fn cosy_forget(app: AppHandle, service: tauri::State<'_, Cosy>) -> Result<CosyStatus, String> {
    let mut cfg = load_config(&app);
    cfg.project_dir = None;
    cfg.project_cleared = true;
    save_config(&app, &cfg)?;
    service.shutdown();
    Ok(build_status(&app, &service))
}

fn pick_audio(app: &AppHandle) -> Result<Option<(PathBuf, u64, String)>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("选择参考音频文件")
        .add_filter("音频文件", &["wav", "m4a", "mp3", "flac"])
        .blocking_pick_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let chosen = picked.into_path().map_err(|_| "无法读取所选音频路径。")?;
    let meta = fs::symlink_metadata(&chosen).map_err(|_| "无法读取音频文件。")?;
    if !meta.file_type().is_file() || meta.len() == 0 || meta.len() > MAX_IMPORT_BYTES {
        return Err("参考音频文件无效或超过 30 MB。".into());
    }
    let src = chosen
        .canonicalize()
        .map_err(|_| "无法解析所选音频路径。")?;
    src.extension()
        .and_then(|value| value.to_str())
        .map(str::to_lowercase)
        .filter(|ext| matches!(ext.as_str(), "wav" | "m4a" | "mp3" | "flac"))
        .ok_or("仅支持 WAV、M4A、MP3 或 FLAC 格式。")?;
    let (bytes, hash) = read_import_file(&src)?;
    Ok(Some((src, bytes.len() as u64, hash)))
}

#[tauri::command]
pub async fn cosy_pick_reference_audio(
    app: AppHandle,
    service: tauri::State<'_, Cosy>,
) -> Result<Option<ReferencePick>, String> {
    let Some((src, size, hash)) = pick_audio(&app)? else {
        return Ok(None);
    };
    let name = src
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("reference")
        .to_owned();
    *service.pending_import.lock().map_err(|_| "导入状态忙")? = Some(PendingImport {
        path: src.clone(),
        size,
        hash,
    });
    Ok(Some(ReferencePick {
        path: src.to_string_lossy().into_owned(),
        name,
        size,
    }))
}

fn ensure_real_dir(dir: &Path) -> Result<(), String> {
    if fs::symlink_metadata(dir).is_ok() {
        if !is_real_dir(dir) {
            return Err("音色目录无效或为符号链接。".into());
        }
    } else {
        fs::create_dir_all(dir).map_err(|_| "无法创建音色目录。")?;
        if !is_real_dir(dir) {
            return Err("音色目录无效或为符号链接。".into());
        }
    }
    Ok(())
}

fn validate_pending_import(
    pending: Option<PendingImport>,
    source_path: &str,
) -> Result<PendingImport, String> {
    let candidate = PathBuf::from(source_path.trim())
        .canonicalize()
        .map_err(|_| "请通过「选择文件」重新选择参考音频。".to_string())?;
    let pending = pending.ok_or("请先通过「选择文件」选择参考音频。")?;
    if candidate != pending.path {
        return Err("请通过「选择文件」重新选择参考音频。".into());
    }
    Ok(pending)
}

#[cfg(unix)]
fn open_import_file(path: &Path) -> Result<fs::File, String> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| "无法读取参考音频内容。".to_string())
}

#[cfg(not(unix))]
fn open_import_file(path: &Path) -> Result<fs::File, String> {
    fs::File::open(path).map_err(|_| "无法读取参考音频内容。".to_string())
}

/// Read the chosen reference through one no-follow file handle with a hard byte
/// ceiling, so metadata, hash and copied bytes come from the same bounded read.
fn read_import_file(path: &Path) -> Result<(Vec<u8>, String), String> {
    let file = open_import_file(path)?;
    let meta = file.metadata().map_err(|_| "无法读取音频文件。")?;
    if !meta.file_type().is_file() {
        return Err("参考音频文件无效或不是普通文件。".into());
    }
    if meta.len() == 0 || meta.len() > MAX_IMPORT_BYTES {
        return Err("参考音频文件无效或超过 30 MB。".into());
    }
    let mut bytes = Vec::with_capacity(meta.len().min(MAX_IMPORT_BYTES) as usize);
    file.take(MAX_IMPORT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取参考音频内容。".to_string())?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMPORT_BYTES {
        return Err("参考音频文件无效或超过 30 MB。".into());
    }
    let hash = hash_bytes(&bytes);
    Ok((bytes, hash))
}

fn verify_pending_bytes(pending: &PendingImport, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() as u64 != pending.size || hash_bytes(bytes) != pending.hash {
        return Err("参考音频在选择后已发生变化，请重新选择。".into());
    }
    Ok(())
}

fn validate_import_text<'a>(name: &'a str, ref_text: &str) -> Result<&'a str, String> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() || trimmed_name.chars().count() > 64 {
        return Err("请填写 1–64 字以内的音色名称。".into());
    }
    if ref_text.chars().count() > 2000 {
        return Err("参考逐字稿过长，请控制在 2000 字以内。".into());
    }
    Ok(trimmed_name)
}

fn import_voice_bytes(
    voices_root: &Path,
    bytes: &[u8],
    ext: &str,
    name: &str,
    ref_text: &str,
) -> Result<String, String> {
    let trimmed_name = validate_import_text(name, ref_text)?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_IMPORT_BYTES {
        return Err("参考音频文件无效或超过 30 MB。".into());
    }
    if !matches!(ext, "wav" | "m4a" | "mp3" | "flac") {
        return Err("仅支持 WAV、M4A、MP3 或 FLAC 格式。".into());
    }
    let mut hasher = Sha256::new();
    hasher.update(trimmed_name.as_bytes());
    hasher.update(b"\n");
    hasher.update(hash_bytes(bytes).as_bytes());
    let voice_id = format!("custom_{}", &format!("{:x}", hasher.finalize())[..8]);
    ensure_real_dir(voices_root)?;
    let target_dir = voices_root.join(&voice_id);
    ensure_real_dir(&target_dir)?;
    let ref_filename = format!("reference.{ext}");
    let target_ref = target_dir.join(&ref_filename);
    if fs::symlink_metadata(&target_ref).is_ok() {
        if !is_regular_file(&target_ref) {
            return Err("目标参考音频不是普通文件。".into());
        }
        // Identical content already present (including re-import from the target
        // itself): keep the original file untouched and only refresh metadata.
        let existing_meta =
            fs::symlink_metadata(&target_ref).map_err(|_| "无法读取已有参考音频。")?;
        let same_content = existing_meta.len() == bytes.len() as u64
            && hash_file(&target_ref).as_deref() == Some(hash_bytes(bytes).as_str());
        if same_content {
            write_voice_metadata(
                &target_dir,
                &voice_id,
                trimmed_name,
                ref_text,
                &ref_filename,
            )?;
            return Ok(voice_id);
        }
    }
    // Write a unique temp file in the same directory, then atomically replace.
    let mut temp_name = None;
    let mut temp_file = None;
    for attempt in 0..100 {
        let candidate =
            target_dir.join(format!(".reference.{}.{}.tmp", std::process::id(), attempt));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                temp_name = Some(candidate);
                temp_file = Some(file);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err("无法写入参考音频。".into()),
        }
    }
    let (temp_path, mut file) = match (temp_name, temp_file) {
        (Some(path), Some(file)) => (path, file),
        _ => return Err("无法写入参考音频。".into()),
    };
    if let Err(error) = file.write_all(bytes) {
        let _ = fs::remove_file(&temp_path);
        return Err(if error.raw_os_error() == Some(libc::ENOSPC) {
            "无法写入参考音频：磁盘空间不足。".into()
        } else {
            "无法写入参考音频。".into()
        });
    }
    drop(file);
    if fs::rename(&temp_path, &target_ref).is_err() {
        let _ = fs::remove_file(&temp_path);
        return Err("无法保存参考音频。".into());
    }
    write_voice_metadata(
        &target_dir,
        &voice_id,
        trimmed_name,
        ref_text,
        &ref_filename,
    )?;
    Ok(voice_id)
}

fn write_voice_metadata(
    target_dir: &Path,
    voice_id: &str,
    trimmed_name: &str,
    ref_text: &str,
    ref_filename: &str,
) -> Result<(), String> {
    let meta_json = serde_json::json!({
        "voice": voice_id,
        "name": trimmed_name,
        "ref": ref_filename,
        "ref_text": ref_text.trim(),
        "tempo": 1.0,
    });
    let manifest = serde_json::to_vec_pretty(&meta_json).map_err(|_| "无法生成音色配置。")?;
    let manifest_dest = target_dir.join("voice.json");
    let tmp = target_dir.join(format!(".voice.json.{}.tmp", std::process::id()));
    if fs::symlink_metadata(&tmp).is_ok() {
        let _ = fs::remove_file(&tmp);
    }
    fs::write(&tmp, manifest).map_err(|_| "无法保存音色配置。")?;
    if fs::rename(&tmp, &manifest_dest).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err("无法保存音色配置。".into());
    }
    Ok(())
}

#[cfg(test)]
fn import_voice_file(
    voices_root: &Path,
    src: &Path,
    name: &str,
    ref_text: &str,
) -> Result<String, String> {
    validate_import_text(name, ref_text)?;
    let ext = src
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_lowercase)
        .filter(|ext| matches!(ext.as_str(), "wav" | "m4a" | "mp3" | "flac"))
        .ok_or("仅支持 WAV、M4A、MP3 或 FLAC 格式。")?;
    let (bytes, _) = read_import_file(src)?;
    import_voice_bytes(voices_root, &bytes, &ext, name, ref_text)
}

#[tauri::command]
pub async fn cosy_import_voice(
    app: AppHandle,
    service: tauri::State<'_, Cosy>,
    source_path: String,
    name: String,
    ref_text: String,
) -> Result<Option<CosyImportResult>, String> {
    let pending = service
        .pending_import
        .lock()
        .map_err(|_| "导入状态忙")?
        .clone();
    let pending = validate_pending_import(pending, &source_path)?;
    let (bytes, hash) = read_import_file(&pending.path)?;
    verify_pending_bytes(&pending, &bytes)?;
    if hash != pending.hash {
        return Err("参考音频在选择后已发生变化，请重新选择。".into());
    }
    let ext = pending
        .path
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_lowercase)
        .filter(|ext| matches!(ext.as_str(), "wav" | "m4a" | "mp3" | "flac"))
        .ok_or("仅支持 WAV、M4A、MP3 或 FLAC 格式。")?;
    let voices_root = tts_data_dir(&app)?.join("voices");
    let voice_id = import_voice_bytes(&voices_root, &bytes, &ext, &name, &ref_text)?;
    *service.pending_import.lock().map_err(|_| "导入状态忙")? = None;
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
            .timeout(Duration::from_secs(1800))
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

fn voice_manifest_entry(voice: &CosyVoiceInfo) -> serde_json::Value {
    let ref_dir = Path::new(&voice.ref_path)
        .parent()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default();
    serde_json::json!({
        "id": voice.id,
        "name": voice.name,
        "ref_path": voice.ref_path,
        "ref_dir": ref_dir,
        "ref_text": voice.ref_text,
        "tempo": voice.tempo,
        "fingerprint": voice.fingerprint,
    })
}

fn write_voices_manifest(app: &AppHandle) -> Result<PathBuf, String> {
    let (voices, _) = scan_all_voices(app);
    let manifest: Vec<serde_json::Value> = voices.iter().map(voice_manifest_entry).collect();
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

fn classify_models(models: &[String]) -> CosyServiceKind {
    if models.iter().any(|id| id == "cosyvoice3") {
        CosyServiceKind::Multi
    } else if !models.is_empty() && models.iter().all(|id| id == "cosyvoice3-soft") {
        CosyServiceKind::Legacy
    } else {
        CosyServiceKind::Foreign
    }
}

async fn probe_service_at(base: &str) -> CosyServiceKind {
    match speech_models(base, None).await {
        Ok(models) => classify_models(&models),
        Err(error) if error == OFFLINE => CosyServiceKind::Offline,
        Err(_) => CosyServiceKind::Foreign,
    }
}

fn service_status(kind: CosyServiceKind) -> CosyServiceStatus {
    let (mode, message) = match kind {
        CosyServiceKind::Multi => ("multi", "正在使用应用内多音色服务。"),
        CosyServiceKind::Legacy => (
            "legacy",
            "检测到旧版单音色 try-soft-voice.py 服务，仅可使用 soft；停止旧服务后可启用多音色。",
        ),
        CosyServiceKind::Offline => ("offline", "语音服务未启动，试听或朗读时自动启动。"),
        CosyServiceKind::Foreign => (
            "foreign",
            "7861 端口被其他服务占用，未提供 CosyVoice 3 模型或服务。",
        ),
    };
    CosyServiceStatus {
        mode: mode.into(),
        message: message.into(),
    }
}

fn spawn_server(app: &AppHandle) -> Result<Child, String> {
    let model_dir =
        resolve_model_dir(app).ok_or("未检测到 CosyVoice 3 模型，请先下载模型权重。")?;
    let project_dir = resolve_project_dir(app);
    let python = find_python(app, project_dir.as_deref())
        .ok_or("未检测到 mlx-audio-plus 工程的 Python 环境，请选择工程。")?;
    let script =
        resource_tts_path(app, "cosy_server.py").ok_or("缺少内置语音服务脚本 cosy_server.py。")?;
    let manifest = write_voices_manifest(app)?;

    let path_env = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    paths.extend(std::env::split_paths(&path_env));

    let log_file = tts_data_dir(app)
        .ok()
        .and_then(|dir| {
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("cosy-server.log"))
                .ok()
        })
        .map(Stdio::from)
        .unwrap_or_else(Stdio::null);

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
        .stderr(log_file);
    if let Some(project) = project_dir.as_ref() {
        command.current_dir(project);
    }
    if let Some(cache) = find_tokenizer_cache(app, project_dir.as_deref()) {
        command.arg("--tokenizer-cache").arg(cache);
    }
    for root in allowed_voice_roots(app) {
        command.arg("--allowed-root").arg(root);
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
    match probe_service_at(BASE).await {
        CosyServiceKind::Multi => {
            let _ = write_voices_manifest(&app);
            return Ok(());
        }
        CosyServiceKind::Legacy => {
            let _ = write_voices_manifest(&app);
            return Ok(());
        }
        CosyServiceKind::Foreign => {
            return Err(
                "7861 端口被其他服务占用，未提供 CosyVoice 3 模型或服务，请先停止该服务。".into(),
            );
        }
        CosyServiceKind::Offline => {}
    }
    {
        let mut child = service.child.lock().map_err(|_| "语音服务忙")?;
        if !running(&mut child) {
            *child = Some(spawn_server(&app)?);
        }
    }
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        match probe_service_at(BASE).await {
            CosyServiceKind::Multi => return Ok(()),
            CosyServiceKind::Legacy => {
                return Err("检测到旧版单音色服务占用了 7861 端口，请先停止后重试。".into());
            }
            CosyServiceKind::Foreign => {
                return Err(
                    "7861 端口被其他服务占用，未提供 CosyVoice 3 模型或服务，请先停止该服务。"
                        .into(),
                );
            }
            CosyServiceKind::Offline => {}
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

    fn write_voice_json(dir: &Path, value: serde_json::Value) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("voice.json"), serde_json::to_vec(&value).unwrap()).unwrap();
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
        assert_eq!(voices["grimm"].fingerprint.len(), 64);
        let skipped_ids: Vec<&str> = skipped.iter().map(|entry| entry.id.as_str()).collect();
        assert!(skipped_ids.contains(&"story_e"));
        assert!(skipped_ids.contains(&"bad-json"));
        assert_eq!(skipped.len(), 2);

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_rejects_traversal_absolute_paths_and_symlinks() {
        let root = temp_root("traversal");
        let outside = temp_root("outside");
        let outside_ref = outside.join("outside.wav");
        fs::write(&outside_ref, b"RIFFoutside").unwrap();

        // Valid nested reference inside its own voice directory remains supported.
        let good = root.join("good");
        fs::create_dir_all(good.join("audio")).unwrap();
        fs::write(good.join("audio/reference.wav"), b"RIFFgood").unwrap();
        write_voice_json(
            &good,
            serde_json::json!({"voice":"good","ref":"audio/reference.wav","ref_text":"ok"}),
        );

        // Relative traversal with `..` is rejected.
        let relative = root.join("relative");
        fs::create_dir_all(&relative).unwrap();
        write_voice_json(
            &relative,
            serde_json::json!({"voice":"relative","ref":"../../outside/outside.wav"}),
        );
        // Absolute path is rejected.
        let absolute = root.join("absolute");
        fs::create_dir_all(&absolute).unwrap();
        write_voice_json(
            &absolute,
            serde_json::json!({"voice":"absolute","ref":outside_ref.to_string_lossy()}),
        );
        // Missing relative file is skipped.
        let missing = root.join("missing");
        fs::create_dir_all(&missing).unwrap();
        write_voice_json(
            &missing,
            serde_json::json!({"voice":"missing","ref":"missing.wav"}),
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            // Symlinked reference inside a voice directory is rejected.
            let symlink_ref = root.join("symlink-ref");
            fs::create_dir_all(&symlink_ref).unwrap();
            symlink(&outside_ref, symlink_ref.join("reference.wav")).unwrap();
            write_voice_json(
                &symlink_ref,
                serde_json::json!({"voice":"symlink-ref","ref":"reference.wav"}),
            );
            // Symlinked voice directory is never followed.
            let linked_target = outside.join("linked-voice");
            fs::create_dir_all(&linked_target).unwrap();
            fs::write(linked_target.join("reference.wav"), b"RIFFlinked").unwrap();
            write_voice_json(
                &linked_target,
                serde_json::json!({"voice":"linked-dir","ref":"reference.wav"}),
            );
            symlink(&linked_target, root.join("link-to-dir")).unwrap();
            // Legacy directory with symlinked explicit reference is rejected.
            let legacy = root.join("legacy");
            fs::create_dir_all(&legacy).unwrap();
            symlink(&outside_ref, legacy.join("reference.wav")).unwrap();
        }

        let mut voices = HashMap::new();
        let mut skipped = Vec::new();
        scan_voice_dir(&root, "voices", &mut voices, &mut skipped);

        assert!(voices.contains_key("good"));
        assert_eq!(
            voices["good"].ref_path,
            good.join("audio/reference.wav").to_string_lossy()
        );
        for rejected in [
            "relative",
            "absolute",
            "missing",
            "symlink-ref",
            "linked-dir",
            "legacy",
        ] {
            assert!(
                !voices.contains_key(rejected),
                "unexpected voice {rejected}"
            );
        }
        assert_eq!(voices.len(), 1);
        let skipped_ids: Vec<&str> = skipped.iter().map(|entry| entry.id.as_str()).collect();
        assert!(skipped_ids.contains(&"relative"));
        assert!(skipped_ids.contains(&"absolute"));
        assert!(skipped_ids.contains(&"symlink-ref"));

        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn fingerprint_tracks_reference_content_and_parameters() {
        let root = temp_root("fingerprint");
        let ref_path = root.join("reference.wav");
        fs::write(&ref_path, b"RIFFfirst").unwrap();
        let first = file_fingerprint(&ref_path, "text", 1.0);
        assert_eq!(first.len(), 64);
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
        assert!(!is_project_root(&dir));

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
        let target_ref = voices_root.join(&id).join("reference.wav");
        #[cfg(unix)]
        let original_inode = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(&target_ref).unwrap().ino()
        };
        let again = import_voice_file(&voices_root, &source, "深夜电台", "新文本").unwrap();
        assert_eq!(again, id);
        // Re-importing the already-imported reference itself keeps the same file.
        let from_target =
            import_voice_file(&voices_root, &target_ref, "深夜电台", "再次导入").unwrap();
        assert_eq!(from_target, id);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(fs::metadata(&target_ref).unwrap().ino(), original_inode);
        }
        let voice_json: serde_json::Value =
            serde_json::from_slice(&fs::read(voices_root.join(&id).join("voice.json")).unwrap())
                .unwrap();
        assert_eq!(voice_json["ref_text"], "再次导入");

        fs::write(&source, b"RIFFdifferent").unwrap();
        let other = import_voice_file(&voices_root, &source, "深夜电台", "").unwrap();
        assert_ne!(other, id);
        assert!(import_voice_file(&voices_root, &source, "", "").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    fn expected_voice_id(name: &str, bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(name.as_bytes());
        hasher.update(b"\n");
        hasher.update(hash_bytes(bytes).as_bytes());
        format!("custom_{}", &format!("{:x}", hasher.finalize())[..8])
    }

    #[test]
    fn failed_import_preserves_existing_audio_and_replacement_is_atomic() {
        let root = temp_root("import-atomic");
        let voices_root = root.join("voices");
        let source = root.join("new.wav");
        let new_bytes = b"RIFFnew-audio";
        let old_bytes = b"RIFFold-audio";
        fs::write(&source, new_bytes).unwrap();
        let id = expected_voice_id("深夜电台", new_bytes);
        let target_dir = voices_root.join(&id);
        fs::create_dir_all(&target_dir).unwrap();
        let target_ref = target_dir.join("reference.wav");
        fs::write(&target_ref, old_bytes).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target_dir, fs::Permissions::from_mode(0o500)).unwrap();
            assert!(import_voice_file(&voices_root, &source, "深夜电台", "失败保留").is_err());
            assert_eq!(fs::read(&target_ref).unwrap(), old_bytes);
            fs::set_permissions(&target_dir, fs::Permissions::from_mode(0o700)).unwrap();
        }

        let imported = import_voice_file(&voices_root, &source, "深夜电台", "替换成功").unwrap();
        assert_eq!(imported, id);
        assert_eq!(fs::read(&target_ref).unwrap(), new_bytes);
        assert!(target_dir.join("voice.json").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn import_requires_pending_picker_path_and_real_directories() {
        let root = temp_root("pending");
        let chosen = root.join("chosen.wav");
        let other = root.join("other.wav");
        fs::write(&chosen, b"RIFFchosen").unwrap();
        fs::write(&other, b"RIFFother").unwrap();
        let canonical = chosen.canonicalize().unwrap();
        let bytes = fs::read(&canonical).unwrap();
        let pending = PendingImport {
            path: canonical.clone(),
            size: bytes.len() as u64,
            hash: hash_bytes(&bytes),
        };
        assert_eq!(
            validate_pending_import(Some(pending.clone()), canonical.to_str().unwrap())
                .unwrap()
                .path,
            canonical
        );
        assert!(verify_pending_bytes(&pending, &bytes).is_ok());
        // Content changed between picker and import must be rejected.
        assert!(verify_pending_bytes(&pending, b"RIFFchanged").is_err());
        // Same-length content swap is also rejected by the content hash.
        let mut same_length = bytes.clone();
        same_length[0] ^= 0xff;
        assert_eq!(same_length.len(), bytes.len());
        assert!(verify_pending_bytes(&pending, &same_length).is_err());
        assert!(validate_pending_import(None, canonical.to_str().unwrap()).is_err());
        assert!(validate_pending_import(Some(pending.clone()), other.to_str().unwrap()).is_err());
        assert!(validate_pending_import(Some(pending), "/definitely/missing").is_err());

        // Oversized sparse files are rejected from metadata before any large read.
        let big = root.join("big.wav");
        let big_file = fs::File::create(&big).unwrap();
        big_file.set_len(MAX_IMPORT_BYTES + 1).unwrap();
        assert!(read_import_file(&big).is_err());

        #[cfg(unix)]
        {
            let real_dir = root.join("real");
            fs::create_dir_all(&real_dir).unwrap();
            assert!(ensure_real_dir(&real_dir).is_ok());
            let link = root.join("link");
            std::os::unix::fs::symlink(&real_dir, &link).unwrap();
            assert!(ensure_real_dir(&link).is_err());
            let file_link = root.join("file-link.wav");
            std::os::unix::fs::symlink(&canonical, &file_link).unwrap();
            assert!(read_import_file(&file_link).is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cancelled_project_skips_legacy_runtime_scan() {
        let root = temp_root("legacy-runtime");
        let legacy = root.join("legacy-project");
        fs::create_dir_all(legacy.join("runtime/voice")).unwrap();
        let legacy_runtime = legacy.join("runtime");
        let mut roots = Vec::new();
        let calls = std::cell::Cell::new(0u32);
        push_legacy_runtime(
            &mut roots,
            || {
                calls.set(calls.get() + 1);
                Some(legacy.clone())
            },
            true,
        );
        assert_eq!(calls.get(), 0);
        assert!(roots.is_empty());
        push_legacy_runtime(
            &mut roots,
            || {
                calls.set(calls.get() + 1);
                Some(legacy.clone())
            },
            false,
        );
        assert_eq!(calls.get(), 1);
        assert_eq!(roots, vec![legacy_runtime.clone()]);
        push_legacy_runtime(&mut roots, || Some(legacy), false);
        assert_eq!(roots, vec![legacy_runtime]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn canonicalize_existing_removes_parent_segments() {
        let root = temp_root("canonicalize");
        fs::create_dir_all(root.join("resources")).unwrap();
        fs::create_dir_all(root.join("missing")).unwrap();
        let path = root.join("missing/../resources");
        let canonical = canonicalize_existing(path).unwrap();
        assert!(canonical.is_absolute());
        assert!(!canonical.to_string_lossy().contains(".."));
        assert_eq!(canonical, root.join("resources").canonicalize().unwrap());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn classifies_legacy_and_foreign_services_and_probes_over_http() {
        assert_eq!(classify_models(&[]), CosyServiceKind::Foreign);
        assert_eq!(
            classify_models(&["cosyvoice3".into(), "cosyvoice3-soft".into()]),
            CosyServiceKind::Multi
        );
        assert_eq!(
            classify_models(&["cosyvoice3-soft".into()]),
            CosyServiceKind::Legacy
        );
        assert_eq!(
            classify_models(&["cosyvoice3-grimm".into()]),
            CosyServiceKind::Foreign
        );
        assert_eq!(service_status(CosyServiceKind::Legacy).mode, "legacy");

        fn spawn_model_server(body: &'static str) -> (String, std::thread::JoinHandle<()>) {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let handle = std::thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buffer = [0u8; 4096];
                    let _ = stream.read(&mut buffer);
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(response.as_bytes());
                }
            });
            (format!("http://127.0.0.1:{port}/v1"), handle)
        }

        let (legacy_base, legacy_handle) =
            spawn_model_server(r#"{"object":"list","data":[{"id":"cosyvoice3-soft"}]}"#);
        let kind = tauri::async_runtime::block_on(probe_service_at(&legacy_base));
        legacy_handle.join().unwrap();
        assert_eq!(kind, CosyServiceKind::Legacy);

        let (multi_base, multi_handle) = spawn_model_server(
            r#"{"object":"list","data":[{"id":"cosyvoice3"},{"id":"cosyvoice3-soft"}]}"#,
        );
        let kind = tauri::async_runtime::block_on(probe_service_at(&multi_base));
        multi_handle.join().unwrap();
        assert_eq!(kind, CosyServiceKind::Multi);

        let (foreign_base, foreign_handle) =
            spawn_model_server(r#"{"object":"list","data":[{"id":"other-service"}]}"#);
        let kind = tauri::async_runtime::block_on(probe_service_at(&foreign_base));
        foreign_handle.join().unwrap();
        assert_eq!(kind, CosyServiceKind::Foreign);

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let free_port = listener.local_addr().unwrap().port();
        drop(listener);
        let kind = tauri::async_runtime::block_on(probe_service_at(&format!(
            "http://127.0.0.1:{free_port}/v1"
        )));
        assert_eq!(kind, CosyServiceKind::Offline);
    }

    #[test]
    fn manifest_entry_carries_confined_reference_directory() {
        let root = temp_root("manifest");
        let dir = root.join("voice");
        fs::create_dir_all(&dir).unwrap();
        let ref_path = dir.join("reference.wav");
        fs::write(&ref_path, b"RIFFdemo").unwrap();
        let voice = CosyVoiceInfo {
            id: "demo".into(),
            name: "Demo".into(),
            mode: "Zero-Shot".into(),
            source: "runtime/demo/voice.json".into(),
            ref_path: ref_path.to_string_lossy().into_owned(),
            ref_text: "text".into(),
            tempo: 1.0,
            fingerprint: "f".repeat(64),
        };
        let entry = voice_manifest_entry(&voice);
        assert_eq!(entry["ref_dir"], dir.to_string_lossy().as_ref());
        assert_eq!(entry["ref_path"], ref_path.to_string_lossy().as_ref());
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
            assert_ne!(probe_service_at(BASE).await, CosyServiceKind::Offline);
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
                    revision: String::new(),
                },
                "你好，欢迎使用本地听书。".into(),
                true,
                None,
            )
            .await
            .unwrap();
            assert!(audio.len() > 24000);
            assert!(audio.windows(4).any(|b| b == 24000u32.to_le_bytes()));
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
            fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    #[ignore = "requires the original outputs/try-soft-voice.py --serve on 127.0.0.1:7861"]
    fn live_legacy_service_is_classified_legacy() {
        let kind = tauri::async_runtime::block_on(probe_service_at(BASE));
        assert_eq!(kind, CosyServiceKind::Legacy);
    }
}
