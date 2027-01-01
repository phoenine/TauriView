use std::collections::HashMap;
use std::sync::{Arc, Mutex};

type AiTasks = Arc<Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>>;

/// 复用同一个 HTTP Client（连接池 + TLS 会话），避免每次 AI 请求重建客户端。
pub(crate) struct AiClient(reqwest::Client);

#[derive(serde::Serialize, Clone)]
pub(crate) struct AiReply {
    content: Option<String>,
    error: Option<String>,
    chunk: Option<Vec<u8>>,
    done: bool,
    #[serde(rename = "finishReason")]
    finish_reason: Option<String>,
}

fn ai_url(base: &str, path: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(&format!("{}/{}", base.trim_end_matches('/'), path))
        .map_err(|_| "接口地址无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("接口地址需为 HTTP(S) 地址，不能包含密码、查询参数或片段".into());
    }
    Ok(url)
}

async fn send_ai(
    mut request: reqwest::RequestBuilder,
    key: &str,
) -> Result<reqwest::Response, String> {
    if !key.trim().is_empty() {
        request = request.bearer_auth(key.trim());
    }
    let response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            "AI 请求超时，请重试".to_string()
        } else {
            "连接失败，请检查接口地址、服务状态和网络".to_string()
        }
    })?;
    if !response.status().is_success() {
        return Err(format!(
            "HTTP {}：请检查接口地址、模型、Key 或额度",
            response.status().as_u16()
        ));
    }
    Ok(response)
}

#[tauri::command]
pub(crate) async fn list_ai_models(
    http: tauri::State<'_, AiClient>,
    base: String,
    key: String,
) -> Result<serde_json::Value, String> {
    let request = http
        .0
        .get(ai_url(&base, "models")?)
        .timeout(std::time::Duration::from_secs(15));
    let mut response = send_ai(request, &key).await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取模型列表失败")? {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("模型列表过大，请手动填写模型".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "模型列表格式错误".into())
}

// 桌面请求由本地 HTTP 客户端发送，避免 WebView 的跨域限制。
#[tauri::command]
pub(crate) fn start_ai_request(
    tasks: tauri::State<'_, AiTasks>,
    http: tauri::State<'_, AiClient>,
    id: String,
    base: String,
    key: String,
    body: serde_json::Value,
    result: tauri::ipc::Channel<AiReply>,
) -> Result<(), String> {
    let url = ai_url(&base, "chat/completions")?;
    let registry = tasks.inner().clone();
    let mut map = registry.lock().map_err(|e| e.to_string())?;
    if map.len() >= 4 || map.contains_key(&id) {
        return Err("已有请求正在处理，请稍后重试".into());
    }
    let cleanup = registry.clone();
    let task_id = id.clone();
    let client = http.0.clone();
    let task = tauri::async_runtime::spawn(async move {
        let response: Result<(Option<String>, Option<String>), String> = async {
            let mut response = send_ai(client.post(url).json(&body), &key).await?;
            if body["stream"].as_bool() == Some(true)
                && response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.contains("text/event-stream"))
            {
                let mut total = 0usize;
                while let Some(chunk) = response.chunk().await.map_err(|e| {
                    if e.is_timeout() {
                        "AI 请求超时，请重试".to_string()
                    } else {
                        "AI 输出中断，请检查网络后重试".to_string()
                    }
                })? {
                    total += chunk.len();
                    // 2 MB 兜底：接口异常返回巨型流时不至于把内存吃满
                    if total > 2 * 1024 * 1024 {
                        return Err("AI 输出过长，已停止".to_string());
                    }
                    result
                        .send(AiReply {
                            content: None,
                            error: None,
                            chunk: Some(chunk.to_vec()),
                            done: false,
                            finish_reason: None,
                        })
                        .map_err(|_| "AI 窗口已关闭".to_string())?;
                }
                return Ok((None, None));
            }
            let data: serde_json::Value = response
                .json()
                .await
                .map_err(|_| "接口返回的内容不是 JSON".to_string())?;
            data["choices"][0]["message"]["content"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(|s| {
                    (
                        Some(s.to_string()),
                        data["choices"][0]["finish_reason"]
                            .as_str()
                            .map(str::to_string),
                    )
                })
                .ok_or_else(|| "接口没有返回正文，请检查模型是否支持对话".to_string())
        }
        .await;
        let reply = match response {
            Ok((content, finish_reason)) => AiReply {
                content,
                error: None,
                chunk: None,
                done: true,
                finish_reason,
            },
            Err(error) => AiReply {
                content: None,
                error: Some(error),
                chunk: None,
                done: true,
                finish_reason: None,
            },
        };
        let _ = result.send(reply);
        if let Ok(mut map) = cleanup.lock() {
            map.remove(&task_id);
        }
    });
    map.insert(id, task);
    Ok(())
}

#[tauri::command]
pub(crate) fn cancel_ai_request(
    tasks: tauri::State<'_, AiTasks>,
    id: String,
) -> Result<(), String> {
    if let Some(task) = tasks.lock().map_err(|e| e.to_string())?.remove(&id) {
        task.abort();
    }
    Ok(())
}

pub(super) fn configure(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    let ai_client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("无法初始化 HTTP 客户端");
    builder
        .manage(AiTasks::default())
        .manage(AiClient(ai_client))
}

#[cfg(test)]
mod tests {
    use super::ai_url;

    #[test]
    fn model_and_chat_urls_share_the_same_validation() {
        for path in ["models", "chat/completions"] {
            let base = "http://127.0.0.1:1234/v1";
            assert_eq!(
                ai_url(&format!("{base}/"), path).unwrap().as_str(),
                format!("{base}/{path}")
            );
            for invalid in [
                "file:///tmp",
                "https://me:key@host",
                "https://host/?token",
                "https://host/#x",
            ] {
                assert!(ai_url(invalid, path).is_err());
            }
        }
    }
}
