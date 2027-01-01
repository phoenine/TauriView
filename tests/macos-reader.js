window.addEventListener("load", async () => {
  const report = value => window.webkit.messageHandlers.report.postMessage(value);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(predicate, message) {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await delay(50);
    }
    throw new Error(message);
  }

  try {
    const { openEpub } = await import("tauri://localhost/assets/__READER__");
    await until(() => document.getElementById("setTtsVoice"), "macOS listening settings not initialized");
    if (document.getElementById("winMin") || document.getElementById("setTtsDownload")) {
      throw new Error("Windows controls in macOS build");
    }
    document.getElementById("railSettings").click();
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
    await until(() => window.speechSynthesis?.getVoices().some(v => v.localService), "no local voice");
    if (typeof crypto.randomUUID !== "function") throw Error("missing UUID support");
    report("PASS");
  } catch (error) {
    report(String(error) + " " + error.stack);
  }
});
