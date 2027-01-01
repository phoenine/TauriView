import type { ListeningContext, ListeningController } from "../contracts";
import type { EpubHandle } from "../shared/reader/theme";
import type { SpeechChapter } from "../shared/listening/types";
import settingsHtml from "./listening-settings.html?raw";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const voiceKey = "tauriview.mac.voice";

export function createListening({ current, settings }: ListeningContext): ListeningController {
  document.querySelector('.sp-pane[data-pane="listening"]')!.insertAdjacentHTML("beforeend", settingsHtml);
  const synth = window.speechSynthesis;
  const voice = $<HTMLSelectElement>("setTtsVoice");
  const speed = $<HTMLSelectElement>("listenSpeed");
  const slider = $<HTMLInputElement>("listenSeek");
  const player = $("listenPlayer");
  const menu = $("listenMenu");
  const play = $("listenPlay");
  $("listenChapter").textContent = "从本章开头听";
  $("listenPrepare").hidden = true;
  slider.step = "1";
  slider.setAttribute("aria-label", "朗读段落");
  const voices = () => synth?.getVoices().filter(v => v.localService) ?? [];
  function fillVoices() {
    voice.replaceChildren(new Option("自动匹配语言", ""));
    for (const v of voices()) voice.add(new Option(`${v.name} · ${v.lang}`, v.voiceURI));
    voice.value = localStorage.getItem(voiceKey) || "";
    if (voice.selectedIndex < 0) voice.selectedIndex = 0;
  }
  fillVoices();
  synth?.addEventListener("voiceschanged", fillVoices);
  voice.onchange = () => localStorage.setItem(voiceKey, voice.value);

  let chapter: SpeechChapter | undefined;
  let reader: EpubHandle | undefined;
  let positionKey = "";
  let index = 0;
  let generation = 0;
  let playing = false;
  let utterance: SpeechSynthesisUtterance | undefined;

  function render(message?: string) {
    const total = chapter?.segments.length ?? 0;
    const label = playing ? "暂停朗读" : "播放朗读";
    play.title = label;
    play.setAttribute("aria-label", label);
    play.innerHTML = playing
      ? '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="m8 5 11 7-11 7z"/></svg>';
    $("listenBtn").classList.toggle("on", playing);
    $("listenTitle").textContent = chapter?.label || "系统朗读";
    $("listenStatus").textContent = message ?? (playing ? "正在朗读" : "已暂停");
    $("listenQuote").textContent = chapter?.segments[index]?.text ?? "";
    $("listenTime").textContent = total ? `${index + 1} / ${total} 段` : "";
    slider.max = String(Math.max(0, total - 1));
    slider.value = String(index);
    slider.disabled = total < 2;
    $<HTMLButtonElement>("listenPrev").disabled = !index;
    $<HTMLButtonElement>("listenNext").disabled = index + 1 >= total;
  }

  function cancel() {
    generation++;
    utterance = undefined;
    playing = false;
    synth?.cancel();
    reader?.setListenHighlight?.(null);
  }
  function stop() {
    cancel();
    reader = undefined;
    chapter = undefined;
    index = 0;
    player.hidden = menu.hidden = true;
    render();
  }
  function speak(at: number) {
    const segment = chapter?.segments[at];
    if (!segment || !reader || current()?.reader !== reader) return;
    cancel();
    index = at;
    const language = /[\u3400-\u9fff]/u.test(segment.text) ? "zh" : "en";
    const available = voices();
    const selected = available.find(v => v.voiceURI === voice.value)
      ?? available.find(v => v.lang === (language === "zh" ? "zh-CN" : "en-US"))
      ?? available.find(v => v.lang.startsWith(language));
    if (!selected) { render("未找到匹配的本机声音，请在听书设置中选择音色。"); return; }
    const next = new SpeechSynthesisUtterance(segment.text);
    next.voice = selected;
    next.lang = selected.lang;
    next.rate = Number(speed.value);
    next.onend = () => {
      if (utterance !== next || !chapter) return;
      if (index + 1 < chapter.segments.length) speak(index + 1);
      else {
        cancel();
        localStorage.removeItem(positionKey);
        render("本章已听完");
      }
    };
    next.onerror = () => {
      if (utterance !== next) return;
      cancel();
      render("系统朗读失败，请检查本机声音或重试。");
    };
    utterance = next;
    playing = true;
    localStorage.setItem(positionKey, segment.cfi);
    reader.setListenHighlight(segment.cfi, true);
    render();
    synth.speak(next);
  }

  async function start(cfi?: string, fromStart = false, resume = false) {
    stop();
    const target = current();
    player.hidden = false;
    if (!target?.reader.speechChapter) { render("当前仅支持文字 EPUB。"); return; }
    const token = generation;
    reader = target.reader;
    positionKey = "tauriview.mac.speech." + target.book.id;
    const anchor = (resume && localStorage.getItem(positionKey)) || cfi || reader.cfi();
    render("正在读取正文…");
    try {
      const value = await target.reader.speechChapter({ cfi: anchor, fromStart });
      if (generation !== token || current()?.reader !== target.reader) return;
      chapter = value;
      speak(value.startIndex);
    } catch (err) {
      if (generation === token) render(String(err));
    }
  }

  $("listenBtn").onclick = () => {
    if (chapter && reader === current()?.reader) player.hidden = false;
    else void start(undefined, false, true);
  };
  play.onclick = () => {
    if (!chapter) void start();
    else if (!utterance) speak(index);
    else {
      if (playing) synth.pause();
      else synth.resume();
      playing = !playing;
      render();
    }
  };
  $("listenPrev").onclick = () => speak(index - 1);
  $("listenNext").onclick = () => speak(index + 1);
  slider.onchange = () => speak(Number(slider.value));
  speed.onchange = () => { if (playing) speak(index); };
  $("listenMore").onclick = () => { menu.hidden = !menu.hidden; };
  $("listenHere").onclick = () => void start();
  $("listenChapter").onclick = () => void start(undefined, true);
  $("listenSettings").onclick = () => { stop(); settings(); };
  $("listenHide").onclick = () => { player.hidden = menu.hidden = true; };
  $("listenClose").onclick = stop;
  window.addEventListener("pagehide", stop);
  const observer = new MutationObserver(() => {
    if (reader && (current()?.reader !== reader || $("readerView").hidden)) stop();
  });
  observer.observe($("readerView"), { attributes: true, attributeFilter: ["hidden"] });
  observer.observe($("viewer"), { childList: true });
  return { start, stop, active: () => playing };
}
