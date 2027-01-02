use crate::local_speech::{speech_models, OFFLINE};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

const SCRIPT: &str = "outputs/try-soft-voice.py";
const BASE: &str = "http://127.0.0.1:7861/v1";
const MODEL: &str = "cosyvoice3-soft";
const SELECT: &str = "请在听书设置中选择可信的 mlx-audio-plus 工程目录，或手动启动服务。";

#[derive(Default)]
pub struct Cosy(Mutex<Option<Child>>);

impl Cosy {
    pub fn shutdown(&self) {
        if let Ok(mut slot) = self.0.lock() {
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

#[derive(serde::Serialize, serde::Deserialize)]
struct Project {
    root: PathBuf,
    digest: String,
}

fn config(app: &AppHandle) -> Result<PathBuf, String> {
    // Keep execution consent outside the webview's writable app-data tree.
    Ok(app
        .path()
        .home_dir()
        .map_err(|_| "无法定位配置目录")?
        .join("Library/Preferences")
        .join(format!("{}.cosyvoice.json", app.config().identifier)))
}
fn inspect(root: &Path) -> Result<Project, String> {
    let root = root.canonicalize().map_err(|_| SELECT)?;
    if !root.join(".venv/bin/python").is_file()
        || !root
            .join("runtime/soft-voice/轻声女声-参考片段.wav")
            .is_file()
    {
        return Err("未找到 Python 环境或轻声女声参考音频，请选择 mlx-audio-plus 根目录。".into());
    }
    let script = fs::read(root.join(SCRIPT)).map_err(|_| "找不到 outputs/try-soft-voice.py")?;
    Ok(Project {
        root,
        digest: format!("{:x}", Sha256::digest(script)),
    })
}
fn selected(app: &AppHandle) -> Result<PathBuf, String> {
    let saved: Project =
        serde_json::from_slice(&fs::read(config(app)?).map_err(|_| SELECT)?).map_err(|_| SELECT)?;
    let project = inspect(&saved.root)?;
    if saved.digest != project.digest || project.root != saved.root {
        return Err("本地语音脚本已更改，请重新选择并信任工程目录。".into());
    }
    Ok(project.root)
}

#[tauri::command]
pub fn cosy_available(app: AppHandle) -> bool {
    config(&app).is_ok_and(|file| file.exists())
        || app.path().home_dir().is_ok_and(|home| {
            home.join(".lmstudio/models/mlx-community/Fun-CosyVoice3-0.5B-2512-8bit")
                .is_dir()
        })
}

// The webview cannot supply an executable path or arguments.
#[tauri::command]
pub async fn cosy_project(app: AppHandle, choose: bool) -> Result<Option<PathBuf>, String> {
    if !choose {
        return if config(&app)?.exists() {
            selected(&app).map(Some)
        } else {
            Ok(None)
        };
    }
    let picked = app
        .dialog()
        .file()
        .set_title("选择并信任 mlx-audio-plus 目录，允许按需运行其中的语音脚本")
        .blocking_pick_folder();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let project = inspect(&picked.into_path().map_err(|_| SELECT)?)?;
    let file = config(&app)?;
    fs::create_dir_all(file.parent().unwrap()).map_err(|_| "无法创建设置目录")?;
    fs::write(
        file,
        serde_json::to_vec(&project).map_err(|_| "无法保存工程路径")?,
    )
    .map_err(|_| "无法保存工程路径")?;
    app.state::<Cosy>().shutdown();
    Ok(Some(project.root))
}

#[tauri::command]
pub fn cosy_forget(app: AppHandle) -> Result<(), String> {
    let path = config(&app)?;
    if path.exists() {
        fs::remove_file(path).map_err(|_| "无法取消工程授权")?;
    }
    app.state::<Cosy>().shutdown();
    Ok(())
}

fn spawn(root: &Path) -> Result<Child, String> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    paths.extend(std::env::split_paths(&path));
    Command::new(root.join(".venv/bin/python"))
        .current_dir(root)
        .arg(root.join(SCRIPT))
        .arg("--serve")
        .env(
            "PATH",
            std::env::join_paths(paths).map_err(|_| "无法设置 ffmpeg 路径")?,
        )
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动语音脚本，请检查工程权限。".to_string())
}

fn running(child: &mut Option<Child>) -> bool {
    child
        .as_mut()
        .is_some_and(|p| matches!(p.try_wait(), Ok(None)))
}

async fn ready() -> Result<bool, String> {
    match speech_models(BASE.into()).await {
        Ok(models) if models.iter().any(|id| id == MODEL) => Ok(true),
        Err(e) if e == OFFLINE => Ok(false),
        _ => Err("7861 端口已被占用或未提供 cosyvoice3-soft 模型。".into()),
    }
}

async fn ensure(
    service: &Cosy,
    trusted_root: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<(), String> {
    if ready().await? {
        return Ok(());
    }
    {
        let mut child = service.0.lock().map_err(|_| "语音服务忙")?;
        if !running(&mut child) {
            *child = Some(spawn(&trusted_root()?)?);
        }
    }
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if ready().await? {
            return Ok(());
        }
        if !running(&mut *service.0.lock().map_err(|_| "语音服务忙")?) {
            return Err("启动失败，请检查 Python 环境、模型、参考音频及 ffmpeg。".into());
        }
    }
    Err("模型加载超时，请稍后重新检测。".into())
}

#[tauri::command]
pub async fn cosy_start(app: AppHandle, service: tauri::State<'_, Cosy>) -> Result<(), String> {
    ensure(&service, || selected(&app)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_speech::{generate, Profile, SpeechCache};

    #[test]
    #[ignore = "explicitly run with a trusted local MLX_AUDIO_PROJECT"]
    fn live_cosy() {
        tauri::async_runtime::block_on(async {
            let root = std::env::var_os("MLX_AUDIO_PROJECT").expect("provide a local project");
            let project = inspect(Path::new(&root)).unwrap();
            let service = Cosy::default();
            let already_running = ready().await.unwrap();
            ensure(&service, || Ok(project.root)).await.unwrap();
            let dir = std::env::temp_dir().join(format!("cosy-check-{}", std::process::id()));
            fs::create_dir(&dir).unwrap();
            let cache = SpeechCache::default();
            let clip = || {
                generate(
                    &dir,
                    &cache,
                    Profile {
                        base: BASE.into(),
                        model: MODEL.into(),
                        voice: "soft".into(),
                        revision: String::new(),
                    },
                    "你好，欢迎使用本地听书。".into(),
                    true,
                )
            };
            let audio = clip().await.unwrap();
            assert!(audio.len() > 24000);
            assert!(audio.windows(4).any(|b| b == 24000u32.to_le_bytes()));
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
            service.shutdown();
            if !already_running {
                assert!(!ready().await.unwrap());
            }
            assert_eq!(clip().await.unwrap(), audio);
            println!(
                "WAV bytes {}, pre-existing service {}",
                audio.len(),
                already_running
            );
            fs::remove_dir_all(dir).unwrap();
        });
    }
}
