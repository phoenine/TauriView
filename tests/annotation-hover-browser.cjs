// Run with NODE_PATH pointing at the bundled Playwright installation.
const { chromium } = require("playwright");
const { expect } = require("playwright/test");
const { spawn } = require("node:child_process");
const path = require("node:path");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const JSZip = require("jszip");
const root = path.resolve(__dirname, "..");
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'tauriview-annotations-'));
const server = spawn(process.execPath, ["--input-type=module", "-e", "import {createServer} from 'vite'; const s = await createServer({server:{port:5187,strictPort:true,watch:null}}); await s.listen();"], {
  cwd: root, windowsHide: true, stdio: "ignore",
});

async function chineseBook() {
  // Synthetic text with a publisher font: the reader's later font override must
  // also move existing annotation rectangles when this chapter is re-created.
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('book.opf', '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">annotation-reflow-test</dc:identifier><dc:title>中文批注排版测试</dc:title><dc:language>zh-CN</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>');
  zip.file('nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>目录</title></head><body><nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol><li><a href="one.xhtml">第一章</a></li><li><a href="two.xhtml">第二章</a></li></ol></nav></body></html>');
  const text = '阅读时可以记录自己的想法，再回到原文核对。不同字体会改变换行与段落的位置，批注应该始终贴合对应文字。';
  for (const [file, title] of [['one.xhtml', '第一章'], ['two.xhtml', '第二章']]) {
    zip.file(file, `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title><style>body { font-family: SimSun; } h2 { margin: 2em 0; } p { text-indent: 2em; }</style></head><body><h2>${title}</h2>${Array.from({ length: 7 }, (_, i) => `<p id="p${i}">${text.repeat(i === 5 ? 1 : 3)}</p>`).join('')}</body></html>`);
  }
  return { name: '中文批注排版测试.epub', mimeType: 'application/epub+zip', buffer: await zip.generateAsync({ type: 'nodebuffer' }) };
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge", headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    const errors = [];
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    page.on("pageerror", (error) => errors.push(error.message));
    for (let attempt = 0; ; attempt++) {
      try { await page.goto("http://127.0.0.1:5187"); break; }
      catch (error) { if (attempt >= 30) throw error; await new Promise((r) => setTimeout(r, 100)); }
    }
    await page.waitForFunction(() => !!window.__tauriview);
    await page.locator("#filePicker").setInputFiles(path.join(root, "tests/fixtures/sherlock.epub"));
    await page.waitForFunction(() => Array.from(document.querySelectorAll("#viewer iframe")).some((f) => f.contentDocument?.body?.textContent.trim().length > 10));
    await page.waitForFunction(() => Array.from(document.querySelectorAll("#viewer iframe")).some((f) => f.getBoundingClientRect().width > 100));
    await page.waitForTimeout(800);

    // No floating preview / modal / note-marker bubble exists in the reader DOM.
    assert.equal(await page.locator("#notePreview, #noteBox, .note-preview, .note-box, .tv-note-marker").count(), 0);

    // TOC chapter labels wrap fully instead of ellipsis truncation.
    await page.locator('#tocBtn').click();
    await page.locator('#tocList .toc-label').first().waitFor();
    const tocStyle = await page.locator('#tocList .toc-label').first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return { whiteSpace: cs.whiteSpace, textOverflow: cs.textOverflow, overflow: cs.overflowX, collapsed: el.scrollWidth > el.clientWidth + 1 };
    });
    assert.equal(tocStyle.whiteSpace, "normal", "TOC labels must wrap");
    assert.notEqual(tocStyle.textOverflow, "ellipsis", "TOC labels must not ellipsis");
    assert.ok(!tocStyle.collapsed, "TOC label text must not be clipped horizontally");
    await page.locator('#tocList .toc-label').filter({ hasText: /scandal/i }).first().click();
    await page.waitForTimeout(800);
    await expect(page.locator('#tocPanel')).toBeHidden();

    // Listening excerpt wraps fully instead of single-line ellipsis.
    const listenQuoteStyle = await page.evaluate(() => {
      const el = document.getElementById("listenQuote");
      el.textContent = "这是一段很长的听书摘录，用来确认它不会再被单行省略号截断，而是完整地自然换行显示。".repeat(4);
      const cs = getComputedStyle(el);
      return { whiteSpace: cs.whiteSpace, textOverflow: cs.textOverflow, overflow: cs.overflowX };
    });
    assert.equal(listenQuoteStyle.whiteSpace, "normal", "listen quote must wrap");
    assert.notEqual(listenQuoteStyle.textOverflow, "ellipsis", "listen quote must not ellipsis");
    await page.evaluate(() => { document.getElementById("listenQuote").textContent = ""; });

    // Select text and click 写批注: the new flow opens the sidebar inline editor directly.
    await page.evaluate(() => {
      const frame = Array.from(document.querySelectorAll("#viewer iframe")).find((f) => f.contentDocument?.body?.textContent.trim().length > 10);
      const doc = frame.contentDocument;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.textContent.trim().length < 80) continue;
        const probe = doc.createRange(); probe.selectNodeContents(node);
        const r = probe.getBoundingClientRect();
        if (r.width > 0 && r.right > 0 && r.left < frame.clientWidth && r.bottom > 0 && r.top < frame.clientHeight) break;
      }
      if (!node) throw new Error("No visible text to annotate");
      const range = doc.createRange(); range.setStart(node, 0); range.setEnd(node, Math.min(node.textContent.length, 120));
      const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      document.getElementById("hlNote").click();
      sel.removeAllRanges();
    });
    await expect(page.locator('#annPanel')).toBeVisible();
    await expect(page.locator('#annList .inline-editor')).toBeVisible();
    assert.equal(await page.locator('.tv-note-marker').count(), 0);
    const markdownNote = "**我的批注**\n第二行 <b>保持纯文本</b>\n\n- **重点一**\n- 重点二\n\n1. 第一步\n2. 第二步\n\n" + "较长的备注内容。".repeat(100);
    const editor = page.locator('#annList .inline-editor');
    await editor.locator('.ie-textarea').fill(markdownNote);
    await editor.locator('[data-act="save"]').click();
    await page.waitForSelector(".tv-highlight.has-note .tv-hl-underline", { state: "attached" });
    await page.mouse.move(640, 20);
    await expect.poll(() => page.locator('.tv-highlight.is-hovered').count()).toBe(0);
    await expect(page.locator('#annList .mark-note strong').first()).toHaveText('我的批注');
    await expect(page.locator('#annList .mark-note ul > li')).toHaveCount(2);
    await expect(page.locator('#annList .mark-note ol > li')).toHaveCount(2);
    assert.equal(await page.locator("#annList .mark-note b").count(), 0);
    const original = await page.evaluate(async () => {
      const storage = await import('/src/shared/storage.ts');
      const book = storage.listBooks()[0];
      return { bookId: book.id, highlight: (await storage.loadAnnotations(book.id))[0] };
    });
    assert.equal(original.highlight.note, markdownNote);

    // Underline styling: has-note mark draws one 1.85px same-color line per rect.
    const underlineInfo = await page.evaluate(() => {
      const group = document.querySelector('.tv-highlight.has-note');
      const rects = Array.from(group.querySelectorAll(':scope > rect'));
      const lines = Array.from(group.querySelectorAll(':scope > line.tv-hl-underline'));
      const style = getComputedStyle(lines[0]);
      const first = { rect: rects[0], line: lines[0] };
      return {
        rects: rects.length,
        lines: lines.length,
        strokeWidth: style.strokeWidth,
        stroke: style.stroke,
        strokeLinecap: style.strokeLinecap,
        pointerEvents: style.pointerEvents,
        first: {
          rx: Number(first.rect.getAttribute("x")), ry: Number(first.rect.getAttribute("y")),
          rw: Number(first.rect.getAttribute("width")), rh: Number(first.rect.getAttribute("height")),
          x1: Number(first.line.getAttribute("x1")), x2: Number(first.line.getAttribute("x2")),
          y1: Number(first.line.getAttribute("y1")), y2: Number(first.line.getAttribute("y2")),
        },
      };
    });
    assert.ok(underlineInfo.rects > 0 && underlineInfo.lines === underlineInfo.rects, "one underline per highlight line");
    assert.equal(underlineInfo.strokeWidth, "1.85px");
    assert.equal(underlineInfo.pointerEvents, "none");
    assert.equal(underlineInfo.strokeLinecap, "round");
    assert.notEqual(underlineInfo.stroke, "none");
    assert.ok(Math.abs(underlineInfo.first.x1 - (underlineInfo.first.rx + 0.5)) < 0.01);
    assert.ok(Math.abs(underlineInfo.first.x2 - (underlineInfo.first.rx + underlineInfo.first.rw - 0.5)) < 0.01);
    assert.ok(Math.abs(underlineInfo.first.y1 - (underlineInfo.first.ry + underlineInfo.first.rh - 0.925)) < 0.01);
    assert.equal(underlineInfo.first.y1, underlineInfo.first.y2);

    // Sidebar: full-text, zero truncation, actions aligned at card bottom, 376px width.
    const sidebarInfo = await page.evaluate(() => {
      const panel = document.getElementById('annPanel');
      const row = panel.querySelector('.mark-row');
      const text = row.querySelector('.mark-text');
      const note = row.querySelector('.mark-note-content');
      const sub = row.querySelector('.mark-sub');
      const foot = row.querySelector('.mark-foot');
      const meta = row.querySelector('.mark-meta');
      const actions = row.querySelector('.mark-actions');
      const read = (el) => {
        const cs = getComputedStyle(el);
        return {
          whiteSpace: cs.whiteSpace, textOverflow: cs.textOverflow, overflow: cs.overflowX,
          lineClamp: cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp'),
          scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
          scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
          rect: el.getBoundingClientRect().toJSON(),
        };
      };
      return {
        panelWidth: panel.getBoundingClientRect().width,
        panelRect: panel.getBoundingClientRect().toJSON(),
        text: read(text), note: read(note), sub: read(sub),
        textPaddingRight: getComputedStyle(text).paddingRight,
        textRect: text.getBoundingClientRect().toJSON(),
        metaRect: meta.getBoundingClientRect().toJSON(),
        actionsRect: actions.getBoundingClientRect().toJSON(),
        footRect: foot.getBoundingClientRect().toJSON(),
      };
    });
    assert.ok(Math.abs(sidebarInfo.panelWidth - 376) < 1, `annotation sidebar width ${sidebarInfo.panelWidth}`);
    assert.ok(Math.abs(sidebarInfo.panelRect.right - (1280 - 12)) < 1.5, "shared/Windows sidebar must dock to the right edge");
    for (const [name, info] of Object.entries({ text: sidebarInfo.text, note: sidebarInfo.note, sub: sidebarInfo.sub })) {
      assert.equal(info.whiteSpace, "normal", `${name} must wrap`);
      assert.ok(info.textOverflow !== "ellipsis", `${name} must not ellipsis`);
      assert.ok(info.lineClamp === "none" || info.lineClamp === "", `${name} line-clamp ${info.lineClamp}`);
      assert.ok(info.scrollHeight <= info.clientHeight + 1, `${name} must not clip vertically`);
      assert.ok(info.scrollWidth <= info.clientWidth + 1, `${name} must not clip horizontally`);
    }
    assert.equal(sidebarInfo.textPaddingRight, "0px", "quote text must use full card width");
    assert.ok(sidebarInfo.textRect.bottom <= sidebarInfo.actionsRect.top + 1, "actions must sit below quote/note");
    assert.ok(Math.abs(sidebarInfo.actionsRect.bottom - sidebarInfo.metaRect.bottom) <= 1.5, "actions aligned to card bottom");
    assert.ok(sidebarInfo.actionsRect.right <= sidebarInfo.footRect.right + 1);

    // Narrow window adaptation keeps the sidebar inside 88vw.
    await page.setViewportSize({ width: 400, height: 840 });
    await page.waitForTimeout(100);
    const narrowWidth = await page.locator('#annPanel').evaluate((el) => el.getBoundingClientRect().width);
    assert.ok(narrowWidth <= 400 * 0.88 + 1, `narrow sidebar width ${narrowWidth}`);
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.waitForTimeout(100);

    // Sidebar hover/link and toolbar buttons are in the card bottom, not overlapping the quote.
    await page.locator('#annClose').click();
    await expect(page.locator('#annPanel')).toBeHidden();

    const alignment = (cfi = original.highlight.cfi) => page.evaluate(async cfi => {
      const { EpubCFI } = await import('/node_modules/.vite/deps/epubjs.js');
      const frame = Array.from(document.querySelectorAll('#viewer iframe')).find(f => f.contentDocument?.body?.textContent.trim().length > 10);
      const expected = Array.from(new EpubCFI(cfi).toRange(frame.contentDocument).getClientRects()).filter(r => r.width > 0 && r.height > 0);
      const offset = frame.getBoundingClientRect();
      const actual = Array.from(document.querySelectorAll('.tv-highlight rect')).map(el => el.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0);
      if (expected.length !== actual.length) return { drift: 10000, expected: expected.length, actual: actual.length };
      return { drift: Math.max(0, ...actual.flatMap((r, i) => [Math.abs(r.left - offset.left - expected[i].left), Math.abs(r.top - offset.top - expected[i].top), Math.abs(r.width - expected[i].width), Math.abs(r.height - expected[i].height)])) };
    }, cfi);
    const underlineAligned = () => page.evaluate(() => {
      const group = document.querySelector('.tv-highlight.has-note');
      if (!group) return { count: 0, drift: 10000 };
      const rects = Array.from(group.querySelectorAll(':scope > rect'));
      const lines = Array.from(group.querySelectorAll(':scope > line.tv-hl-underline'));
      if (lines.length !== rects.length) return { count: lines.length, drift: 10000 };
      const drift = Math.max(0, ...rects.flatMap((rect, i) => {
        const line = lines[i];
        const rx = Number(rect.getAttribute("x")), ry = Number(rect.getAttribute("y"));
        const rw = Number(rect.getAttribute("width")), rh = Number(rect.getAttribute("height"));
        return [
          Math.abs(Number(line.getAttribute("x1")) - (rx + 0.5)),
          Math.abs(Number(line.getAttribute("x2")) - (rx + rw - 0.5)),
          Math.abs(Number(line.getAttribute("y1")) - (ry + rh - 0.925)),
          Math.abs(Number(line.getAttribute("y2")) - (ry + rh - 0.925)),
        ];
      }));
      return { count: lines.length, drift };
    });
    console.log('Highlight baseline:', await alignment());
    assert.ok((await underlineAligned()).drift < 0.02);
    for (let cycle = 0; cycle < 4; cycle++) {
      const before = await page.locator('#footLeft').textContent();
      await page.mouse.move(1100, 550);
      await page.mouse.wheel(0, 600); await page.waitForTimeout(430);
      const afterNext = await page.locator('#footLeft').textContent();
      assert.notEqual(afterNext, before, 'wheel must actually advance a page');
      const forward = await alignment();
      console.log('Forward alignment:', forward);
      if (forward.drift >= 2) await page.screenshot({ path: path.join(output, 'forward-drift.png') });
      assert.ok(forward.drift < 2, `Highlight drift on forward page: ${forward.drift}px`);
      assert.ok((await underlineAligned()).drift < 0.02, "underline must follow reflow");
      await page.mouse.wheel(0, -600); await page.waitForTimeout(430);
      const result = await alignment();
      console.log('Wheel cycle', cycle + 1, { before, afterNext, afterBack: await page.locator('#footLeft').textContent(), ...result });
      if (result.drift >= 2) await page.screenshot({ path: path.join(output, 'wheel-drift.png') });
      assert.ok(result.drift < 2, `Highlight drift after wheel pagination: ${result.drift}px`);
      assert.ok((await underlineAligned()).drift < 0.02, "underline must follow wheel pagination");
    }
    for (let cycle = 0; cycle < 3; cycle++) {
      await page.mouse.move(1100, 550);
      await page.mouse.wheel(0, -600); await page.waitForTimeout(550);
      await page.mouse.wheel(0, 600); await page.waitForTimeout(550);
      const result = await alignment();
      console.log('Chapter boundary cycle', cycle + 1, result);
      if (result.drift >= 2) await page.screenshot({ path: path.join(output, 'chapter-drift.png') });
      assert.ok(result.drift < 2, `Highlight drift after chapter re-entry: ${result.drift}px`);
      assert.ok((await underlineAligned()).drift < 0.02, "underline must follow chapter re-entry");
    }

    const rects = await page.locator(".tv-highlight rect").evaluateAll((nodes) => nodes.map((n) => {
      const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };
    }).filter((r) => r.width > 0 && r.x >= 0 && r.x < innerWidth && r.y > 0 && r.y < innerHeight));
    assert.ok(rects.length, "A visible highlight must be painted");
    const hover = async (r) => page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
    await hover(rects[0]);
    await expect.poll(() => page.locator('.tv-highlight.is-hovered').count()).toBe(1);
    await page.waitForTimeout(180);
    // Hover only deepens the underline; no preview popover or modal appears over the text.
    assert.equal(await page.locator('#notePreview, #noteBox, .note-preview, .note-box').count(), 0);
    const hoverStroke = await page.locator('.tv-highlight.is-hovered .tv-hl-underline').first().evaluate((el) => getComputedStyle(el).strokeWidth);
    assert.equal(hoverStroke, "2.3px");
    await page.mouse.move(10, 10);
    await expect.poll(() => page.locator('.tv-highlight.is-hovered').count()).toBe(0);

    // Open sidebar: text hover works through the outer hit-test and links card + underline; card hover also links.
    await page.locator('#annBtn').click();
    await expect(page.locator('#annPanel')).toBeVisible();
    const openHover = await page.evaluate(() => {
      const r = Array.from(document.querySelectorAll('.tv-highlight rect')).map((el) => el.getBoundingClientRect())
        .find((rect) => rect.width > 10 && rect.right < 880 && rect.top > 100);
      return r ? [r.left + r.width / 2, r.top + r.height / 2] : null;
    });
    assert.ok(openHover, "need an uncovered text highlight for drawer-open hover");
    await page.mouse.move(10, 10);
    await page.mouse.move(openHover[0], openHover[1]);
    await expect.poll(() => page.locator('#annList .is-hover-linked').count()).toBe(1);
    await expect.poll(() => page.locator('.tv-highlight.is-hovered').count()).toBe(1);
    await page.mouse.move(10, 10);
    await expect.poll(() => page.locator('#annList .is-hover-linked').count()).toBe(0);
    await page.locator('#annList .mark-row').hover();
    await expect.poll(() => page.locator('.tv-highlight.is-hovered').count()).toBe(1);
    await page.mouse.move(10, 10);
    await page.locator('#annClose').click();

    // Click a highlight: existing #hlBar opens with edit-note affordance, never a modal.
    const line = await page.locator('.tv-highlight rect').first().boundingBox();
    await page.mouse.click(line.x + line.width / 2, line.y + line.height / 2);
    await expect(page.locator('#hlBar')).toBeVisible();
    await expect(page.locator('#hlNoteLabel')).toHaveText("编辑批注");
    await expect(page.locator('#hlNoteDot')).toBeVisible();
    await expect(page.locator('#hlDelete')).toBeVisible();
    await page.waitForTimeout(300);
    await expect(page.locator('#hlBar')).toBeVisible();
    // Click edit note -> sidebar inline editor with existing content.
    await page.locator('#hlNote').click();
    await expect(page.locator('#hlBar')).toBeHidden();
    await expect(page.locator('#annPanel')).toBeVisible();
    await expect(page.locator('#annList .inline-editor .ie-textarea')).toHaveValue(markdownNote);
    await page.locator('#annList .inline-editor .ie-textarea').fill("修改后的备注");
    await page.locator('#annList .inline-editor [data-act="save"]').click();
    await expect(page.locator('#annList .mark-note')).toContainText("修改后的备注");
    await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
    await expect(page.locator('#annList .mark-edit')).toBeFocused();
    await page.locator('#annClose').click();

    // Double-click shortcut opens the sidebar inline editor directly.
    await page.mouse.dblclick(line.x + line.width / 2, line.y + line.height / 2);
    await expect(page.locator('#annPanel')).toBeVisible();
    await expect(page.locator('#annList .inline-editor')).toBeVisible();
    await expect(page.locator('#hlBar')).toBeHidden();
    await expect(page.locator('#annList .inline-editor .ie-textarea')).toBeFocused();
    // Escape first cancels inline edit (panel stays), second closes the panel.
    await page.keyboard.press("Escape");
    await expect(page.locator('#annList .inline-editor')).toHaveCount(0);
    await expect(page.locator('#annPanel')).toBeVisible();
    await expect(page.locator('#annList .mark-edit')).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator('#annPanel')).toBeHidden();

    // Theme palettes: card and inline editor stay readable and distinct in all four paper themes.
    const backgrounds = [];
    for (const theme of ['light', 'sepia', 'sage', 'dark']) {
      await page.mouse.move(10, 10);
      await page.locator('#readerSettings').click();
      await page.locator(`.theme-dot[data-theme="${theme}"]`).click();
      if (await page.locator('#settingsPop').isVisible()) await page.locator('#readerSettings').click();
      await page.evaluate(({ bookId, cfi }) => window.__tauriview.openBook(bookId, cfi), { bookId: original.bookId, cfi: original.highlight.cfi });
      await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
      await page.locator('#annBtn').click();
      await expect(page.locator('#annPanel')).toBeVisible();
      const colors = await page.evaluate(() => {
        const rgb = (text) => {
          const nums = (text.match(/[\d.]+/g) || []).map(Number);
          return text.startsWith('color(') ? nums.slice(0, 3).map((v) => v * 255) : nums.slice(0, 3);
        };
        const luminance = (arr) => arr.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
        const ratio = (fg, bg) => { const a = luminance(rgb(fg)), b = luminance(rgb(bg)); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); };
        const panel = getComputedStyle(document.getElementById('annPanel'));
        const card = getComputedStyle(document.querySelector('#annList .mark-row'));
        const note = getComputedStyle(document.querySelector('#annList .mark-note'));
        const text = getComputedStyle(document.querySelector('#annList .mark-text'));
        return {
          panelBg: panel.backgroundColor,
          cardBg: card.backgroundColor,
          note: { bg: panel.backgroundColor, fg: note.color, contrast: ratio(note.color, panel.backgroundColor) },
          text: { bg: panel.backgroundColor, fg: text.color, contrast: ratio(text.color, panel.backgroundColor) },
        };
      });
      backgrounds.push(colors.panelBg);
      assert.ok(colors.note.contrast >= 4.5, `${theme}: note contrast ${colors.note.contrast}`);
      assert.ok(colors.text.contrast >= 4.5, `${theme}: text contrast ${colors.text.contrast}`);
      await page.locator('#annList .mark-edit').click();
      await expect(page.locator('#annList .inline-editor')).toBeVisible();
      const editorColors = await page.evaluate(() => {
        const rgb = (text) => {
          const nums = (text.match(/[\d.]+/g) || []).map(Number);
          return text.startsWith('color(') ? nums.slice(0, 3).map((v) => v * 255) : nums.slice(0, 3);
        };
        const luminance = (arr) => arr.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
        const ratio = (fg, bg) => { const a = luminance(rgb(fg)), b = luminance(rgb(bg)); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); };
        const ta = document.querySelector('#annList .ie-textarea');
        const cs = getComputedStyle(ta);
        return { bg: cs.backgroundColor, fg: cs.color, contrast: ratio(cs.color, cs.backgroundColor) };
      });
      assert.ok(editorColors.contrast >= 4.5, `${theme}: editor contrast ${editorColors.contrast}`);
      await page.screenshot({ path: path.join(output, `sidebar-${theme}.png`) });
      await page.locator('#annList .inline-editor [data-act="cancel"]').click();
      await page.locator('#annClose').click();
    }
    assert.equal(new Set(backgrounds).size, 4);

    // Restore light theme for the remaining checks.
    await page.locator('#readerSettings').click();
    await page.locator('.theme-dot[data-theme="light"]').click();
    if (await page.locator('#settingsPop').isVisible()) await page.locator('#readerSettings').click();
    await page.evaluate(({ bookId, cfi }) => window.__tauriview.openBook(bookId, cfi), { bookId: original.bookId, cfi: original.highlight.cfi });
    await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();

    // Clearing note via inline editor removes underline but keeps the pure highlight.
    await page.locator('#annBtn').click();
    await page.locator('#annList .mark-edit').click();
    await page.locator('#annList .inline-editor .ie-textarea').fill('   ');
    await page.locator('#annList .inline-editor [data-act="save"]').click();
    await expect(page.locator('#annList .mark-note')).toHaveCount(0);
    await expect(page.locator('.tv-highlight.has-note')).toHaveCount(0);
    assert.equal(await page.locator('.tv-hl-underline').count(), 0);
    await expect(page.locator('.tv-highlight')).toHaveCount(1);
    await page.locator('#annClose').click();

    // Clicking pure highlight -> hlBar shows 添加批注 without dot; adding note via sidebar restores underline.
    await page.mouse.click(line.x + line.width / 2, line.y + line.height / 2);
    await expect(page.locator('#hlBar')).toBeVisible();
    await expect(page.locator('#hlNoteLabel')).toHaveText("添加批注");
    await expect(page.locator('#hlNoteDot')).toBeHidden();
    await page.locator('#hlNote').click();
    await expect(page.locator('#annList .inline-editor .ie-textarea')).toHaveValue("");
    await page.locator('#annList .inline-editor .ie-textarea').fill("重新补充批注");
    await page.locator('#annList .inline-editor [data-act="save"]').click();
    await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
    const restored = await page.evaluate(async bookId => (await (await import('/src/shared/storage.ts')).loadAnnotations(bookId))[0], original.bookId);
    assert.equal(restored.cfi, original.highlight.cfi); assert.equal(restored.text, original.highlight.text);

    // Failed save must keep the editor open with the draft and recover on retry.
    await page.locator('#annList .mark-edit').click();
    await page.locator('#annList .inline-editor .ie-textarea').fill("失败保留草稿");
    await page.evaluate(() => {
      window.__origSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (String(key).includes("books/sync/books/")) throw new Error("disk full");
        return window.__origSetItem.call(this, key, value);
      };
    });
    page.once('dialog', async (dialog) => { await dialog.accept(); });
    await page.locator('#annList .inline-editor [data-act="save"]').click();
    await expect(page.locator('#annList .inline-editor .ie-textarea')).toHaveValue("失败保留草稿");
    await expect(page.locator('#annList .inline-editor .ie-textarea')).toHaveJSProperty('readOnly', false);
    await expect(page.locator('#annList .inline-editor [data-act="save"]')).toBeEnabled();
    await expect(page.locator('#annList .inline-editor [data-act="save"]')).toHaveText("保存");
    const afterFailedSave = await page.evaluate(async bookId => (await (await import('/src/shared/storage.ts')).loadAnnotations(bookId))[0], original.bookId);
    assert.equal(afterFailedSave.note, "重新补充批注", "failed save must not change persisted note");
    await page.evaluate(() => { Storage.prototype.setItem = window.__origSetItem; });
    await page.locator('#annList .inline-editor [data-act="save"]').click();
    await expect(page.locator('#annList .mark-note')).toContainText("失败保留草稿");
    const afterRetrySave = await page.evaluate(async bookId => (await (await import('/src/shared/storage.ts')).loadAnnotations(bookId))[0], original.bookId);
    assert.equal(afterRetrySave.note, "失败保留草稿");

    // Switching books while a save is in flight binds the write to the original book and leaves the new view clean.
    await expect(page.locator('#annPanel')).toBeVisible();
    await page.locator('#annList .mark-edit').click();
    await page.locator('#annList .inline-editor .ie-textarea').fill("切换书保存");
    await page.evaluate(() => {
      document.querySelector('#annList .inline-editor [data-act="save"]').click();
      window.__tauriview.showLibrary();
    });
    await expect(page.locator('#libraryView')).toBeVisible();
    await expect.poll(async () => page.evaluate(async bookId => {
      const s = await import('/src/shared/storage.ts');
      return (await s.loadAnnotations(bookId))[0]?.note ?? null;
    }, original.bookId)).toBe("切换书保存");
    await expect(page.locator('#annPanel')).toBeHidden();
    await page.evaluate(async bookId => window.__tauriview.openBook(bookId), original.bookId);
    await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
    await page.locator('#annBtn').click();
    await expect(page.locator('#annPanel')).toBeVisible();
    await page.locator('#annList .mark-edit').click();

    // Favorite then delete (serialized per annotation) must not leave a delete-vs-edit conflict.
    await expect(page.locator('#annPanel')).toBeVisible();
    const inlineStar = page.locator('#annList .inline-editor .ie-toolbar .mark-star');
    await expect(inlineStar).toHaveAttribute('aria-pressed', 'false');
    await inlineStar.click();
    await expect(inlineStar).toHaveAttribute('aria-pressed', 'true');
    await expect(inlineStar).toHaveAttribute('aria-label', '取消收藏');
    const afterFav = await page.evaluate(async bookId => (await (await import('/src/shared/storage.ts')).loadAnnotations(bookId))[0], original.bookId);
    assert.equal(afterFav.fav, true);
    assert.equal(afterFav.sync?.conflict, undefined);
    await page.locator('#annList .inline-editor [data-act="del"]').click();
    await expect(page.locator('.tv-highlight')).toHaveCount(0);
    await expect(page.locator('.tv-hl-underline')).toHaveCount(0);
    await expect(page.locator('#annList .mark-row')).toHaveCount(0);
    const afterDelete = await page.evaluate(async bookId => (await (await import('/src/shared/storage.ts')).loadAnnotations(bookId)), original.bookId);
    assert.equal(afterDelete.length, 0, "favorite-then-delete must remove the annotation cleanly");
    // Create a fresh highlight, then reproduce a cross-device note conflict with a long unbroken version.
    await page.locator('#annClose').click();
    await page.evaluate(() => {
      const frame = Array.from(document.querySelectorAll("#viewer iframe")).find((f) => f.contentDocument?.body?.textContent.trim().length > 10);
      const doc = frame.contentDocument;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.textContent.trim().length < 80) continue;
        const probe = doc.createRange(); probe.selectNodeContents(node);
        const r = probe.getBoundingClientRect();
        if (r.width > 0 && r.right > 0 && r.left < frame.clientWidth && r.bottom > 0 && r.top < frame.clientHeight) break;
      }
      const range = doc.createRange(); range.setStart(node, 3); range.setEnd(node, Math.min(node.textContent.length, 100));
      const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      document.getElementById("hlNote").click();
      sel.removeAllRanges();
    });
    await expect(page.locator('#annList .inline-editor')).toBeVisible();
    await page.locator('#annList .inline-editor .ie-textarea').fill("冲突基础");
    await page.locator('#annList .inline-editor [data-act="save"]').click();
    await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
    const conflictData = await page.evaluate(async () => {
      const s = await import('/src/shared/storage.ts');
      const b = s.listBooks()[0].id;
      const h = (await s.loadAnnotations(b))[0];
      const base = h.sync.noteVersions.map((v) => v.revId);
      const longNote = "X".repeat(200) + "甲版本";
      await s.editAnnotation(b, h.id, { note: longNote }, base);
      await s.editAnnotation(b, h.id, { note: "乙版本" }, base);
      await window.__tauriview.openBook(b, h.cfi);
      return { bookId: b, id: h.id, cfi: h.cfi, longNote };
    });
    await expect(page.locator('.tv-highlight.has-conflict .tv-hl-underline').first()).toBeAttached();
    await page.locator('#annBtn').click();
    await expect(page.locator('#annPanel .mark-conflict')).toBeVisible();
    const conflictOverflow = await page.evaluate(() => {
      const panel = document.getElementById('annPanel');
      const list = document.getElementById('annList');
      const row = panel.querySelector('.mark-row');
      const versions = Array.from(panel.querySelectorAll('.mark-version')).map((el) => ({
        sw: el.scrollWidth, cw: el.clientWidth,
        spans: Array.from(el.querySelectorAll('span')).map((span) => ({ sw: span.scrollWidth, cw: span.clientWidth })),
      }));
      return { panel: [panel.clientWidth, panel.scrollWidth], list: [list.clientWidth, list.scrollWidth], row: [row.clientWidth, row.scrollWidth], versions };
    });
    assert.ok(conflictOverflow.panel[1] <= conflictOverflow.panel[0] + 1, "conflict panel must not overflow horizontally");
    assert.ok(conflictOverflow.list[1] <= conflictOverflow.list[0] + 1, "conflict list must not overflow horizontally");
    assert.ok(conflictOverflow.row[1] <= conflictOverflow.row[0] + 1, "conflict row must not overflow horizontally");
    for (const version of conflictOverflow.versions) {
      assert.ok(version.sw <= version.cw + 1, "conflict version row must wrap long text");
      for (const span of version.spans) assert.ok(span.sw <= span.cw + 1, "conflict version text must wrap long text");
    }
    await page.locator('#annList .mark-edit').click();
    await expect(page.locator('#annList .inline-editor .ie-textarea')).toHaveValue(/X{200}甲版本/);
    const conflictRead = () => page.evaluate(async bookId => {
      const s = await import('/src/shared/storage.ts');
      const h = (await s.loadAnnotations(bookId))[0];
      return { conflict: h?.sync?.conflict ?? null, versions: (h?.sync?.noteVersions ?? []).map((v) => v.note), fav: h?.fav, color: h?.color, note: h?.note };
    }, conflictData.bookId);
    const initialConflict = await conflictRead();
    assert.equal(initialConflict.conflict?.kind, "note-diverged");
    assert.equal(initialConflict.versions.length, 2);
    // Favorite / color while conflicted are staged only and must keep both heads and the conflict marker.
    const editorFav = page.locator('#annList .inline-editor .ie-toolbar .mark-star');
    await editorFav.click();
    await expect(editorFav).toHaveAttribute('aria-pressed', 'true');
    const afterConflictFav = await conflictRead();
    assert.equal(afterConflictFav.conflict?.kind, "note-diverged", "favorite must not merge conflict versions");
    assert.equal(afterConflictFav.versions.length, 2);
    await page.locator('#annList .inline-editor .ed-dot[data-color="3"]').click();
    await expect(page.locator('#annList .inline-editor .ed-dot[data-color="3"]')).toHaveClass(/active/);
    const afterConflictColor = await conflictRead();
    assert.equal(afterConflictColor.conflict?.kind, "note-diverged", "color change must not merge conflict versions");
    assert.equal(afterConflictColor.versions.length, 2);
    assert.equal(await page.locator('#annList .mark-conflict').count(), 1);
    // Explicit version pick resolves the conflict and commits the staged favorite/color.
    const pickedNote = initialConflict.versions[0];
    await page.locator('#annList .mark-version button').first().click();
    await expect(page.locator('#annList .mark-conflict')).toHaveCount(0);
    await expect.poll(async () => (await conflictRead()).conflict).toBeNull();
    const merged = await conflictRead();
    assert.equal(merged.note, pickedNote);
    assert.equal(merged.color, "3");
    assert.equal(merged.fav, true);
    assert.equal(await page.locator('.tv-highlight.has-conflict').count(), 0);
    await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
    // delete-vs-edit: 保留修改 resolves conflict and applies staged favorite toggled in the editor.
    await page.evaluate(async (bookId) => {
      const s = await import('/src/shared/storage.ts');
      const h = (await s.loadAnnotations(bookId))[0];
      const base = h.sync.noteVersions.map((v) => v.revId);
      await s.editAnnotation(bookId, h.id, { note: "保留的修改" }, base);
      await s.deleteAnnotation(bookId, h.id, base);
      await window.__tauriview.openBook(bookId, h.cfi);
    }, conflictData.bookId);
    await expect(page.locator('.tv-highlight.has-conflict').first()).toBeAttached();
    await page.locator('#annBtn').click();
    await expect(page.locator('#annList .mark-conflict')).toBeVisible();
    await page.locator('#annList .mark-edit').click();
    const keepFav = page.locator('#annList .inline-editor .ie-toolbar .mark-star');
    await keepFav.click();
    await expect(keepFav).toHaveAttribute('aria-pressed', 'true');
    await keepFav.click();
    await expect(keepFav).toHaveAttribute('aria-pressed', 'false');
    const beforeKeep = await conflictRead();
    assert.equal(beforeKeep.conflict?.kind, "delete-vs-edit", "favorite must not resolve delete-vs-edit conflict");
    await page.locator('#annList .mark-conflict-actions button').filter({ hasText: "保留修改" }).click();
    await expect(page.locator('#annList .mark-conflict')).toHaveCount(0);
    await expect.poll(async () => (await conflictRead()).conflict).toBeNull();
    const kept = await conflictRead();
    assert.equal(kept.note, "保留的修改");
    assert.equal(kept.fav, false);
    await page.locator('#annList .mark-del').click();
    await expect(page.locator('.tv-highlight')).toHaveCount(0);
    await expect.poll(async () => (await conflictRead()).conflict).toBe(null);
    assert.equal((await page.evaluate(async bookId => (await (await import('/src/shared/storage.ts')).loadAnnotations(bookId)).length, conflictData.bookId)), 0);
    await page.evaluate(() => window.__tauriview.showLibrary());
    assert.equal(await page.locator("#notePreview, #noteBox, .note-preview, .note-box").count(), 0);

    // Exercise a Chinese chapter with publisher typography, without depending on
    // any private book. Cross-chapter navigation destroys and reattaches marks.
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.evaluate(() => localStorage.setItem('tauriview.typography', JSON.stringify({ fontSize: 110, font: 'system', theme: 'light', lineHeight: 1.7 })));
    await page.reload();
    await page.waitForFunction(() => !!window.__tauriview);
    await page.locator('#filePicker').setInputFiles(await chineseBook());
    await page.waitForFunction(() => window.__tauriview.listBooks().some(b => b.title === '中文批注排版测试'));
    const id = await page.evaluate(() => window.__tauriview.listBooks().find(b => b.title === '中文批注排版测试').id);
    await page.evaluate(id => window.__tauriview.openBook(id, 'two.xhtml'), id);
    await page.waitForFunction(() => [...document.querySelectorAll('#viewer iframe')].some(f => f.contentDocument?.title === '第二章'));
    const chinese = await page.evaluate(async id => {
      const { EpubCFI } = await import('/node_modules/.vite/deps/epubjs.js');
      const doc = [...document.querySelectorAll('#viewer iframe')].find(f => f.contentDocument?.title === '第二章').contentDocument;
      const range = doc.createRange(); range.selectNodeContents(doc.getElementById('p1'));
      const note = { id: 'reflow-note', cfi: new EpubCFI(range, '/6/4').toString(), text: range.toString(), color: '1', note: '跨章节批注', createdAt: Date.now(), updatedAt: Date.now() };
      await (await import('/src/shared/storage.ts')).saveAnnotations(id, [note]);
      await window.__tauriview.openBook(id, note.cfi);
      return note;
    }, id);
    await expect.poll(async () => (await alignment(chinese.cfi)).drift).toBeLessThan(2);
    await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
    assert.ok((await underlineAligned()).drift < 0.02);
    for (let cycle = 0; cycle < 3; cycle++) {
      await page.mouse.move(1100, 550);
      await page.mouse.wheel(0, -600); await page.waitForTimeout(550);
      assert.equal(await page.evaluate(() => [...document.querySelectorAll('#viewer iframe')].some(f => f.contentDocument?.title === '第二章')), false, 'wheel must leave the annotated chapter');
      await page.mouse.wheel(0, 600); await page.waitForTimeout(550);
      await expect.poll(async () => (await alignment(chinese.cfi)).drift).toBeLessThan(2);
      await expect(page.locator('.tv-highlight.has-note .tv-hl-underline').first()).toBeAttached();
      assert.ok((await underlineAligned()).drift < 0.02);
      assert.equal(await page.locator('.tv-note-marker').count(), 0);
    }
    // Multi-paragraph selection (adjacent </p><p> with no source whitespace): every text line gets fill + underline,
    // and the anchor persists even though Range.toString() omits the block separator.
    await page.evaluate(() => {
      const frame = [...document.querySelectorAll('#viewer iframe')].find((f) => f.contentDocument?.title === '第二章');
      const doc = frame.contentDocument;
      const range = doc.createRange();
      range.setStart(doc.getElementById('p0').firstChild, 8);
      range.setEnd(doc.getElementById('p6').firstChild, 24);
      const sel = doc.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      document.getElementById('hlNote').click();
      sel.removeAllRanges();
    });
    await expect(page.locator('#annPanel .inline-editor')).toBeVisible();
    await page.locator('#annPanel .ie-textarea').fill('跨段落下划线');
    await page.locator('#annPanel [data-act="save"]').click();
    await expect(page.locator('.tv-highlight.has-note')).toHaveCount(2);
    const crossPersisted = await page.evaluate(async bookId => {
      const s = await import('/src/shared/storage.ts');
      const list = await s.loadAnnotations(bookId);
      const cross = list.find((h) => h.note === '跨段落下划线');
      return cross ? { pending: Boolean(cross.sync?.pending), cfi: cross.cfi, textLength: cross.text.length } : null;
    }, id);
    assert.ok(crossPersisted, "cross-paragraph highlight must persist with its note");
    assert.equal(crossPersisted.pending, false, "cross-paragraph anchor must locate instead of turning pending");
    assert.ok(crossPersisted.textLength > 700);
    await page.locator('#annClose').click();
    const crossLineReport = () => page.evaluate(() => {
      const frame = [...document.querySelectorAll('#viewer iframe')].find((f) => f.contentDocument?.title === '第二章');
      if (!frame) return { ok: false, reason: 'iframe missing' };
      const doc = frame.contentDocument;
      const p0 = doc.getElementById('p0');
      const p6 = doc.getElementById('p6');
      if (!p0?.firstChild || !p6?.firstChild) return { ok: false, reason: 'paragraph missing' };
      const range = doc.createRange();
      range.setStart(p0.firstChild, 8);
      range.setEnd(p6.firstChild, 24);
      const fr = frame.getBoundingClientRect();
      const expected = [];
      const walker = doc.createTreeWalker(doc.body, 4);
      let node;
      while ((node = walker.nextNode())) {
        if (!range.intersectsNode(node)) continue;
        const start = node === range.startContainer ? range.startOffset : 0;
        const end = node === range.endContainer ? range.endOffset : node.data.length;
        if (end <= start || !node.data.slice(start, end).trim()) continue;
        const sub = doc.createRange();
        sub.setStart(node, start);
        sub.setEnd(node, end);
        for (const rect of Array.from(sub.getClientRects())) {
          if (rect.width > 0.5 && rect.height > 0.5) {
            expected.push({ left: rect.left + fr.left, top: rect.top + fr.top, width: rect.width, height: rect.height });
          }
        }
      }
      const groups = Array.from(document.querySelectorAll('.tv-highlight.has-note'));
      groups.sort((a, b) => b.querySelectorAll(':scope > line.tv-hl-underline').length - a.querySelectorAll(':scope > line.tv-hl-underline').length);
      const group = groups[0];
      if (!group) return { ok: false, reason: 'highlight group missing' };
      const rectEls = Array.from(group.querySelectorAll(':scope > rect'));
      const lines = Array.from(group.querySelectorAll(':scope > line.tv-hl-underline'));
      const rects = rectEls.map((el) => el.getBoundingClientRect()).filter((rect) => rect.width > 0.5 && rect.height > 0.5);
      const byPosition = (a, b) => (a.top - b.top) || (a.left - b.left);
      expected.sort(byPosition);
      rects.sort(byPosition);
      const lineMatch = lines.length === rectEls.length && lines.every((line, i) => {
        const rx = Number(rectEls[i].getAttribute('x'));
        const ry = Number(rectEls[i].getAttribute('y'));
        const rw = Number(rectEls[i].getAttribute('width'));
        const rh = Number(rectEls[i].getAttribute('height'));
        return Math.abs(Number(line.getAttribute('x1')) - (rx + 0.5)) < 0.02
          && Math.abs(Number(line.getAttribute('x2')) - (rx + rw - 0.5)) < 0.02
          && Math.abs(Number(line.getAttribute('y1')) - (ry + rh - 0.925)) < 0.02;
      });
      const heights = rects.map((rect) => rect.height);
      const maxHeight = Math.max(...heights);
      const minHeight = Math.min(...heights);
      if (expected.length !== rects.length || lines.length !== rects.length) {
        return { ok: false, reason: `counts expected=${expected.length} rects=${rects.length} lines=${lines.length} maxHeight=${maxHeight}` };
      }
      let drift = 0;
      for (let i = 0; i < expected.length; i++) {
        drift = Math.max(drift,
          Math.abs(expected[i].left - rects[i].left),
          Math.abs(expected[i].top - rects[i].top),
          Math.abs(expected[i].width - rects[i].width),
          Math.abs(expected[i].height - rects[i].height));
      }
      return {
        ok: drift < 1.5 && lineMatch && maxHeight < 45 && expected.length > 15,
        count: rects.length, lines: lines.length, drift, minHeight, maxHeight,
        distinctTops: new Set(rects.map((rect) => Math.round(rect.top))).size,
        lineMatch,
      };
    });
    await expect.poll(async () => (await crossLineReport()).ok).toBe(true);
    const crossReport = await crossLineReport();
    console.log('Cross-paragraph lines:', crossReport);
    assert.ok(crossReport.count > 15, "cross-paragraph selection must draw many per-line boxes");
    assert.ok(crossReport.maxHeight < 45, "no block-height rectangle remains for multi-paragraph selection");
    assert.ok(crossReport.distinctTops > 10, "underline covers many distinct text lines across paragraphs");
    assert.ok(crossReport.lineMatch, "one underline per text line box");
    // Reflow after viewport resize recomputes every line box from the original CFI range.
    await page.setViewportSize({ width: 1024, height: 840 });
    await page.waitForTimeout(1200);
    await expect.poll(async () => (await crossLineReport()).ok, { timeout: 10000 }).toBe(true);
    const reflowed = await crossLineReport();
    console.log('Cross-paragraph after resize:', reflowed);
    assert.ok(reflowed.drift < 1.5 && reflowed.lineMatch);
    // Page-turn reflow also recomputes the line boxes (including columns that move off-screen).
    for (let cycle = 0; cycle < 2; cycle++) {
      await page.mouse.move(600, 500);
      await page.mouse.wheel(0, 600); await page.waitForTimeout(650);
      await expect.poll(async () => (await crossLineReport()).ok, { timeout: 8000 }).toBe(true);
      await page.mouse.wheel(0, -600); await page.waitForTimeout(650);
      await expect.poll(async () => (await crossLineReport()).ok, { timeout: 8000 }).toBe(true);
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, checks: 'underline, hover/no-overlay, sidebar inline editing, double-click, full-text sidebar/TOC/listen, footer alignment, four themes, conflict staging, reflow and stable CFIs', output }));
  } finally {
    await browser?.close(); server.kill();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
