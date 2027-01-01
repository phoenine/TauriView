import { buildReadingMessages, readingQuestions, type ChatMessage, type ReadingAnchor, type ReadingContext, type ReadingTask } from "./context";
import { loadAiConfig, validateAiConfig, requestReadingAi } from "./client";
import { renderNoteMarkdown } from "../note-markdown";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const box = $("aiBox"), body = $("aiBody");
const example = $<HTMLButtonElement>("aiExample"), deeper = $<HTMLButtonElement>("aiDeeper");
const toNote = $<HTMLButtonElement>("aiToNote");
const loading: Record<ReadingTask, string> = { explain: "正在理解…", example: "正在举例…", deeper: "正在深入解释…" };
let anchor: ReadingAnchor | null = null;
let history: ChatMessage[] = [];
let answer = "";
/** 流式过程中的临时文本，出错时保留，不要整段吞掉 */
let streamed = "";
let lastTask: ReadingTask = "explain";
let request: AbortController | null = null;
let version = 0;
let saving = false;
const savedAnswers = new Set<string>();
let saveNote: ((anchor: ReadingAnchor, answer: string) => Promise<void>) | null = null;

function busy(): void {
  box.setAttribute("aria-busy", String(!!request));
  example.disabled = deeper.disabled = !!request || !answer || saving;
  toNote.disabled = !!request || !answer || saving || savedAnswers.has(answer);
  toNote.textContent = saving ? "补充中…" : savedAnswers.has(answer) ? "已补充" : "补充到批注";
}
function renderAnswer(text: string): void {
  const scrollTop = body.scrollTop;
  // 用户本来就在底部（或内容还没撑满）时跟随新内容，否则原地不动
  const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
  body.className = "ai-body";
  renderNoteMarkdown(body, text);
  body.scrollTop = atBottom ? body.scrollHeight : scrollTop;
}
function cancel(): void {
  ++version;
  request?.abort();
  request = null;
  busy();
}
export function closeReadingAi(): void {
  cancel(); box.hidden = true; anchor = null;
  history = []; answer = ""; lastTask = "explain"; savedAnswers.clear();
}
export function openReadingAi(selection: ReadingAnchor): void {
  closeReadingAi();
  anchor = { ...selection, passage: selection.passage ? { ...selection.passage } : undefined };
  saving = false; box.hidden = false;
  $("aiTerm").textContent = selection.text;
  $("aiTerm").title = selection.text;
  $("aiRetry").hidden = true; $("aiConfigure").hidden = true;
  example.hidden = deeper.hidden = toNote.hidden = false; busy();
  try {
    validateAiConfig(loadAiConfig());
  } catch (error) {
    body.className = "ai-body";
    body.textContent = `请先在设置中配置 AI 接口。${(error as Error).message}`;
    example.hidden = deeper.hidden = toNote.hidden = true; $("aiConfigure").hidden = false;
    return;
  }
  void ask("explain");
}
async function ask(task: ReadingTask): Promise<void> {
  if (!anchor) return;
  const text = readingQuestions[task];
  cancel();
  const current = anchor, token = version, config = loadAiConfig();
  const controller = new AbortController();
  request = controller; lastTask = task; answer = ""; streamed = "";
  $("aiRetry").hidden = true;
  body.className = "ai-body loading";
  body.textContent = loading[task];
  body.scrollTop = 0;
  busy();
  try {
    if (current.text.length > 6000) throw new Error("选区太长，请选取 6000 字以内的段落再理解。");
    let passage = current.passage;
    if (current.loadContext && !current.readingContext) {
      let context: ReadingContext | undefined;
      try {
        context = await current.loadContext(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) console.warn("阅读上下文加载失败", error);
      }
      if (version !== token || current !== anchor || controller.signal.aborted) return;
      if (context && [...context.before, ...context.after].some(excerpt => excerpt.text.trim())) current.readingContext = context;
      else if (!passage && current.loadPassage) {
        try { passage = current.loadPassage(); }
        catch (error) { console.warn("选区原文加载失败", error); }
      }
    }
    const messages = buildReadingMessages({ ...current, passage }, current.loadContext ? "reading" : "nearby", history, text, task);
    // 简洁程度由提示词控制，预算留出完整收尾的空间，不在客户端按字数截断。
    const limits = { maxTokens: 1600 };
    const output = await requestReadingAi(config, messages, controller.signal, (partial) => {
      if (version !== token || current !== anchor || controller.signal.aborted) return;
      streamed = partial;
      renderAnswer(partial);
    }, limits);
    if (version !== token || current !== anchor) return;
    history.push({ role: "user", content: text }, { role: "assistant", content: output });
    answer = output; renderAnswer(output);
  } catch (error) {
    if (version !== token || controller.signal.aborted) return;
    const reason = (error as Error).message || String(error);
    if (streamed) {
      // 已经流出来的内容不要丢，底部补一行原因
      renderAnswer(streamed);
      const warn = document.createElement("div");
      warn.className = "ai-partial-warn";
      warn.textContent = `（输出中断：${reason}）`;
      body.appendChild(warn);
    } else {
      body.className = "ai-body error";
      body.textContent = `理解失败：${reason}`;
    }
    $("aiRetry").hidden = false;
  } finally {
    if (version === token) { request = null; busy(); }
  }
}
export function initReadingAi(save: (selection: ReadingAnchor, output: string) => Promise<void>, openSettings: () => void): void {
  saveNote = save;
  $("aiClose").addEventListener("click", closeReadingAi);
  $("aiConfigure").addEventListener("click", () => { closeReadingAi(); openSettings(); });
  example.addEventListener("click", () => void ask("example"));
  deeper.addEventListener("click", () => void ask("deeper"));
  $("aiRetry").addEventListener("click", () => void ask(lastTask));
  toNote.addEventListener("click", async () => {
    if (!anchor || !answer || saving || savedAnswers.has(answer) || !saveNote) return;
    const current = anchor, output = answer;
    saving = true; busy();
    try {
      await saveNote(current, output);
      if (current === anchor) savedAnswers.add(output);
    } catch (error) {
      if (current === anchor) { body.className = "ai-body error"; body.textContent = `保存失败：${(error as Error).message}`; }
    } finally {
      if (current === anchor) { saving = false; busy(); }
    }
  });
  document.addEventListener("mousedown", (event) => {
    const target = event.target as Node | null;
    if (!box.hidden && target && !box.contains(target) && !(target instanceof Element && target.closest("#hlAi, #dictionaryAi"))) {
      closeReadingAi();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !box.hidden) {
      event.preventDefault(); event.stopImmediatePropagation(); closeReadingAi();
    }
  }, true);
}
