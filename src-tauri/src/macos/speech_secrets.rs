// macOS Keychain storage for the optional custom TTS API Key.
// Records are bound to a canonical custom TTS base URL and are never returned
// to the renderer. On Keychain failure, a 0600 file inside a 0700 app-specific
// directory under Preferences is used (outside the webview fs scope). All file
// operations use a no-follow directory handle and relative openat/renameat/unlinkat.
use crate::local_speech;
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};
use serde::{Deserialize, Serialize};
use std::{
    ffi::CString,
    fs,
    io::{Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, PermissionsExt},
        io::{AsRawFd, FromRawFd},
    },
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const KEYCHAIN_SERVICE: &str = "com.tauriview.reader.tts";
const KEYCHAIN_ACCOUNT: &str = "api-key";
const MAX_KEY_BYTES: usize = 4096;
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
const SECRETS_DIR_SUFFIX: &str = ".tts-secrets";
const SECRETS_FILE_NAME: &str = "api-key";
const LEGACY_FILE_SUFFIX: &str = ".tts-api-key";
const RECORD_VERSION: u8 = 1;

static SECRETS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyStatus {
    pub configured: bool,
    pub storage: String,
    pub base: Option<String>,
}

impl ApiKeyStatus {
    fn none() -> Self {
        Self {
            configured: false,
            storage: "none".into(),
            base: None,
        }
    }

    fn from_record(record: &KeyRecord, storage: &str) -> Self {
        Self {
            configured: true,
            storage: storage.into(),
            base: Some(record.base.clone()),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyMigration {
    pub outcome: String,
    pub status: ApiKeyStatus,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct KeyRecord {
    version: u8,
    base: String,
    key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExistingKey {
    Present(KeyRecord, &'static str),
    Absent,
    Unknown(String),
}

fn validate_key(value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err("API Key 不能为空。".into());
    }
    if value.len() > MAX_KEY_BYTES {
        return Err("API Key 过长。".into());
    }
    if value
        .chars()
        .any(|ch| ch == '\0' || ch == '\n' || ch == '\r')
    {
        return Err("API Key 包含无效字符。".into());
    }
    Ok(())
}

fn canonical_binding(base: &str) -> Result<String, String> {
    if base.trim().is_empty() {
        return Err("请先填写有效的自定义 TTS 接口地址。".into());
    }
    local_speech::canonical_base(base)
}

fn describe_error(action: &str, code: i32) -> String {
    format!("{action} macOS 钥匙串失败（错误码 {code}）")
}

fn encode_record(record: &KeyRecord) -> String {
    serde_json::to_string(record).unwrap_or_default()
}

fn parse_record(raw: &str) -> Option<KeyRecord> {
    let record: KeyRecord = serde_json::from_str(raw).ok()?;
    if record.version != RECORD_VERSION {
        return None;
    }
    validate_key(&record.key).ok()?;
    if canonical_binding(&record.base).ok().as_deref() != Some(record.base.as_str()) {
        return None;
    }
    Some(record)
}

fn record_key_for_base(record: &KeyRecord, base: &str) -> Option<String> {
    let canonical = local_speech::canonical_base(base).ok()?;
    (record.base == canonical).then(|| record.key.clone())
}

fn classify_existing(
    keychain: Result<Option<String>, ()>,
    fallback: Option<KeyRecord>,
    legacy_plain: bool,
) -> ExistingKey {
    match keychain {
        Ok(Some(raw)) => match parse_record(&raw) {
            Some(record) => ExistingKey::Present(record, "keychain"),
            None => ExistingKey::Unknown(
                "检测到未绑定服务地址的旧版 API Key，请重新填写 API Key。".into(),
            ),
        },
        Ok(None) => match fallback {
            Some(record) => ExistingKey::Present(record, "fallback"),
            None if legacy_plain => ExistingKey::Unknown(
                "检测到未绑定服务地址的旧版 API Key，请重新填写 API Key。".into(),
            ),
            None => ExistingKey::Absent,
        },
        Err(()) => match fallback {
            Some(record) => ExistingKey::Present(record, "fallback"),
            None if legacy_plain => ExistingKey::Unknown(
                "检测到未绑定服务地址的旧版 API Key，请重新填写 API Key。".into(),
            ),
            None => ExistingKey::Unknown(
                "无法读取 macOS 钥匙串，请解锁钥匙串后重新保存 API Key。".into(),
            ),
        },
    }
}

enum MigratePlan {
    AlreadyPresent(ApiKeyStatus),
    Refuse(String),
    Write,
}

fn migration_plan(existing: ExistingKey) -> MigratePlan {
    match existing {
        ExistingKey::Present(record, storage) => {
            MigratePlan::AlreadyPresent(ApiKeyStatus::from_record(&record, storage))
        }
        ExistingKey::Unknown(message) => MigratePlan::Refuse(message),
        ExistingKey::Absent => MigratePlan::Write,
    }
}

fn keychain_get_raw() -> Result<Option<String>, i32> {
    match get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(text) if text.is_empty() => Ok(None),
            Ok(text) => Ok(Some(text)),
            Err(_) => Err(-1),
        },
        Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
        Err(err) => Err(err.code()),
    }
}

fn keychain_set_raw(value: &str) -> Result<(), String> {
    set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, value.as_bytes())
        .map_err(|err| describe_error("写入", err.code()))
}

fn keychain_delete() -> Result<(), String> {
    match delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(()) => Ok(()),
        Err(err) if err.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
        Err(err) => Err(describe_error("清理", err.code())),
    }
}

fn preferences_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .home_dir()
        .map_err(|_| "无法定位配置目录")?
        .join("Library/Preferences"))
}

fn secrets_dir_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(preferences_dir(app)?.join(format!("{}{}", app.config().identifier, SECRETS_DIR_SUFFIX)))
}

fn legacy_file_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().home_dir().ok().map(|home| {
        home.join("Library/Preferences").join(format!(
            "{}{}",
            app.config().identifier,
            LEGACY_FILE_SUFFIX
        ))
    })
}

fn c_path(path: &Path) -> Result<CString, String> {
    CString::new(path.as_os_str().as_bytes()).map_err(|_| "路径包含非法字符。".into())
}

fn open_dir_nofollow(dir: &Path) -> Result<Option<fs::File>, String> {
    let c = c_path(dir)?;
    let fd = unsafe {
        libc::open(
            c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd >= 0 {
        return Ok(Some(unsafe { fs::File::from_raw_fd(fd) }));
    }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ENOENT) {
        Ok(None)
    } else {
        Err("密钥配置目录无效或不可访问。".into())
    }
}

fn ensure_real_parent(dir: &Path) -> Result<(), String> {
    if let Some(parent) = dir.parent() {
        let meta = fs::symlink_metadata(parent).map_err(|_| "无法读取密钥配置目录。")?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err("密钥配置目录无效。".into());
        }
    }
    Ok(())
}

fn open_existing_secrets_dir(dir: &Path) -> Result<Option<fs::File>, String> {
    ensure_real_parent(dir)?;
    let Some(file) = open_dir_nofollow(dir)? else {
        return Ok(None);
    };
    let meta = file.metadata().map_err(|_| "无法读取密钥配置目录。")?;
    if !meta.file_type().is_dir() || meta.permissions().mode() & 0o077 != 0 {
        return Err("密钥配置目录权限异常。".into());
    }
    Ok(Some(file))
}

fn open_or_create_secrets_dir_at(dir: &Path) -> Result<fs::File, String> {
    ensure_real_parent(dir)?;
    if let Some(file) = open_existing_secrets_dir(dir)? {
        return Ok(file);
    }
    fs::DirBuilder::new()
        .mode(0o700)
        .create(dir)
        .map_err(|_| "无法创建密钥配置目录。")?;
    let file = open_dir_nofollow(dir)?.ok_or("无法创建密钥配置目录。")?;
    let fd = file.as_raw_fd();
    if unsafe { libc::fchmod(fd, 0o700) } != 0 {
        return Err("无法设置密钥配置目录权限。".into());
    }
    Ok(file)
}

fn read_record_at(dir: &Path) -> Option<KeyRecord> {
    let dir_file = open_existing_secrets_dir(dir).ok().flatten()?;
    let name = CString::new(SECRETS_FILE_NAME).ok()?;
    let fd = unsafe {
        libc::openat(
            dir_file.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return None;
    }
    let file = unsafe { fs::File::from_raw_fd(fd) };
    let meta = file.metadata().ok()?;
    if !meta.file_type().is_file() || meta.permissions().mode() & 0o077 != 0 {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_KEY_BYTES as u64 + 1)
        .read_to_string(&mut text)
        .ok()?;
    if text.len() > MAX_KEY_BYTES {
        return None;
    }
    parse_record(&text)
}

fn write_record_at(dir: &Path, record: &KeyRecord) -> Result<(), String> {
    let dir_file = open_or_create_secrets_dir_at(dir)?;
    let dir_fd = dir_file.as_raw_fd();
    let encoded = encode_record(record);
    let mut temp_name = None;
    let mut fd = -1;
    for attempt in 0..100 {
        let name = format!(".api-key.{}.{}.tmp", std::process::id(), attempt);
        let c = CString::new(name.as_str()).map_err(|_| "无法生成临时文件名。".to_string())?;
        let candidate = unsafe {
            libc::openat(
                dir_fd,
                c.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600,
            )
        };
        if candidate >= 0 {
            fd = candidate;
            temp_name = Some(c);
            break;
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EEXIST) {
            return Err("无法写入本机密钥回退文件。".into());
        }
    }
    let (fd, temp_name) = match (fd, temp_name) {
        (fd, Some(name)) if fd >= 0 => (fd, name),
        _ => return Err("无法写入本机密钥回退文件。".into()),
    };
    let mut file = unsafe { fs::File::from_raw_fd(fd) };
    let write_result = (|| -> Result<(), String> {
        unsafe { libc::fchmod(file.as_raw_fd(), 0o600) };
        file.write_all(encoded.as_bytes())
            .map_err(|_| "无法写入本机密钥回退文件。".to_string())?;
        Ok(())
    })();
    drop(file);
    if write_result.is_err() {
        unsafe {
            libc::unlinkat(dir_fd, temp_name.as_ptr(), 0);
        }
        return write_result;
    }
    let target = CString::new(SECRETS_FILE_NAME).map_err(|_| "无法生成密钥文件名。".to_string())?;
    let renamed = unsafe { libc::renameat(dir_fd, temp_name.as_ptr(), dir_fd, target.as_ptr()) };
    if renamed != 0 {
        unsafe {
            libc::unlinkat(dir_fd, temp_name.as_ptr(), 0);
        }
        return Err("无法保存本机密钥回退文件。".into());
    }
    Ok(())
}

fn delete_record_at(dir: &Path) -> Result<(), String> {
    let Ok(Some(dir_file)) = open_existing_secrets_dir(dir) else {
        // Missing or symlinked parent directory: never follow it.
        return Ok(());
    };
    let name = CString::new(SECRETS_FILE_NAME).map_err(|_| "无法生成密钥文件名。".to_string())?;
    let removed = unsafe { libc::unlinkat(dir_file.as_raw_fd(), name.as_ptr(), 0) };
    if removed != 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ENOENT) {
            return Err("无法清理本机密钥回退文件。".into());
        }
    }
    Ok(())
}

fn read_legacy_record_at(path: &Path) -> Option<KeyRecord> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return None;
    }
    if meta.len() == 0 || meta.len() > MAX_KEY_BYTES as u64 {
        return None;
    }
    if meta.permissions().mode() & 0o077 != 0 {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    parse_record(&text)
}

fn legacy_plain_exists(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    meta.file_type().is_file() && !meta.file_type().is_symlink() && meta.len() > 0
}

fn delete_legacy_file(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_file() && !meta.file_type().is_symlink() {
            let _ = fs::remove_file(path);
        }
    }
}

fn read_existing(app: &AppHandle) -> ExistingKey {
    let fallback = secrets_dir_path(app)
        .ok()
        .and_then(|dir| read_record_at(&dir))
        .or_else(|| legacy_file_path(app).and_then(|path| read_legacy_record_at(&path)));
    let legacy_plain = legacy_file_path(app).is_some_and(|path| legacy_plain_exists(&path));
    classify_existing(keychain_get_raw().map_err(|_| ()), fallback, legacy_plain)
}

fn delete_all_fallbacks(app: &AppHandle) {
    if let Ok(dir) = secrets_dir_path(app) {
        let _ = delete_record_at(&dir);
    }
    if let Some(path) = legacy_file_path(app) {
        delete_legacy_file(&path);
    }
}

fn status_for(app: &AppHandle) -> ApiKeyStatus {
    match read_existing(app) {
        ExistingKey::Present(record, storage) => {
            if storage == "keychain" {
                delete_all_fallbacks(app);
            }
            ApiKeyStatus::from_record(&record, storage)
        }
        ExistingKey::Absent | ExistingKey::Unknown(_) => ApiKeyStatus::none(),
    }
}

/// Internal helper used by custom TTS commands; never exposed over IPC.
/// Returns the stored key only when bound to the canonical requested base.
pub fn key_for_base(app: &AppHandle, base: &str) -> Option<String> {
    let _guard = SECRETS_LOCK.lock().ok()?;
    match read_existing(app) {
        ExistingKey::Present(record, _) => record_key_for_base(&record, base),
        _ => None,
    }
}

#[tauri::command]
pub fn speech_api_key_status(app: AppHandle) -> ApiKeyStatus {
    let _guard = SECRETS_LOCK.lock().ok();
    status_for(&app)
}

#[tauri::command]
pub fn speech_api_key_set(
    app: AppHandle,
    value: String,
    base: String,
) -> Result<ApiKeyStatus, String> {
    let _guard = SECRETS_LOCK.lock().map_err(|_| "密钥状态忙")?;
    validate_key(&value)?;
    let canonical = canonical_binding(&base)?;
    let record = KeyRecord {
        version: RECORD_VERSION,
        base: canonical,
        key: value,
    };
    match keychain_set_raw(&encode_record(&record)) {
        Ok(()) => {
            delete_all_fallbacks(&app);
            Ok(ApiKeyStatus::from_record(&record, "keychain"))
        }
        Err(_) => {
            let dir = secrets_dir_path(&app)?;
            write_record_at(&dir, &record)?;
            if let Some(path) = legacy_file_path(&app) {
                delete_legacy_file(&path);
            }
            Ok(ApiKeyStatus::from_record(&record, "fallback"))
        }
    }
}

#[tauri::command]
pub fn speech_api_key_delete(app: AppHandle) -> Result<ApiKeyStatus, String> {
    let _guard = SECRETS_LOCK.lock().map_err(|_| "密钥状态忙")?;
    let keychain_result = keychain_delete();
    delete_all_fallbacks(&app);
    keychain_result?;
    Ok(ApiKeyStatus::none())
}

#[tauri::command]
pub fn speech_api_key_migrate(
    app: AppHandle,
    value: String,
    base: String,
) -> Result<ApiKeyMigration, String> {
    let _guard = SECRETS_LOCK.lock().map_err(|_| "密钥状态忙")?;
    validate_key(&value)?;
    let canonical = canonical_binding(&base)?;
    let record = KeyRecord {
        version: RECORD_VERSION,
        base: canonical,
        key: value,
    };
    match migration_plan(read_existing(&app)) {
        MigratePlan::AlreadyPresent(status) => Ok(ApiKeyMigration {
            outcome: "already_present".into(),
            status,
        }),
        MigratePlan::Refuse(message) => Err(message),
        MigratePlan::Write => {
            if keychain_set_raw(&encode_record(&record)).is_ok() {
                delete_all_fallbacks(&app);
                return Ok(ApiKeyMigration {
                    outcome: "migrated".into(),
                    status: ApiKeyStatus::from_record(&record, "keychain"),
                });
            }
            let dir = secrets_dir_path(&app)?;
            write_record_at(&dir, &record)?;
            if let Some(path) = legacy_file_path(&app) {
                delete_legacy_file(&path);
            }
            Ok(ApiKeyMigration {
                outcome: "migrated".into(),
                status: ApiKeyStatus::from_record(&record, "fallback"),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_speech::{self, Profile, SpeechCache};
    use std::{io::Read, net::TcpListener, sync::mpsc, time::Duration};

    fn temp_root(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("speech-secret-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn record(base: &str, key: &str) -> KeyRecord {
        KeyRecord {
            version: RECORD_VERSION,
            base: canonical_binding(base).unwrap(),
            key: key.into(),
        }
    }

    #[test]
    fn validates_api_key_payloads_without_touching_keychain() {
        assert!(validate_key("sk-test-123").is_ok());
        assert!(validate_key("").is_err());
        assert!(validate_key(&"a".repeat(MAX_KEY_BYTES + 1)).is_err());
        assert!(validate_key("line\nbreak").is_err());
        assert!(validate_key("nul\0byte").is_err());
        assert!(canonical_binding("").is_err());
        assert!(canonical_binding("http://example.com/v1").is_err());
    }

    #[test]
    fn records_are_bound_to_canonical_custom_base_only() {
        let bound = record("https://api.example.com/v1/", "sk-bound");
        assert_eq!(bound.base, "https://api.example.com/v1");
        assert_eq!(
            canonical_binding("HTTPS://API.Example.com:443/v1/").unwrap(),
            "https://api.example.com/v1"
        );
        assert_eq!(
            record_key_for_base(&bound, "https://api.example.com/v1").as_deref(),
            Some("sk-bound")
        );
        assert_eq!(
            record_key_for_base(&bound, "https://api.example.com/v1/").as_deref(),
            Some("sk-bound")
        );
        assert_eq!(
            record_key_for_base(&bound, "https://other.example.com/v1"),
            None
        );
        assert_eq!(
            record_key_for_base(&bound, "http://127.0.0.1:7861/v1"),
            None
        );
        assert!(parse_record("sk-plain-old-key").is_none());
        let encoded = encode_record(&bound);
        assert_eq!(parse_record(&encoded).as_ref(), Some(&bound));
    }

    #[test]
    fn existing_state_distinguishes_absent_error_and_legacy_unbound() {
        let bound = record("https://api.example.com/v1", "sk-bound");
        assert_eq!(
            classify_existing(Ok(None), None, false),
            ExistingKey::Absent
        );
        assert!(matches!(
            classify_existing(Err(()), None, false),
            ExistingKey::Unknown(_)
        ));
        assert!(matches!(
            classify_existing(Ok(Some("sk-plain".into())), None, false),
            ExistingKey::Unknown(_)
        ));
        assert!(matches!(
            classify_existing(Ok(None), None, true),
            ExistingKey::Unknown(_)
        ));
        assert_eq!(
            classify_existing(Ok(Some(encode_record(&bound))), None, false),
            ExistingKey::Present(bound.clone(), "keychain")
        );
        assert_eq!(
            classify_existing(Ok(None), Some(bound.clone()), false),
            ExistingKey::Present(bound.clone(), "fallback")
        );
        assert_eq!(
            classify_existing(Err(()), Some(bound.clone()), false),
            ExistingKey::Present(bound, "fallback")
        );
    }

    #[test]
    fn migration_only_writes_when_state_is_confirmed_absent() {
        let bound = record("https://api.example.com/v1", "sk-bound");
        assert!(matches!(
            migration_plan(ExistingKey::Absent),
            MigratePlan::Write
        ));
        match migration_plan(ExistingKey::Present(bound.clone(), "keychain")) {
            MigratePlan::AlreadyPresent(status) => {
                assert_eq!(status.storage, "keychain");
                assert_eq!(status.base.as_deref(), Some("https://api.example.com/v1"));
            }
            _ => panic!("existing key must not be overwritten"),
        }
        assert!(matches!(
            migration_plan(ExistingKey::Unknown("read failed".into())),
            MigratePlan::Refuse(message) if message == "read failed"
        ));
    }

    #[test]
    fn legacy_single_file_is_read_without_following_symlinks() {
        let root = temp_root("legacy-file");
        let file = root.join("com.tauriview.reader.tts.tts-api-key");
        let rec = record("https://api.example.com/v1", "sk-legacy");
        fs::write(&file, encode_record(&rec)).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(read_legacy_record_at(&file), Some(rec));
        let link = root.join("legacy-link");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(read_legacy_record_at(&link).is_none());
        delete_legacy_file(&link);
        assert!(file.exists());
        let plain = root.join("legacy-plain");
        fs::write(&plain, "sk-plain").unwrap();
        assert!(legacy_plain_exists(&plain));
        delete_legacy_file(&plain);
        assert!(!plain.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn fallback_directory_roundtrip_and_symlink_parent_protection() {
        let root = temp_root("fallback");
        let dir = root.join("com.tauriview.reader.tts-secrets");
        let rec = record("https://api.example.com/v1", "sk-fallback");
        assert!(read_record_at(&dir).is_none());
        write_record_at(&dir, &rec).unwrap();
        assert_eq!(read_record_at(&dir), Some(rec.clone()));
        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        let file = dir.join("api-key");
        let file_mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600);

        // Loose file permissions are rejected on read-back.
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_record_at(&dir).is_none());
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();

        // A dedicated directory with group/other permissions is rejected by
        // read and delete as well.
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(read_record_at(&dir).is_none());
        assert!(delete_record_at(&dir).is_ok());
        assert!(file.exists());
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();

        // A symlinked parent above the dedicated directory is rejected too.
        let other = record("https://other.example.com/v1", "sk-overwrite");
        let pref_root = root.join("prefs");
        fs::create_dir_all(&pref_root).unwrap();
        let real_dir = pref_root.join("com.tauriview.reader.tts-secrets");
        let linked_prefs = root.join("prefs-link");
        std::os::unix::fs::symlink(&pref_root, &linked_prefs).unwrap();
        write_record_at(&real_dir, &rec).unwrap();
        let via_link = linked_prefs.join("com.tauriview.reader.tts-secrets");
        assert!(read_record_at(&via_link).is_none());
        assert!(write_record_at(&via_link, &other).is_err());
        let _ = delete_record_at(&via_link);
        assert_eq!(read_record_at(&real_dir), Some(rec.clone()));

        // Replace the dedicated directory with a symlink to another real directory.
        fs::remove_dir_all(&dir).unwrap();
        let target = root.join("target");
        fs::create_dir_all(&target).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o700)).unwrap();
        let target_record = record("https://api.example.com/v1", "sk-target");
        write_record_at(&target, &target_record).unwrap();
        std::os::unix::fs::symlink(&target, &dir).unwrap();
        assert!(read_record_at(&dir).is_none());
        assert!(write_record_at(&dir, &other).is_err());
        let _ = delete_record_at(&dir);
        // Neither read, write nor delete may touch the symlink target.
        assert_eq!(read_record_at(&target), Some(target_record));
        let _ = fs::remove_dir_all(root);
    }

    fn serve_once(
        content_type: &'static str,
        body: Vec<u8>,
    ) -> (String, mpsc::Receiver<String>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                let mut data = Vec::new();
                let mut buffer = [0u8; 4096];
                loop {
                    let read = stream.read(&mut buffer).unwrap_or(0);
                    if read == 0 {
                        break;
                    }
                    data.extend_from_slice(&buffer[..read]);
                    if let Some(end) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        let header_end = end + 4;
                        let head = String::from_utf8_lossy(&data[..header_end]).to_string();
                        let length = head
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|value| value.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        while data.len() < header_end + length {
                            let n = stream.read(&mut buffer).unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            data.extend_from_slice(&buffer[..n]);
                        }
                        break;
                    }
                }
                let request = String::from_utf8_lossy(&data).to_string();
                let _ = tx.send(request);
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.write_all(&body);
            }
        });
        (format!("http://127.0.0.1:{port}/v1"), rx, handle)
    }

    fn authorization_header(request: &str) -> Option<String> {
        request.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("authorization")
                .then(|| value.trim().to_string())
        })
    }

    #[test]
    fn http_requests_only_send_bound_custom_key_and_never_for_builtin_or_unbound() {
        // Bound custom GET /models receives Authorization; unbound base does not.
        let (base, rx, handle) = serve_once(
            "application/json",
            br#"{"object":"list","data":[{"id":"demo"}]}"#.to_vec(),
        );
        let bound = record(&base, "sk-bound");
        let key = record_key_for_base(&bound, &base);
        assert_eq!(key.as_deref(), Some("sk-bound"));
        tauri::async_runtime::block_on(async {
            local_speech::speech_models(&base, key.as_deref())
                .await
                .unwrap();
        });
        let request = rx.recv().unwrap();
        handle.join().unwrap();
        assert_eq!(
            authorization_header(&request).as_deref(),
            Some("Bearer sk-bound")
        );

        let (base_unbound, rx, handle) = serve_once(
            "application/json",
            br#"{"object":"list","data":[{"id":"demo"}]}"#.to_vec(),
        );
        let unbound_key = record_key_for_base(&bound, &base_unbound);
        assert_eq!(unbound_key, None);
        // Built-in CosyVoice paths always pass None regardless of stored custom keys.
        tauri::async_runtime::block_on(async {
            local_speech::speech_models(&base_unbound, None)
                .await
                .unwrap();
        });
        let request = rx.recv().unwrap();
        handle.join().unwrap();
        assert_eq!(authorization_header(&request), None);

        // POST /audio/speech with a bound key sends Bearer; built-in/unbound does not.
        let wav = local_speech::wrap_pcm_wav(&[0u8; 16], 24000, 1, 16);
        for (with_key, expected_auth) in [(true, true), (false, false)] {
            let (base_post, rx, handle) = serve_once("audio/wav", wav.clone());
            let dir = temp_root("http-post");
            let cache = SpeechCache::default();
            let api_key = record(&base_post, "sk-bound");
            let key = if with_key {
                record_key_for_base(&api_key, &base_post)
            } else {
                None
            };
            tauri::async_runtime::block_on(async {
                local_speech::generate(
                    &dir,
                    &cache,
                    Profile {
                        base: base_post.clone(),
                        model: "demo".into(),
                        voice: "soft".into(),
                        revision: String::new(),
                    },
                    "你好".into(),
                    false,
                    key.as_deref(),
                )
                .await
                .unwrap();
            });
            let request = rx.recv().unwrap();
            handle.join().unwrap();
            assert_eq!(
                authorization_header(&request).as_deref(),
                expected_auth.then_some("Bearer sk-bound")
            );
            let _ = fs::remove_dir_all(dir);
        }
    }
}
