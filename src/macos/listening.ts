import type { ListeningContext, ListeningController } from "../contracts";
import type { EpubHandle } from "../shared/reader/theme";
import type { SpeechChapter } from "../shared/listening/types";
import { SpeechQueue } from "../shared/listening/speech-queue";
import { VOICE_KEY } from "./speech-config";
import { speechSettings } from "./speech-settings";
import { AUTO_SYSTEM_VOICE_LABEL, audioMimeType, groupSystemVoices } from "./system-voices";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const voiceKey = VOICE_KEY;

export function createListening({ current, settings }: ListeningContext): ListeningController {
  const options = speechSettings(stop, preview);
  const queue = new SpeechQueue(options.generate);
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
    voice.replaceChildren(new Option(AUTO_SYSTEM_VOICE_LABEL, ""));
    for (const group of groupSystemVoices(voices())) {
      const optgroup = document.createElement("optgroup");
      optgroup.label = group.label;
      for (const item of group.voices) optgroup.append(new Option(item.label, item.value));
      voice.append(optgroup);
    }
    voice.value = localStorage.getItem(voiceKey) || "";
    if (voice.selectedIndex < 0) voice.selectedIndex = 0;
  }
  fillVoices();
  synth?.addEventListener("voiceschanged", fillVoices);
  voice.onchange = () => { stop(); localStorage.setItem(voiceKey, voice.value); };

  let chapter: SpeechChapter | undefined;
  let reader: EpubHandle | undefined;
  let positionKey = "";
  let index = 0;
  let generation = 0;
  let playing = false, preparing = false, sampling = false;
  let audio: HTMLAudioElement | undefined;
  let source: string | undefined;
  let utterance: SpeechSynthesisUtterance | undefined;

  function render(message?: string) {
    const total = chapter?.segments.length ?? 0;
    const label = preparing ? "停止准备" : playing ? "暂停朗读" : "播放朗读";
    play.title = label;
    play.setAttribute("aria-label", label);
    play.innerHTML = playing || preparing
      ? '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="m8 5 11 7-11 7z"/></svg>';
    $("listenBtn").classList.toggle("on", playing);
    $("listenTitle").textContent = chapter?.label || (options.system() ? "系统朗读" : "听书");
    $("listenStatus").textContent = message ?? (playing ? "正在朗读" : "已暂停");
    $("listenQuote").textContent = chapter?.segments[index]?.text ?? "";
    $("listenTime").textContent = total ? `${index + 1} / ${total} 段` : "";
    slider.max = String(Math.max(0, total - 1));
    slider.value = String(index);
    slider.disabled = total < 2;
    $<HTMLButtonElement>("listenPrev").disabled = !index;
    $<HTMLButtonElement>("listenNext").disabled = index + 1 >= total;
  }

  function cancel(reset = true) {
    generation++;
    if (reset) { queue.reset(); options.cancel(); }
    if (audio) {
      audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audio = undefined;
    }
    if (source) URL.revokeObjectURL(source);
    source = undefined;
    if (utterance) synth?.cancel();
    utterance = undefined;
    playing = preparing = false;
    reader?.setListenHighlight?.(null);
    if (sampling) options.previewState(false, "已停止试听。");
    sampling = false;
  }
  function stop() {
    cancel();
    reader = undefined;
    chapter = undefined;
    index = 0;
    player.hidden = menu.hidden = true;
    render();
  }

  function preview() {
    stop();
    sampling = true;
    options.previewState(true, "正在准备试听…");
    void output("傍晚，雨刚停，巷口的石板还泛着水光。欢迎开始今天的阅读。", true);
  }

  function speak(at: number, continuous = false) {
    const segment = chapter?.segments[at];
    if (!segment || !reader || current()?.reader !== reader) return;
    cancel(!continuous);
    index = at;
    preparing = true;
    render("正在准备朗读…");
    void output(segment.text, false);
  }

  async function output(text: string, sample: boolean) {
    const token = generation;
    const valid = () => token === generation && (sample || (reader && reader === current()?.reader));
    const fail = (message: string) => {
      if (!valid()) return;
      cancel();
      if (sample) options.previewState(false, message, true);
      else render(message);
    };
    const end = () => {
      if (!valid()) return;
      if (sample) {
        cancel();
        options.previewState(false, "试听完成。");
      } else if (chapter && index + 1 < chapter.segments.length) speak(index + 1, true);
      else {
        cancel();
        localStorage.removeItem(positionKey);
        render("本章已听完");
      }
    };
    try {
      if (options.system()) {
        const language = /[\u3400-\u9fff]/u.test(text) ? "zh" : "en";
        const available = voices();
        const selected = available.find(v => v.voiceURI === voice.value)
          ?? available.find(v => v.lang === (language === "zh" ? "zh-CN" : "en-US"))
          ?? available.find(v => v.lang.startsWith(language));
        if (!selected) { fail("未找到匹配的本机声音，请在听书设置中选择音色。"); return; }
        const next = new SpeechSynthesisUtterance(text);
        next.voice = selected;
        next.lang = selected.lang;
        next.rate = Number(speed.value);
        next.onend = end;
        next.onerror = () => fail("系统朗读失败，请检查本机声音或重试。");
        utterance = next;
        synth.speak(next);
      } else {
        const bytes = sample ? await options.generate(text, true) : await queue.get(chapter!.segments, index);
        if (!valid()) return;
        source = URL.createObjectURL(new Blob([bytes], { type: audioMimeType(bytes) }));
        const clip = audio = new Audio(source);
        clip.playbackRate = Number(speed.value);
        clip.onended = end;
        clip.onerror = () => fail("无法播放音频，请检查语音服务返回的格式。");
        await clip.play();
        if (!valid()) return;
      }
      if (sample) { options.previewState(true, "正在试听…"); return; }
      preparing = false;
      playing = true;
      const segment = chapter!.segments[index];
      localStorage.setItem(positionKey, segment.cfi);
      reader!.setListenHighlight(segment.cfi, true);
      render();
      if (audio) void queue.preload(chapter!.segments, index, options.preload());
    } catch (e) { fail(String(e)); }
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
  play.onclick = async () => {
    if (preparing) { cancel(); render(); return; }
    if (!chapter) { void start(); return; }
    if (!utterance && !audio) { speak(index); return; }
    const token = generation;
    if (playing) {
      if (audio) audio.pause(); else synth.pause();
      playing = false;
    } else {
      try {
        if (audio) await audio.play(); else synth.resume();
        if (token !== generation) return;
        playing = true;
      } catch {
        if (token === generation) { cancel(); render("继续播放失败，请重试。"); }
        return;
      }
    }
    render();
  };
  $("listenPrev").onclick = () => speak(index - 1);
  $("listenNext").onclick = () => speak(index + 1);
  slider.onchange = () => speak(Number(slider.value));
  speed.onchange = () => {
    if (audio) audio.playbackRate = Number(speed.value);
    else if (sampling && utterance) preview();
    else if (playing) speak(index);
  };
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
  return { start, stop, active: () => playing, refreshSettings: options.refreshSettings };
}
