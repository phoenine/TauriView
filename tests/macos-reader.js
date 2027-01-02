window.addEventListener("load", async () => {
  const report = value => window.webkit.messageHandlers.report.postMessage(value);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waitTimeoutMs = 20000;
  async function until(predicate, message, timeoutMs = waitTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (predicate()) return;
      if (Date.now() >= deadline) {
        const text = typeof message === "function" ? message() : message;
        throw new Error(text);
      }
      await delay(50);
    }
  }

  try {
    const { openEpub } = await import("tauri://localhost/assets/__READER__");
    await until(() => document.getElementById("setTtsVoice"), "macOS listening settings not initialized");
    if (document.getElementById("winMin") || document.getElementById("setTtsDownload")) {
      throw new Error("Windows controls in macOS build");
    }
    document.getElementById("railSettings").click();
    const expand = document.getElementById("macSidebarExpand");
    const toggle = document.querySelector("#rail #macSidebarToggle");
    if (!expand || !toggle || expand.parentElement !== document.body ||
        expand.getAttribute("data-tauri-drag-region") !== "false" ||
        document.getElementById("saveNoteShortcut").textContent !== "⌘Enter") {
      throw Error("missing macOS controls or invalid expand button position");
    }
    toggle.click();
    if (!expand.getBoundingClientRect().width) throw Error("sidebar cannot be restored in settings");
    expand.click();
    if (!expand.hidden || !toggle.getBoundingClientRect().width) throw Error("sidebar did not reopen");
    document.querySelector('.sn-item[data-pane="ai"]').click();
    const ai = name => document.getElementById("setAi" + name);
    function edit(name, value) {
      const element = ai(name);
      element.value = value;
      element.dispatchEvent(new Event("input"));
      element.dispatchEvent(new Event("change"));
    }
    if (!ai("Provider").getBoundingClientRect().width) throw Error("AI settings not visible");
    edit("Provider", "openai");
    if (ai("Base").value !== "https://api.openai.com/v1" || !ai("Model").value) throw Error("OpenAI preset");
    edit("Key", "fake-test-only");
    edit("Provider", "lmstudio");
    if (ai("Key").value || ai("Model").value || ai("Base").value !== "http://127.0.0.1:1234/v1") {
      throw Error("LM Studio profile isolation");
    }
    const originalFetch = window.fetch;
    try {
      window.fetch = async (url, options) => {
        if (url !== "http://127.0.0.1:1234/v1/models" || options.headers.Authorization) throw Error("model discovery");
        return Response.json({ data: [{ id: "local-test" }] });
      };
      ai("Fetch").click();
      await until(() => !ai("Models").hidden, "model picker unavailable");
      edit("Models", "local-test");
      if (ai("Model").value !== "local-test") throw Error("model selection");
      let resolveModels;
      window.fetch = () => new Promise(resolve => { resolveModels = resolve; });
      ai("Fetch").click();
      edit("Provider", "openai");
      resolveModels(Response.json({ data: [{ id: "stale" }] }));
      await delay(50);
      if (ai("Models").options.length || ai("Model").value === "stale") throw Error("stale model list");
    } finally { window.fetch = originalFetch; }
    if (!ai("Models").hidden || ai("Key").value !== "fake-test-only") throw Error("profile restoration");
    edit("Base", "https://different.invalid/v1");
    if (ai("Key").value) throw Error("key reused on a different host");
    edit("Provider", "lmstudio");
    if (ai("Model").value !== "local-test") throw Error("local model not retained");
    // Isolate the native boundary. WKWebView still decodes and plays the silent WAV.
    const control = name => document.getElementById(name);
    const change = (id, value) => {
      control(id).value = value;
      control(id).dispatchEvent(new Event("change"));
    };
    const calls = [];
    function silentWav() {
      const buffer = new ArrayBuffer(44 + 24000 * 2);
      const view = new DataView(buffer);
      const tag = (i, s) => [...s].forEach((c, j) => view.setUint8(i+j, c.charCodeAt(0)));
      tag(0, "RIFF"); view.setUint32(4, buffer.byteLength-8, true); tag(8, "WAVEfmt ");
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 24000, true); view.setUint32(28, 48000, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      tag(36, "data"); view.setUint32(40, buffer.byteLength-44, true);
      return buffer;
    }
    const speechBridge = { async invoke(command, args) {
      if (command === "cosy_project") return null;
      if (command === "speech_models") return ["cosyvoice3-soft"];
      if (command === "speech_cache") return 0;
      if (command !== "speech_wav") throw Error("unexpected command " + command);
      calls.push(args);
      return silentWav();
    }};
    window.__TAURI_INTERNALS__ = speechBridge;
    document.querySelector('.sn-item[data-pane="listening"]').click();
    change("macEngine", "cosy");
    if (getComputedStyle(document.querySelector("#macSpeechService .mac-speech-actions")).display !== "flex") {
      throw Error("macOS speech controls lost their layout");
    }
    if (!control("macSystemVoice").hidden || control("macSpeechService").hidden) throw Error("missing voice profile");
    if (!control("macSpeechBaseRow").hidden || !control("macSpeechModelRow").hidden) {
      throw Error("redundant base/model rows visible in cosy preset");
    }
    change("macEngine", "custom");
    if (control("macSpeechBaseRow").hidden || control("macSpeechModelRow").hidden) {
      throw Error("custom TTS engine must expose base/model inputs");
    }
    change("macEngine", "cosy");
    control("macSpeechCheck").click();
    await until(() => control("macSpeechStatus").textContent.includes("已连接"), "service check");
    control("macSpeechPreview").click();
    await until(() => control("macSpeechStatus").textContent.includes("试听完成"), "WAV playback: preview");
    if (calls.length !== 1 || calls[0].profile.model !== "cosyvoice3-soft" || calls[0].profile.voice !== "soft"
      || calls[0].persist) throw Error("incorrect preview request");
    change("macEngine", "system");
    if (control("macSystemVoice").hidden || !control("macSpeechService").hidden) throw Error("system voice fallback");
    change("macEngine", "cosy");
    change("macSpeechRate", "1.25");
    change("macPreload", "1");
    await delay(100);
    delete window.__TAURI_INTERNALS__;
    const bytes = await (await fetch("tauri://localhost/sherlock.epub")).arrayBuffer();
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;background:white";
    document.body.append(host);
    let selection, location;
    const options = {
      onReady() {}, onPagination() {},
      onRelocated(info) { location = info; },
      onSelect(value) { selection = value; },
    };
    const book = await openEpub(host, bytes.slice(0), options);
    await until(() => location?.spread && book.pagination(), "no spread pagination");
    const hits = await book.search("Sherlock");
    const hit = hits.find(h => h.href.includes("bohemia"));
    if (!hit) throw new Error("no search result");
    await book.revealHit(hit, "Sherlock");
    await until(() => location.sectionIndex === hit.sectionIndex, "search navigation");
    const frame = host.querySelector("iframe");
    if (frame.sandbox.contains("allow-scripts")) throw new Error("book scripts must remain disabled");
    const doc = frame.contentDocument;
    const node = [...doc.querySelectorAll("p")].find(n => n.firstChild?.nodeType === 3 && n.firstChild.length >= 15).firstChild;
    const range = doc.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 15);
    doc.getSelection().removeAllRanges();
    doc.getSelection().addRange(range);
    doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await until(() => selection?.cfi && selection.text === range.toString().trim(), "missing selection");
    book.addHighlight({ id: "one", cfi: selection.cfi, text: selection.text, color: "1" });
    await until(() => host.querySelector(".tv-highlight rect")?.getBoundingClientRect().width > 0, "no highlight");
    doc.getSelection().removeAllRanges();
    book.next();
    await until(() => location.pageInSection > 1 && location.sectionIndex === hit.sectionIndex, "body page turn");
    const target = book.cfi();
    const cachedPagination = structuredClone(book.pagination());
    book.destroy();
    const events = [];
    const reopened = await openEpub(host, bytes.slice(0), {
      ...options, startCfi: target, cachedPagination,
      onRelocated(info) { events.push(info.cfi); },
    });
    await until(() => events.length, "no restore event");
    await delay(400);
    if (events.some(cfi => cfi !== target) || reopened.cfi() !== target) {
      throw new Error(`expected ${target}, got ${events.join(",")}`);
    }
    reopened.destroy();
    host.remove();
    // Exercise real selection, follow-up actions, retry and annotation saving in the built UI.
    await window.__tauriview.importBytes("sherlock.epub", bytes.slice(0));
    const readerFrame = () => [...document.querySelectorAll("#viewer iframe")].find(
      frame => frame.contentDocument?.body?.textContent.trim().length > 10);
    await until(readerFrame, "no text in imported EPUB");
    // Wait for the rendered handler and background pagination pass to settle.
    // A late relocation clears the annotation bar, so selecting before then can
    // lose the toolbar even though selection itself works.
    await until(() => {
      const frame = readerFrame();
      const footLeft = document.getElementById("footLeft")?.textContent ?? "";
      return document.getElementById("readerLoading")?.hidden === true &&
        frame?.contentDocument?.__tvDeselectBound === true &&
        /^\d+\/\d+$/.test(footLeft);
    }, "imported EPUB reader not ready");
    const page = readerFrame().contentDocument;
    const walker = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT);
    let selected;
    while ((selected = walker.nextNode()) && selected.textContent.trim().length < 10) {}
    const passage = page.createRange();
    passage.selectNodeContents(selected);
    page.getSelection().removeAllRanges();
    page.getSelection().addRange(passage);
    page.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await until(() => !document.getElementById("hlBar").hidden, "missing selection toolbar");
    const btn = id => document.getElementById("ai" + id);
    const requests = [];
    try {
      window.fetch = async (url, options) => {
        if (url !== "http://127.0.0.1:1234/v1/chat/completions") return originalFetch(url, options);
        requests.push(JSON.parse(options.body).messages);
        if (requests.length === 3) return new Response("", { status: 503 });
        return Response.json({ choices: [{ message: { content: "回答" + requests.length } }] });
      };
      document.getElementById("hlAi").click();
      await until(() => btn("Body").textContent.includes("回答1"), "no AI explanation");
      if (requests.length !== 1 || !requests[0].at(-1).content.includes("不要举例")) throw Error("default action");
      btn("Example").click();
      await until(() => btn("Body").textContent.includes("回答2"), "no AI example");
      if (!requests[1].at(-1).content.includes("举一个")) throw Error("wrong example request");
      btn("Deeper").click();
      if (!btn("Deeper").disabled || !btn("ToNote").disabled) throw Error("busy buttons");
      await until(() => !btn("Retry").hidden, "no retry for deeper explanation");
      btn("Retry").click();
      await until(() => btn("Body").textContent.includes("回答4"), "no deeper explanation");
      if (!requests[3].at(-1).content.includes("深入解释") || JSON.stringify(requests[2]) !== JSON.stringify(requests[3])
        || requests[3][1].content !== requests[0][1].content) throw Error("wrong retry or anchor");
      if (requests[3].some(message => message.content === "回答2")) throw Error("example leaked into deeper explanation");
      btn("ToNote").click();
      await until(() => btn("ToNote").textContent === "已补充", "deeper answer not saved");
      btn("Close").click();
    } finally { window.fetch = originalFetch; }
    // Check the rendered title against the viewport, including traffic-light space.
    const titleBounds = control("docTitle").getBoundingClientRect();
    if (Math.abs(titleBounds.left + titleBounds.right - innerWidth) > 1 ||
        control("backToShelf").getBoundingClientRect().left < 80 ||
        control("annBtn").getAttribute("data-tauri-drag-region") !== "false") throw Error("reader toolbar alignment");
    control("moreBtn").click();
    document.querySelector('#moreMenu [data-act="shortcuts"]').click();
    if (!control("readerShortcuts").innerText.includes("⌘Enter")) throw Error("keyboard shortcuts");
    control("moreBtn").click();
    // Regression: reader drawers (TOC & annotations) close via close button, outside click on viewer, Escape, and toggle button.
    const tocPanel = document.getElementById("tocPanel");
    const annPanel = document.getElementById("annPanel");
    const viewerEl = document.getElementById("viewer");
    const readerViewEl = document.getElementById("readerView");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden && readerViewEl.classList.contains("reader-sheet-open"), "TOC did not open");
    if (document.querySelectorAll(".toc-row.current").length !== 1) throw Error("expected a single current chapter");
    control("tocExpandAll").click();
    if (document.querySelector(".toc-caret[aria-expanded=false]")) throw Error("expand all");
    control("tocExpandAll").click();
    if (document.querySelector(".toc-caret[aria-expanded=true]")) throw Error("collapse all");
    document.getElementById("tocClose").click();
    await until(() => tocPanel.hidden && !readerViewEl.classList.contains("reader-sheet-open"), "TOC close button failed");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden, "TOC reopen failed");
    viewerEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await until(() => tocPanel.hidden, "TOC outside click did not close");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden, "TOC reopen for Escape failed");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await until(() => tocPanel.hidden, "TOC Escape did not close");
    document.getElementById("tocBtn").click();
    await until(() => !tocPanel.hidden, "TOC reopen for toggle failed");
    document.getElementById("tocBtn").click();
    await until(() => tocPanel.hidden, "TOC toolbar button toggle did not close");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden && readerViewEl.classList.contains("reader-sheet-open"), "annotations panel did not open");
    await delay(220);
    const annBounds = annPanel.getBoundingClientRect();
    if (innerWidth - annBounds.right > 14 || annBounds.bottom > innerHeight - 25 ||
        control("annBtn").getAttribute("aria-expanded") !== "true") throw Error("annotations anchor");
    const mark = selector => annPanel.querySelector(selector);
    if (!mark(".mark-note")?.textContent.includes("回答4")) throw Error("missing saved AI answer");
    mark(".mark-head .edit").click();
    const inline = mark(".mark-editor textarea");
    const fullNote = inline.value + "\n\n**重点**\n- <i>原样显示</i>\n- " + "长文本".repeat(120);
    inline.value = fullNote;
    inline.dispatchEvent(new Event("input"));
    inline.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", metaKey:true, bubbles:true }));
    await until(() => mark(".mark-note strong")?.textContent === "重点", "inline note save failed");
    const note = mark(".mark-note");
    if (note.querySelector("i") || note.querySelectorAll("li").length !== 2 ||
        !note.textContent.endsWith("长文本".repeat(120)) || note.scrollHeight > note.clientHeight + 1 ||
        annPanel.scrollWidth > annPanel.clientWidth + 1) throw Error("unsafe or truncated note");
    mark(".mark-head .star").click();
    await until(() => mark(".mark-head .star.is-fav"), "favorite failed");
    control("marksFav").click();
    if (!mark(".mark-row")) throw Error("favorite filter");
    control("bmBtn").click();
    await delay(220);
    if (annPanel.dataset.scope !== "bm" || annPanel.getBoundingClientRect().left > 14 ||
        annPanel.offsetHeight >= innerHeight / 2 || control("marksEmptyTitle").textContent !== "还没有书签") {
      throw Error("bookmark empty state or anchoring");
    }
    control("marksEmptyAdd").click();
    await until(() => mark(".bm-head .bm-del"), "add bookmark");
    if (control("bmCount").hidden || !control("marksAdd").classList.contains("is-saved")) throw Error("bookmark counter");
    mark(".bm-head .bm-del").click();
    await until(() => control("bmCount").hidden && !mark(".bm-del"), "delete bookmark");
    control("annBtn").click();
    document.getElementById("annClose").click();
    await until(() => annPanel.hidden, "annotations close button failed");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden, "annotations reopen failed");
    viewerEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await until(() => annPanel.hidden, "annotations outside click did not close");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden, "annotations reopen for Escape failed");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await until(() => annPanel.hidden, "annotations Escape did not close");
    document.getElementById("annBtn").click();
    await until(() => !annPanel.hidden, "annotations reopen for toggle failed");
    document.getElementById("annBtn").click();
    await until(() => annPanel.hidden, "annotations toolbar button toggle did not close");
    control("searchBtn").click();
    const query = value => {
      control("searchInput").value = value;
      control("searchInput").dispatchEvent(new Event("input"));
      control("searchInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    };
    document.querySelector('#searchScopeSeg [data-scope="chapter"]').click();
    query("zzzz_no_such_text_zzzz");
    await until(() => !control("searchFallbackBtn").hidden && !control("searchEmpty").hidden, "no chapter fallback");
    control("searchFallbackBtn").click();
    await until(() => control("searchScope").value === "book" && !control("searchEmpty").hidden, "book search fallback");
    control("caseToggle").click();
    control("wordToggle").click();
    query("Sherlock");
    await until(() => document.querySelectorAll(".search-hit").length > 1, "no search hits");
    control("searchNext").click();
    if (!control("searchStatus").textContent.startsWith("2 /")) throw Error("next hit");
    control("searchPrev").click();
    if (!control("searchStatus").textContent.startsWith("1 /")) throw Error("previous hit");
    control("searchSide").click();
    if (control("searchPanel").getBoundingClientRect().left > 16) throw Error("left search dock");
    control("searchClear").click();
    if (!control("searchNext").disabled || !control("searchList").hidden || control("searchInput").value) throw Error("clear search");
    control("searchClose").click();
    await delay(400);
    // Regression: in a real text chapter, creating a highlight and clicking its SVG mark opens #hlBar with delete and removes it.
    const bookId = window.__tauriview.listBooks()[0].id;
    await window.__tauriview.openBook(bookId, target);
    const bodyTextNode = () => {
      for (const f of document.querySelectorAll("#viewer iframe")) {
        const d = f.contentDocument;
        if (!d) continue;
        const p = [...d.querySelectorAll("p")].find(n => n.firstChild?.nodeType === 3 && n.firstChild.textContent.trim().length >= 15);
        if (p) return { doc: d, text: p.firstChild };
      }
      return null;
    };
    const describeReaderState = () => {
      const frames = [...document.querySelectorAll("#viewer iframe")].map((f, idx) => {
        const d = f.contentDocument;
        const ps = d ? [...d.querySelectorAll("p")] : [];
        const matchP = ps.some(n => n.firstChild?.nodeType === 3 && n.firstChild.textContent.trim().length >= 15);
        return {
          idx,
          pCount: ps.length,
          matchP,
          deselectBound: Boolean(d?.__tvDeselectBound),
          linkBound: Boolean(d?.__tvLinkBound),
          text: d?.body?.textContent?.trim().slice(0, 60) ?? "",
        };
      });
      return JSON.stringify({
        readerHidden: document.getElementById("readerView")?.hidden ?? null,
        loadingHidden: document.getElementById("readerLoading")?.hidden ?? null,
        footLeft: document.getElementById("footLeft")?.textContent ?? "",
        footCenter: document.getElementById("footCenter")?.textContent ?? "",
        frames,
      });
    };
    await until(() => {
      const f = bodyTextNode();
      return Boolean(f) &&
        document.getElementById("readerLoading")?.hidden === true &&
        f.doc.__tvDeselectBound === true &&
        f.doc.__tvLinkBound === true;
    }, () => `reopened chapter not ready (paragraph/loading/iframe handlers): ${describeReaderState()}`);
    const found = bodyTextNode();
    const hlRange = found.doc.createRange();
    hlRange.setStart(found.text, 0);
    hlRange.setEnd(found.text, 15);
    found.doc.getSelection().removeAllRanges();
    found.doc.getSelection().addRange(hlRange);
    found.doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await until(() => !document.getElementById("hlBar").hidden, "selection toolbar did not open for highlight test");
    document.querySelector('#hlBar .hl-dot[data-color="1"]').click();
    await until(() => document.querySelector("#viewer .tv-highlight rect")?.getBoundingClientRect().width > 0, "no rendered highlight mark");
    const hlRect = document.querySelector("#viewer .tv-highlight rect");
    const hlBox = hlRect.getBoundingClientRect();
    hlRect.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      clientX: hlBox.left + hlBox.width / 2,
      clientY: hlBox.top + hlBox.height / 2,
    }));
    await until(() => !document.getElementById("hlBar").hidden && !document.getElementById("hlDelete").hidden,
      "clicking existing highlight did not open delete toolbar");
    document.getElementById("hlDelete").click();
    await until(() => document.getElementById("hlBar").hidden && !document.querySelector("#viewer .tv-highlight rect"),
      "deleting highlight from toolbar failed");
    // Start in a multi-paragraph chapter, independent of the cover's text.
    localStorage.setItem("tauriview.mac.speech." + bookId, target);
    window.__TAURI_INTERNALS__ = speechBridge;
    control("listenBtn").click();
    await until(() => control("listenStatus").textContent === "正在朗读", "start listening");
    control("listenPlay").click();
    if (control("listenStatus").textContent !== "已暂停" || control("listenSpeed").value !== "1.25") throw Error("pause/speed");
    if (!control("listenQuote").hidden || !control("listenBanner").hidden) throw Error("default player visibility");
    control("listenMore").click();
    control("listenCaptionToggle").click();
    if (control("listenQuote").offsetHeight !== 36 || !control("listenMenu").hidden) throw Error("caption toggle");
    control("listenSpeedBtn").click();
    document.querySelector('#listenSpeedMenu [data-speed="1.5"]').click();
    if (control("macSpeechRate").value !== "1.5" || !control("listenSpeedMenu").hidden) throw Error("speed menu");
    change("macSpeechRate", "1.25");
    control("listenHide").click();
    if (!control("listenPlayer").hidden || control("listenPill").hidden) throw Error("minimize player");
    control("listenPillExpand").click();
    if (control("listenPlayer").hidden || !control("listenPill").hidden || control("listenSpeedBtn").textContent !== "1.25×") throw Error("expand player");
    const first = control("listenSeek").value;
    if (control("listenNext").disabled) throw Error("expected multiple listening segments");
    await until(() => [...document.querySelectorAll("#viewer iframe")].some(
      f => f.contentDocument?.querySelector(".tv-listen")), "missing follow highlight");
    await delay(150);
    if (calls.length !== 3 || !calls[1].persist) throw Error("prefetch count " + calls.length);
    control("listenPlay").click();
    await until(() => control("listenSeek").value !== first && control("listenStatus").textContent === "正在朗读", "resume playback");
    const continuedText = control("listenQuote").textContent;
    control("listenClose").click();
    control("listenBtn").click();
    await until(() => control("listenStatus").textContent === "正在朗读", "no restored audio");
    if (control("listenQuote").textContent !== continuedText) throw Error("listening progress lost");
    control("listenNext").click();
    const next = control("listenSeek").value;
    control("listenPrev").click();
    await until(() => control("listenStatus").textContent === "正在朗读", "seek didn't resume");
    if (control("listenSeek").value === next || control("listenQuote").textContent !== continuedText) throw Error("stale audio after seek");
    control("listenClose").click();
    if (!control("listenPlayer").hidden) throw Error("player close");
    speechBridge.invoke = async () => { throw Error("测试服务不可用"); };
    control("listenBtn").click();
    await until(() => !control("listenBanner").hidden, "missing voice service guidance");
    if (!control("listenQuote").hidden || control("listenUseSystem").hidden ||
        !control("listenBannerText").textContent.includes("测试服务不可用")) throw Error("error mixed with caption");
    control("listenHide").click();
    control("listenPillClose").click();
    if (!control("listenPill").hidden || !control("listenPlayer").hidden) throw Error("pill close");
    delete window.__TAURI_INTERNALS__;
    await until(() => window.speechSynthesis?.getVoices().some(v => v.localService), "no local voice");
    if (typeof crypto.randomUUID !== "function") throw Error("missing UUID support");
    report("PASS");
  } catch (error) {
    report(String(error) + " " + error.stack);
  }
});
