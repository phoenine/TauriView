import {
  buildIssueUrl,
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  parseReleaseNotesLines,
} from "./issue-template";
import {
  applyReadyUpdate,
  checkForUpdates,
  getAppRuntimeInfo,
  openAboutUrl,
  startUpdateDownload,
  subscribeUpdater,
  type UpdateSnapshot,
} from "./updater";

const $ = <T extends HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

export interface AboutUIOptions {
  getAutoCheckUpdate(): boolean;
  setAutoCheckUpdate(enabled: boolean): void;
  prepareBeforeRestart(): Promise<void>;
}

let wired = false;
let notesExpanded = true;
let copyResetTimer: number | undefined;
let aboutToastTimer: number | undefined;

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCheckedTime(ts: number | null): string {
  if (!ts) return "尚未检查";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `今天 ${hh}:${mm}`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

function formatPublishedDate(raw: string | null): string {
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day} 发布`;
}

function showAboutFeedback(text: string): void {
  const el = $("aboutInlineNotice");
  if (!el) return;
  window.clearTimeout(aboutToastTimer);
  el.textContent = text;
  el.hidden = false;
  aboutToastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 回退到 execCommand */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function renderStatusPill(cls: string, label: string, spinning = false): void {
  const pill = $("aboutUpdatePill");
  if (!pill) return;
  pill.className = `about-status-pill ${cls}`;
  pill.replaceChildren();
  if (spinning) {
    const sp = document.createElement("span");
    sp.className = "about-mini-spin";
    sp.setAttribute("aria-hidden", "true");
    pill.appendChild(sp);
  }
  pill.appendChild(document.createTextNode(label));
}

function renderReleaseNotes(notes: string | null): void {
  const list = $("aboutReleaseNotesList");
  const wrap = $("aboutNotesWrap");
  if (!list || !wrap) return;
  const lines = parseReleaseNotesLines(notes);
  if (!lines.length) {
    wrap.hidden = true;
    list.replaceChildren();
    return;
  }
  wrap.hidden = false;
  const nodes = lines.map((line) => {
    const li = document.createElement("li");
    li.textContent = line;
    return li;
  });
  list.replaceChildren(...nodes);
  list.hidden = !notesExpanded;
}

function renderSnapshot(snap: UpdateSnapshot): void {
  const verEl = $("setVersion");
  if (verEl) verEl.textContent = `v${snap.currentVersion}`;

  const hasNotice = snap.kind === "available" || snap.kind === "ready";
  const railDot = $("railAboutDot");
  const navDot = $("settingsAboutDot");
  if (railDot) railDot.hidden = !hasNotice;
  if (navDot) navDot.hidden = !hasNotice;

  const panelChecking = $("aboutPanelChecking");
  const panelAvailable = $("aboutPanelAvailable");
  const panelDownloading = $("aboutPanelDownloading");
  const panelReady = $("aboutPanelReady");
  const panelError = $("aboutPanelError");
  if (panelChecking) panelChecking.hidden = snap.kind !== "checking";
  if (panelAvailable) panelAvailable.hidden = snap.kind !== "available";
  if (panelDownloading) {
    panelDownloading.hidden = snap.kind !== "downloading" && snap.kind !== "verifying";
  }
  if (panelReady) panelReady.hidden = snap.kind !== "ready";
  if (panelError) panelError.hidden = snap.kind !== "error";

  const checkBtn = $<HTMLButtonElement>("aboutCheckUpdateBtn");
  const lastCheckedEl = $("aboutUpdateLastChecked");
  if (checkBtn) {
    checkBtn.disabled =
      snap.kind === "checking" ||
      snap.kind === "downloading" ||
      snap.kind === "verifying" ||
      snap.isApplying;
  }

  const checkedText = formatCheckedTime(snap.lastCheckedAt);

  if (snap.kind === "up_to_date") {
    renderStatusPill("is-ok", "已是最新版本");
    if (lastCheckedEl) {
      lastCheckedEl.textContent = snap.noReleases
        ? `当前版本 v${snap.currentVersion} · 仓库暂未发布正式安装包 · 上次检查：${checkedText}`
        : `当前版本 v${snap.currentVersion} · 上次检查：${checkedText}`;
    }
    if (checkBtn) checkBtn.textContent = "检查更新";
  } else if (snap.kind === "checking") {
    renderStatusPill("is-info", "正在检查…", true);
    if (lastCheckedEl) {
      lastCheckedEl.textContent = `当前版本 v${snap.currentVersion} · 正在连接 GitHub Releases`;
    }
    if (checkBtn) checkBtn.textContent = "检查中…";
  } else if (snap.kind === "available") {
    const newVer = snap.newVersion ?? "";
    renderStatusPill("is-accent", `发现新版本 v${newVer}`);
    if (lastCheckedEl) {
      lastCheckedEl.textContent = `当前版本 v${snap.currentVersion} · 上次检查：${checkedText}`;
    }
    if (checkBtn) checkBtn.textContent = "重新检查";

    const titleEl = $("aboutNewVerTitle");
    if (titleEl) titleEl.textContent = `TauriView v${newVer}`;

    const metaEl = $("aboutNewVerMeta");
    if (metaEl) {
      const parts: string[] = [];
      const pub = formatPublishedDate(snap.publishedAt);
      if (pub) parts.push(pub);
      if (snap.assetSize && snap.assetSize > 0) parts.push(formatBytesMb(snap.assetSize));
      metaEl.textContent = parts.join(" · ");
    }

    const degradedBox = $("aboutDegradedNotice");
    const degradedText = $("aboutDegradedText");
    if (degradedBox && degradedText) {
      const showDegraded = snap.mode === "manual" && Boolean(snap.degradedHint);
      degradedBox.hidden = !showDegraded;
      if (showDegraded) degradedText.textContent = snap.degradedHint ?? "";
    }

    const installBtn = $<HTMLButtonElement>("aboutInstallUpdateBtn");
    if (installBtn) {
      installBtn.textContent = snap.mode === "auto" ? "立即下载并更新" : "前往下载新安装包 ↗";
    }
    renderReleaseNotes(snap.notes);
  } else if (snap.kind === "downloading" || snap.kind === "verifying") {
    const isVerifying = snap.kind === "verifying";
    renderStatusPill("is-info", isVerifying ? "正在校验签名" : "正在下载更新", true);
    if (lastCheckedEl) {
      lastCheckedEl.textContent = `正在获取 v${snap.newVersion ?? ""}`;
    }
    if (checkBtn) checkBtn.textContent = "下载中…";

    const phaseEl = $("aboutDlPhase");
    const statsEl = $("aboutDlStats");
    const barEl = $("aboutDlFill");
    const trackEl = $("aboutDlTrack");
    if (phaseEl) {
      phaseEl.textContent = isVerifying
        ? "正在使用内置公钥校验数字签名与完整性…"
        : `正在下载 TauriView v${snap.newVersion ?? ""} 更新包…`;
    }
    if (statsEl) {
      if (snap.totalBytes && snap.totalBytes > 0) {
        const pct = snap.percent ?? 0;
        statsEl.textContent = `${formatBytesMb(snap.downloadedBytes)} / ${formatBytesMb(snap.totalBytes)} · ${pct}%`;
      } else if (snap.downloadedBytes > 0) {
        statsEl.textContent = `已下载 ${formatBytesMb(snap.downloadedBytes)}`;
      } else {
        statsEl.textContent = "准备下载…";
      }
    }
    if (barEl && trackEl) {
      const indeterminate = !isVerifying && snap.percent === null;
      trackEl.classList.toggle("is-indeterminate", indeterminate);
      barEl.style.width = indeterminate ? "36%" : `${snap.percent ?? 0}%`;
    }
  } else if (snap.kind === "ready") {
    renderStatusPill("is-ok", "更新已就绪");
    if (lastCheckedEl) {
      lastCheckedEl.textContent = `v${snap.newVersion ?? ""} 已校验完成，重启应用生效`;
    }
    if (checkBtn) checkBtn.textContent = "检查更新";

    const readyDesc = $("aboutReadyDesc");
    if (readyDesc) {
      readyDesc.textContent = `TauriView v${snap.newVersion ?? ""} 已通过数字签名校验。重启前将自动停止朗读并保存阅读进度与批注。`;
    }
    const restartBtn = $<HTMLButtonElement>("aboutRestartNowBtn");
    if (restartBtn) {
      restartBtn.disabled = snap.isApplying;
      restartBtn.textContent = snap.isApplying ? "正在保存数据并重启…" : "立即重启并更新";
    }
  } else if (snap.kind === "error") {
    renderStatusPill("is-err", "检查失败");
    if (lastCheckedEl) {
      lastCheckedEl.textContent = `当前版本 v${snap.currentVersion} · 上次尝试：${checkedText}`;
    }
    if (checkBtn) checkBtn.textContent = "重试";

    const errDesc = $("aboutErrorDesc");
    if (errDesc) {
      errDesc.textContent =
        snap.errorMessage || "无法连接到 GitHub 更新服务器，请稍后重试或前往 Releases 页面手动查看。";
    }
  }
}

export function initAboutSettings(opts: AboutUIOptions): void {
  if (wired) return;
  wired = true;

  const autoSwitch = $<HTMLButtonElement>("aboutAutoCheckSwitch");
  const syncAutoSwitch = () => {
    autoSwitch?.setAttribute("aria-pressed", String(opts.getAutoCheckUpdate()));
  };
  syncAutoSwitch();

  autoSwitch?.addEventListener("click", () => {
    const next = !opts.getAutoCheckUpdate();
    opts.setAutoCheckUpdate(next);
    syncAutoSwitch();
  });

  $("aboutCheckUpdateBtn")?.addEventListener("click", () => {
    void checkForUpdates({ silent: false, force: true });
  });
  $("aboutRetryCheckBtn")?.addEventListener("click", () => {
    void checkForUpdates({ silent: false, force: true });
  });

  $("aboutToggleNotesBtn")?.addEventListener("click", () => {
    notesExpanded = !notesExpanded;
    const list = $("aboutReleaseNotesList");
    const btn = $("aboutToggleNotesBtn");
    if (list) list.hidden = !notesExpanded;
    if (btn) {
      btn.setAttribute("aria-expanded", String(notesExpanded));
      btn.textContent = notesExpanded ? "收起更新内容 ▴" : "展开更新内容 ▾";
    }
  });

  $("aboutInstallUpdateBtn")?.addEventListener("click", () => {
    void startUpdateDownload().catch((err) => {
      showAboutFeedback(err instanceof Error ? err.message : "启动更新失败");
    });
  });

  $("aboutOpenReleaseBtn")?.addEventListener("click", () => {
    const url = currentReleaseUrl();
    void openAboutUrl(url).catch((err) => {
      showAboutFeedback(err instanceof Error ? err.message : "无法打开更新日志");
    });
  });

  $("aboutOpenReleasesErrBtn")?.addEventListener("click", () => {
    void openAboutUrl(GITHUB_RELEASES_URL).catch((err) => {
      showAboutFeedback(err instanceof Error ? err.message : "无法打开 Releases 页面");
    });
  });

  $("aboutRestartNowBtn")?.addEventListener("click", () => {
    void applyReadyUpdate(opts.prepareBeforeRestart);
  });

  $("aboutRestartLaterBtn")?.addEventListener("click", () => {
    showAboutFeedback("更新包已准备就绪，可随时点击「立即重启并更新」生效。");
  });

  $("aboutOpenRepoBtn")?.addEventListener("click", () => {
    void openAboutUrl(GITHUB_REPO_URL).catch((err) => {
      showAboutFeedback(err instanceof Error ? err.message : "无法打开 GitHub 主页");
    });
  });

  $("aboutStarRepoBtn")?.addEventListener("click", () => {
    void openAboutUrl(GITHUB_REPO_URL).catch((err) => {
      showAboutFeedback(err instanceof Error ? err.message : "无法打开 GitHub 主页");
    });
  });

  $("aboutCopyRepoBtn")?.addEventListener("click", () => {
    void copyText(GITHUB_REPO_URL).then((ok) => {
      const btn = $("aboutCopyRepoBtn");
      const label = $("aboutCopyRepoLabel");
      if (!ok) {
        showAboutFeedback("复制失败，请手动复制地址。");
        return;
      }
      window.clearTimeout(copyResetTimer);
      btn?.classList.add("is-copied");
      if (label) label.textContent = "已复制 ✓";
      showAboutFeedback(`已复制：${GITHUB_REPO_URL}`);
      copyResetTimer = window.setTimeout(() => {
        btn?.classList.remove("is-copied");
        if (label) label.textContent = "复制链接";
      }, 2000);
    });
  });

  $("aboutOpenIssueBtn")?.addEventListener("click", () => {
    void getAppRuntimeInfo()
      .then((info) => {
        const url = buildIssueUrl({
          version: info.version,
          osLabel: info.osLabel,
          engine: info.engine,
          updaterMode: info.updaterMode,
        });
        return openAboutUrl(url);
      })
      .catch((err) => {
        showAboutFeedback(err instanceof Error ? err.message : "无法打开 Issue 页面");
      });
  });

  subscribeUpdater(renderSnapshot);
  void getAppRuntimeInfo();
}

let lastReleaseUrl = GITHUB_RELEASES_URL;
subscribeUpdater((snap) => {
  lastReleaseUrl = snap.releaseUrl ?? GITHUB_RELEASES_URL;
});

function currentReleaseUrl(): string {
  return lastReleaseUrl;
}

export async function refreshAboutSettings(): Promise<void> {
  await getAppRuntimeInfo();
}

export function triggerManualUpdateCheck(): void {
  void checkForUpdates({ silent: false, force: true });
}

export function scheduleStartupUpdateCheck(enabled: () => boolean): void {
  window.setTimeout(() => {
    if (!enabled()) return;
    void checkForUpdates({ silent: true, force: false });
  }, 4000);
}
