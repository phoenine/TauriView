import { isTauri } from "../../platform";
import type { ChatMessage } from "./context";

import { validateAiConfig, validateAiEndpoint, type AiConfig } from "./config";
export { loadAiConfig, saveAiConfig, validateAiConfig, type AiConfig } from "./config";

export async function listAiModels(config: AiConfig): Promise<string[]> {
  const { base, key } = validateAiEndpoint(config);
  let data: { data?: { id?: unknown }[] };
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    data = await invoke("list_ai_models", { base, key });
  } else {
    const response = await fetch(`${base}/models`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}，请检查地址和 API Key。`);
    data = await response.json();
  }
  const models = Array.isArray(data?.data) ? data.data.flatMap(item =>
    typeof item?.id === "string" && item.id.trim() ? [item.id.trim()] : []) : [];
  if (!models.length) throw new Error("未找到可用模型，请确认服务已加载模型。");
  return [...new Set(models)];
}

/** 服务端输出预算；达到上限视为未完成，不能静默裁掉回答。 */
export interface AiLimits { maxTokens?: number }

function checkFinishReason(reason?: string | null): void {
  if (reason === "length") throw new Error("回答达到输出上限，内容尚未完整，请重试。");
  if (reason && reason !== "stop") throw new Error("AI 输出未正常完成，请重试。");
}

/** SSE frames may span network chunks, including in the middle of UTF-8 characters. */
function aiStream(onUpdate: (text: string) => void) {
  let pending = "", content = "", finishReason: string | null = null, done = false;
  const frame = (event: string) => {
    if (done) return;
    const data = event.split(/\r\n|\n|\r/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return;
    if (data.trim() === "[DONE]") { done = true; return; }
    let value: any;
    try { value = JSON.parse(data); } catch { throw new Error("AI 流式响应格式错误，请重试。"); }
    if (value.error) throw new Error(value.error.message || "AI 接口返回错误，请重试。");
    const choice = value.choices?.[0];
    const delta = choice?.delta?.content;
    if (typeof delta === "string" && delta) {
      content += delta; onUpdate(content);
    }
    if (choice?.finish_reason != null) finishReason = choice.finish_reason;
  };
  return {
    push(text: string) {
      pending += text;
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
        frame(pending.slice(0, boundary.index));
        pending = pending.slice(boundary.index + boundary[0].length);
      }
    },
    get done() { return done; },
    finish() {
      if (pending.trim()) frame(pending);
      checkFinishReason(finishReason);
      if (!done && !finishReason) throw new Error("AI 输出中断，请重试。");
      return content;
    },
  };
}

export async function requestReadingAi(config: AiConfig, messages: ChatMessage[], signal: AbortSignal, onUpdate?: (text: string) => void, limits?: AiLimits): Promise<string> {
  const cfg = validateAiConfig(config);
  signal.throwIfAborted();
  const budget = limits?.maxTokens ?? 1500;
  const options = cfg.provider === "openai" || new URL(cfg.base).hostname === "api.openai.com"
    ? { max_completion_tokens: budget }
    : { temperature: 0.3, max_tokens: budget };
  // LM Studio 的推理模型可能在输出正文前用完预算。解释深度由阅读任务决定。
  const body = {
    model: cfg.model, messages, ...options,
    ...(cfg.provider === "lmstudio" ? { reasoning_effort: "none" } : {}),
    ...(onUpdate ? { stream: true } : {}),
  };
  let content: unknown;
  if (isTauri) {
    const { invoke, Channel } = await import("@tauri-apps/api/core");
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    content = await new Promise<string>((resolve, reject) => {
      const result = new Channel<{ content?: string; error?: string; chunk?: number[]; done?: boolean; finishReason?: string }>();
      const stream = aiStream(text => onUpdate?.(text));
      const decoder = new TextDecoder();
      let started = false, settled = false;
      const cleanup = () => signal.removeEventListener("abort", abort);
      const abort = () => {
        cleanup();
        if (started) void invoke("cancel_ai_request", { id }).catch(() => {});
        reject(new DOMException("已停止", "AbortError"));
      };
      result.onmessage = (message) => {
        if (signal.aborted || settled) return;
        try {
          if (message.error) throw new Error(message.error);
          if (message.chunk) {
            stream.push(decoder.decode(new Uint8Array(message.chunk), { stream: true }));
            // 收到 SSE 的结束标记后释放上游连接。
            if (stream.done) {
              settled = true; cleanup();
              void invoke("cancel_ai_request", { id }).catch(() => {});
              resolve(stream.finish());
            }
            return;
          }
          cleanup();
          settled = true;
          if (typeof message.content === "string") { onUpdate?.(message.content); checkFinishReason(message.finishReason); resolve(message.content); }
          else if (message.done) { stream.push(decoder.decode()); resolve(stream.finish()); }
          else resolve("");
        } catch (error) {
          settled = true;
          cleanup(); reject(error);
          void invoke("cancel_ai_request", { id }).catch(() => {});
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      void invoke("start_ai_request", { id, base: cfg.base, key: cfg.key, body, result }).then(() => {
        started = true;
        if (signal.aborted) void invoke("cancel_ai_request", { id }).catch(() => {});
      }, (error) => { cleanup(); reject(new Error(String(error))); });
    });
  } else {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(abort, 120000);
    try {
      const response = await fetch(`${cfg.base}/chat/completions`, {
        method: "POST", signal: controller.signal, redirect: "error",
        headers: { "Content-Type": "application/json", ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}) },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}：请检查接口地址、模型、Key 或额度。`);
      if (onUpdate && response.headers?.get("content-type")?.includes("text/event-stream")) {
        if (!response.body) throw new Error("AI 接口没有返回输出流。");
        const reader = response.body.getReader(), decoder = new TextDecoder();
        const stream = aiStream(onUpdate);
        try {
          while (!stream.done) {
            const chunk = await reader.read();
            if (chunk.done) break;
            stream.push(decoder.decode(chunk.value, { stream: true }));
          }
          stream.push(decoder.decode());
          content = stream.finish();
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      } else {
        const data = await response.json();
        content = data?.choices?.[0]?.message?.content;
        if (typeof content === "string") onUpdate?.(content);
        checkFinishReason(data?.choices?.[0]?.finish_reason);
      }
    } catch (error) {
      if (controller.signal.aborted && !signal.aborted) throw new Error("AI 请求超时，请重试。");
      throw error;
    } finally {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }
  signal.throwIfAborted();
  if (typeof content !== "string" || !content.trim()) throw new Error("接口没有返回正文，请检查模型是否支持对话。");
  return content.trim();
}
