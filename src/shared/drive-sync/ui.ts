/**
 * Settings UI pane (`data-pane="sync"`) for Google Drive EPUB sync + local space optimization.
 * Pure shared DOM logic; zero platform sniffing; safe DOM text construction.
 */
import { isTauri } from "../../platform";
import { applyAutoDownloadPolicy, autoDownloadPolicyFromConfig, formatBytesCompact } from "./eviction";
import { getDriveSyncEngine, initDriveSync } from "./index";
import type { DriveSyncConfig, SyncGlobalState, SyncStatusSnapshot } from "./types";
import { DEFAULT_DRIVE_SYNC_CONFIG } from "./types";

const STATE_LABEL: Record<SyncGlobalState, string> = {
  disabled: "未开启同步",
  signed_out: "未连接账号",
  idle: "已同步",
  syncing: "正在同步…",
  paused_offline: "离线等待重连",
  paused_manual: "已手动暂停",
  auth_expired: "授权已失效，请重新登录",
  quota_exceeded: "Google Drive 空间不足",
  disk_full: "本机磁盘空间不足",
  error: "同步异常",
};

function fmtBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes)) return "0 B";
  return formatBytesCompact(bytes);
}

function fmtDateTime(ms: number | undefined): string {
  if (!ms) return "尚未同步";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

let wired = false;
let unsubStatus: (() => void) | null = null;
let authInProgress = false;
let byoAuthInProgress = false;
let spaceStatsRequestSeq = 0;

function el<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function dispatchCloudToast(message: string): void {
  try {
    if (typeof window !== "undefined" && typeof (window as unknown as { dispatchEvent?: unknown }).dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent("tauri:cloud-toast", { detail: message }));
    }
  } catch { /* ignore in non-DOM tests */ }
}

function dispatchBatchCleanup(): void {
  try {
    if (typeof window !== "undefined" && typeof (window as unknown as { dispatchEvent?: unknown }).dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent("tauri:open-batch-cleanup", { detail: { source: "settings" } }));
    }
  } catch { /* ignore */ }
}

function normalizedConfig(cfg: Partial<DriveSyncConfig> | undefined): DriveSyncConfig {
  return {
    ...DEFAULT_DRIVE_SYNC_CONFIG,
    ...(cfg ?? {}),
    retiredDevices: cfg?.retiredDevices ? [...cfg.retiredDevices] : [],
  };
}

function setDisabled(id: string, disabled: boolean): void {
  const node = el<HTMLButtonElement | HTMLSelectElement>(id);
  if (node) node.disabled = disabled;
}

function setPressed(id: string, pressed: boolean): void {
  const node = el<HTMLElement>(id);
  if (node) node.setAttribute("aria-pressed", String(pressed));
}

function syncSpaceControlState(snap: SyncStatusSnapshot, cfg: DriveSyncConfig): void {
  const connected = Boolean(snap.auth.connected && cfg.enabled);
  setDisabled("driveSyncAutoOffloadSwitch", !isTauri || !connected);
  setDisabled("driveSyncKeepDaysSelect", !isTauri || !connected);
  setDisabled("driveSyncKeepCountSelect", !isTauri || !connected);
  setDisabled("driveSyncDonePolicySelect", !isTauri || !connected);
  setDisabled("driveSyncUnstartedPolicySelect", !isTauri || !connected);
  setDisabled("driveSyncWifiOnlySwitch", !isTauri || !connected);
  const note = el<HTMLElement>("driveSyncSpaceDisabledNote");
  if (note) note.hidden = connected;
  setPressed("driveSyncAutoOffloadSwitch", Boolean(cfg.autoOffloadEnabled));
  setPressed("driveSyncWifiOnlySwitch", cfg.wifiOnlyAutoDownload !== false);
  const keepDays = el<HTMLSelectElement>("driveSyncKeepDaysSelect");
  if (keepDays) keepDays.value = String(cfg.keepReadingDays ?? 14);
  const keepCount = el<HTMLSelectElement>("driveSyncKeepCountSelect");
  if (keepCount) keepCount.value = String(cfg.keepReadingCount ?? 3);
  const doneSel = el<HTMLSelectElement>("driveSyncDonePolicySelect");
  if (doneSel) doneSel.value = cfg.donePolicy ?? "after_sync";
  const unstartedSel = el<HTMLSelectElement>("driveSyncUnstartedPolicySelect");
  if (unstartedSel) unstartedSel.value = cfg.unstartedPolicy ?? "after_24h";
  const autoDlSel = el<HTMLSelectElement>("driveSyncAutoDownloadSelect");
  if (autoDlSel) autoDlSel.value = autoDownloadPolicyFromConfig(cfg);
}

function renderSpaceSummary(summary: {
  localBytes: number;
  localBooks: number;
  cloudBooks: number;
  readingBytes: number;
  evictableBytes: number;
  localOnlyBytes: number;
  evictable: Array<{ book: { title: string; size: number }; evaluation: { reasonLabel: string } }>;
  protected: Array<{ book: { title: string; size: number }; evaluation: { reasonLabel: string } }>;
  localOnly: Array<{ book: { title: string; size: number }; evaluation: { reasonLabel: string } }>;
}, connected: boolean): void {
  const total = summary.localBytes;
  const totalEl = el<HTMLElement>("driveSyncSpaceTotal");
  if (totalEl) totalEl.textContent = formatBytesCompact(total);
  const breakdown = el<HTMLElement>("driveSyncSpaceBreakdown");
  if (breakdown) {
    breakdown.textContent = `本地已下载 ${summary.localBooks} 本 · 仅云端 ${summary.cloudBooks} 本（零正文占用）`;
  }
  const denominator = Math.max(1, total);
  const barReading = el<HTMLElement>("driveSyncSpaceBarReading");
  if (barReading) barReading.style.width = `${(summary.readingBytes / denominator) * 100}%`;
  const barEvict = el<HTMLElement>("driveSyncSpaceBarEvictable");
  if (barEvict) barEvict.style.width = `${(summary.evictableBytes / denominator) * 100}%`;
  const barLocalOnly = el<HTMLElement>("driveSyncSpaceBarLocalOnly");
  if (barLocalOnly) barLocalOnly.style.width = `${(summary.localOnlyBytes / denominator) * 100}%`;
  const legend = el<HTMLElement>("driveSyncSpaceLegend");
  if (legend) {
    legend.replaceChildren();
    const parts: Array<{ cls: string; text: string }> = [
      { cls: "sb-reading", text: `在读与固定保留 ${formatBytesCompact(summary.readingBytes)}` },
      { cls: "sb-evictable", text: `非在读可释放 ${formatBytesCompact(summary.evictableBytes)} (${summary.evictable.length} 本)` },
      { cls: "sb-local-only", text: `本机唯一副本/待传 ${formatBytesCompact(summary.localOnlyBytes)}` },
    ];
    for (const part of parts) {
      const span = document.createElement("span");
      span.className = "storage-legend-item";
      const dot = document.createElement("i");
      dot.className = `sb-dot ${part.cls}`;
      dot.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.textContent = part.text;
      span.append(dot, label);
      legend.appendChild(span);
    }
  }
  const cleanBtn = el<HTMLButtonElement>("driveSyncCleanNowBtn");
  if (cleanBtn) {
    const count = summary.evictable.length;
    cleanBtn.disabled = !connected || count === 0;
    cleanBtn.textContent = !connected
      ? "连接云同步后可清理"
      : count > 0
        ? `立即清理（释放 ${fmtBytes(summary.evictableBytes)}）`
        : "暂无可清理书籍";
  }
}

export async function refreshDriveSyncSpaceStats(): Promise<void> {
  const engine = getDriveSyncEngine();
  if (!engine || typeof engine.getSpaceOptimizationSnapshot !== "function") return;
  const seq = ++spaceStatsRequestSeq;
  const snap = engine.getSnapshot();
  const cfg = normalizedConfig(engine.getConfig());
  const connected = Boolean(snap.auth.connected && cfg.enabled && isTauri);
  try {
    const summary = await engine.getSpaceOptimizationSnapshot();
    if (seq !== spaceStatsRequestSeq) return;
    renderSpaceSummary(summary as unknown as Parameters<typeof renderSpaceSummary>[0], connected);
  } catch {
    // Keep previous stats silently on failures (e.g. storage not ready).
  }
}

function renderSnapshot(snap: SyncStatusSnapshot): void {
  const engine = getDriveSyncEngine();
  const statusEl = el<HTMLElement>("driveSyncStateBadge");
  const accountEl = el<HTMLElement>("driveSyncAccountDesc");
  const metaEl = el<HTMLElement>("driveSyncMetaDesc");
  const quotaWrap = el<HTMLElement>("driveSyncQuotaWrap");
  const quotaText = el<HTMLElement>("driveSyncQuotaText");
  const quotaFill = el<HTMLElement>("driveSyncQuotaFill");
  const transferWrap = el<HTMLElement>("driveSyncTransferWrap");
  const transferText = el<HTMLElement>("driveSyncTransferText");
  const transferBar = el<HTMLElement>("driveSyncTransferBar");
  const connectBtn = el<HTMLButtonElement>("driveSyncConnectBtn");
  const cancelBtn = el<HTMLButtonElement>("driveSyncCancelAuthBtn");
  const syncNowBtn = el<HTMLButtonElement>("driveSyncNowBtn");
  const pauseBtn = el<HTMLButtonElement>("driveSyncPauseBtn");
  const signOutBtn = el<HTMLButtonElement>("driveSyncSignOutBtn");
  const enabledSwitch = el<HTMLButtonElement>("driveSyncEnabledSwitch");
  const builtinHint = el<HTMLElement>("driveSyncBuiltinHint");
  const byoDetails = el<HTMLElement>("driveSyncByoDetails");
  const noticesSection = el<HTMLElement>("driveSyncNoticesSection");
  const noticesEl = el<HTMLElement>("driveSyncNoticesList");
  const devicesSection = el<HTMLElement>("driveSyncDevicesSection");
  const devicesEl = el<HTMLElement>("driveSyncDevicesList");
  const byoClientInput = el<HTMLInputElement>("driveSyncByoClientId");

  if (!statusEl) return;

  statusEl.textContent = authInProgress ? "等待浏览器完成 Google 授权…" : STATE_LABEL[snap.state];
  statusEl.dataset.state = authInProgress ? "syncing" : snap.state;

  if (snap.auth.connected) {
    const identity = snap.auth.email
      ? `${snap.auth.displayName ? `${snap.auth.displayName} (` : ""}${snap.auth.email}${snap.auth.displayName ? ")" : ""}`
      : snap.auth.displayName || `Google 账号 (${snap.auth.accountId ?? "已连接"})`;
    const quota =
      snap.auth.quotaUsageBytes !== undefined
        ? snap.auth.quotaLimitBytes
          ? ` · 云端已用 ${fmtBytes(snap.auth.quotaUsageBytes)} / ${fmtBytes(snap.auth.quotaLimitBytes)}`
          : ` · 云端已用 ${fmtBytes(snap.auth.quotaUsageBytes)}`
        : "";
    if (accountEl) accountEl.textContent = `${identity}${quota}`;
  } else {
    if (accountEl) {
      accountEl.textContent = isTauri
        ? "未连接账号，数据仅保存在你的 Google Drive。"
        : "浏览器预览模式暂不支持连接 Google Drive。";
    }
  }

  if (metaEl) {
    const showMeta = snap.auth.connected || Boolean(snap.lastSyncedAt) || Boolean(snap.lastError);
    metaEl.hidden = !showMeta;
    if (showMeta) {
      const parts = [
        `上次同步：${fmtDateTime(snap.lastSyncedAt)}`,
        `待上传：${snap.pendingOutboxCount} 项`,
      ];
      if (snap.lastError) parts.push(`错误：${snap.lastError.message}`);
      metaEl.textContent = parts.join(" · ");
    } else {
      metaEl.textContent = "";
    }
  }

  if (quotaWrap && quotaText && quotaFill) {
    if (snap.auth.connected && snap.auth.quotaUsageBytes !== undefined && snap.auth.quotaLimitBytes) {
      const pct = Math.min(100, Math.max(1, (snap.auth.quotaUsageBytes / snap.auth.quotaLimitBytes) * 100));
      quotaWrap.hidden = false;
      quotaText.textContent = `已用 ${fmtBytes(snap.auth.quotaUsageBytes)} / ${fmtBytes(snap.auth.quotaLimitBytes)} (${pct.toFixed(pct < 10 ? 1 : 0)}%)`;
      quotaFill.style.width = `${pct.toFixed(1)}%`;
    } else {
      quotaWrap.hidden = true;
    }
  }

  if (transferWrap && transferText && transferBar) {
    if (snap.activeTransfer) {
      transferWrap.hidden = false;
      const dir = snap.activeTransfer.direction === "upload" ? "上传" : "下载";
      const pct =
        snap.activeTransfer.totalBytes > 0
          ? Math.min(100, Math.round((snap.activeTransfer.loadedBytes / snap.activeTransfer.totalBytes) * 100))
          : 0;
      transferText.textContent = `正在${dir}《${snap.activeTransfer.title}》 (${fmtBytes(snap.activeTransfer.loadedBytes)} / ${fmtBytes(snap.activeTransfer.totalBytes)}, ${pct}%)`;
      transferBar.style.width = `${pct}%`;
    } else {
      transferWrap.hidden = true;
    }
  }

  const cfg = normalizedConfig(engine?.getConfig());
  const builtin = engine?.getBuiltinClientInfo();
  const usingByoClient = Boolean(cfg.customClientId) || byoAuthInProgress;

  if (byoDetails) {
    byoDetails.hidden = Boolean(builtin?.configured) && !usingByoClient;
  }

  if (builtinHint) {
    if (!isTauri) {
      builtinHint.hidden = true;
      builtinHint.textContent = "";
    } else if (builtin?.configured) {
      builtinHint.hidden = true;
      builtinHint.textContent = "";
    } else {
      builtinHint.hidden = false;
      builtinHint.textContent = "请在下方填写自定义 OAuth Client ID 后连接。";
    }
  }

  if (connectBtn) {
    connectBtn.hidden = snap.auth.connected && snap.state !== "auth_expired";
    connectBtn.disabled = !isTauri || authInProgress;
    connectBtn.textContent = snap.state === "auth_expired" ? "重新登录 Google" : "连接 Google Drive";
  }
  if (cancelBtn) {
    cancelBtn.hidden = !authInProgress;
  }
  if (syncNowBtn) {
    syncNowBtn.hidden = !snap.auth.connected;
    syncNowBtn.disabled = !isTauri || snap.state === "syncing" || authInProgress;
  }
  if (pauseBtn) {
    pauseBtn.hidden = !snap.auth.connected || !cfg.enabled;
    pauseBtn.textContent = cfg.pausedManual ? "继续同步" : "暂停同步";
  }
  if (signOutBtn) {
    signOutBtn.hidden = !snap.auth.connected;
    signOutBtn.disabled = authInProgress;
  }
  if (enabledSwitch) {
    enabledSwitch.setAttribute("aria-pressed", String(Boolean(cfg.enabled)));
    enabledSwitch.disabled = !isTauri;
  }
  if (byoClientInput && cfg.customClientId && !byoClientInput.value) {
    byoClientInput.value = cfg.customClientId;
  }

  syncSpaceControlState(snap, cfg);
  if (snap.auth.connected && cfg.enabled && isTauri) {
    void refreshDriveSyncSpaceStats();
  } else {
    renderSpaceSummary({
      localBytes: 0,
      localBooks: 0,
      cloudBooks: 0,
      readingBytes: 0,
      evictableBytes: 0,
      localOnlyBytes: 0,
      evictable: [],
      protected: [],
      localOnly: [],
    }, false);
  }

  // Render active notices
  if (noticesEl) {
    const visible = snap.notices.filter((n) => !n.dismissed);
    noticesEl.replaceChildren();
    if (noticesSection) noticesSection.hidden = visible.length === 0;
    if (visible.length) {
      for (const notice of visible) {
        const row = document.createElement("div");
        row.className = `drive-sync-item drive-sync-notice-${notice.level}`;
        const msg = document.createElement("div");
        msg.className = "drive-sync-item-text";
        msg.textContent = notice.message;
        const actions = document.createElement("div");
        actions.className = "drive-sync-item-actions";

        if (notice.kind === "cloud_file_missing" && notice.fileHash) {
          const reup = document.createElement("button");
          reup.type = "button";
          reup.className = "sp-btn";
          reup.textContent = "重新上传到云端";
          reup.addEventListener("click", () => {
            void engine?.reuploadMissingCloudEpub(notice.fileHash!).catch((e) => {
              alert(`重新上传失败：${e instanceof Error ? e.message : String(e)}`);
            });
          });
          actions.appendChild(reup);
        }

        const dismiss = document.createElement("button");
        dismiss.type = "button";
        dismiss.className = "sp-btn";
        dismiss.textContent = "知道了";
        dismiss.addEventListener("click", () => {
          void engine?.dismissNotice(notice.id);
        });
        actions.appendChild(dismiss);
        row.append(msg, actions);
        noticesEl.appendChild(row);
      }
    }
  }

  // Render known & retired devices
  if (devicesEl && engine) {
    const { knownDevices } = engine.getKnownDevicesSnapshot();
    devicesEl.replaceChildren();
    if (devicesSection) {
      devicesSection.hidden = !snap.auth.connected && knownDevices.every((d) => d.isLocal);
    }
    if (!knownDevices.length) {
      if (snap.auth.connected) {
        const empty = document.createElement("div");
        empty.className = "sp-desc";
        empty.textContent = "尚未发现其他同步设备。";
        devicesEl.appendChild(empty);
      }
    } else {
      for (const dev of knownDevices) {
        const row = document.createElement("div");
        row.className = "drive-sync-item";
        const info = document.createElement("div");
        info.className = "drive-sync-item-text";
        const label = dev.deviceName ? `${dev.deviceName} (${dev.deviceId})` : dev.deviceId;
        const tags: string[] = [];
        if (dev.isLocal) tags.push("本机");
        if (dev.retired) tags.push("已停用");
        info.textContent = `${label}${tags.length ? ` · ${tags.join(" / ")}` : ""} · 上次同步：${fmtDateTime(dev.lastSyncedAt)}`;

        const actions = document.createElement("div");
        actions.className = "drive-sync-item-actions";
        if (!dev.isLocal) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "sp-btn";
          btn.textContent = dev.retired ? "恢复纳入" : "标记已停用";
          btn.addEventListener("click", () => {
            if (!dev.retired) {
              const ok = window.confirm(
                `确认将设备 ${label} 标记为「已停用」？\n仅在设备永久报废/重装不再上线时启用；若该设备仍在使用，停用可能导致已全局删除书籍在 30 天宽限期后提前进入 Drive 回收站。`,
              );
              if (!ok) return;
            }
            void engine.setDeviceRetired(dev.deviceId, !dev.retired).then(() => {
              renderSnapshot(engine.getSnapshot());
            });
          });
          actions.appendChild(btn);
        }
        row.append(info, actions);
        devicesEl.appendChild(row);
      }
    }
  }
}

async function renderBackupsList(): Promise<void> {
  const backupsSection = el<HTMLElement>("driveSyncBackupsSection");
  const backupsEl = el<HTMLElement>("driveSyncBackupsList");
  const engine = getDriveSyncEngine();
  if (!backupsEl || !engine) return;
  const backups = await engine.listPreSyncBackups();
  backupsEl.replaceChildren();
  if (backupsSection) backupsSection.hidden = backups.length === 0;
  if (!backups.length) {
    return;
  }
  for (const b of backups) {
    const row = document.createElement("div");
    row.className = "drive-sync-item";
    const info = document.createElement("div");
    info.className = "drive-sync-item-text";
    info.textContent = `${b.backupId} · ${fmtDateTime(b.createdAt)}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sp-btn";
    btn.textContent = "回滚并暂停同步";
    btn.addEventListener("click", () => {
      const ok = window.confirm(
        `确认回滚到备份 ${b.backupId}？\n将恢复当时的本地同步分片与书库状态，并自动暂停云同步以便你核对结果。`,
      );
      if (!ok) return;
      void engine.rollbackToBackup(b.backupId).then(
        () => alert(`已回滚到备份 ${b.backupId}，云同步已自动暂停。`),
        (err) => alert(`回滚失败：${err instanceof Error ? err.message : String(err)}`),
      );
    });
    row.append(info, btn);
    backupsEl.appendChild(row);
  }
}

async function ensureEngineSubscribed(): Promise<void> {
  let engine = getDriveSyncEngine();
  if (!engine) {
    engine = await initDriveSync();
  }
  if (!engine) return;
  if (!unsubStatus) {
    unsubStatus = engine.subscribeStatus((snap) => renderSnapshot(snap));
  } else {
    renderSnapshot(engine.getSnapshot());
  }
  await renderBackupsList();
}

function updateConfigSafely(patch: Partial<DriveSyncConfig>): void {
  const engine = getDriveSyncEngine();
  if (!engine || typeof engine.updateConfig !== "function") return;
  void engine.updateConfig(patch).then(() => {
    void refreshDriveSyncSpaceStats();
  });
}

export function initDriveSyncSettings(): void {
  if (wired) return;
  wired = true;

  const startConnect = async (useByo: boolean) => {
    const engine = getDriveSyncEngine() ?? (await initDriveSync());
    if (!engine) return;
    const byoId = el<HTMLInputElement>("driveSyncByoClientId")?.value.trim() ?? "";
    const byoSecret = el<HTMLInputElement>("driveSyncByoClientSecret")?.value.trim() ?? "";
    let custom: { clientId: string; clientSecret?: string } | null = null;
    if (useByo) {
      if (!byoId) {
        alert("请先输入自定义 Google OAuth Client ID。");
        return;
      }
      custom = { clientId: byoId, ...(byoSecret ? { clientSecret: byoSecret } : {}) };
    } else if (!engine.getBuiltinClientInfo().configured && byoId) {
      custom = { clientId: byoId, ...(byoSecret ? { clientSecret: byoSecret } : {}) };
    }

    byoAuthInProgress = custom !== null;
    authInProgress = true;
    renderSnapshot(engine.getSnapshot());
    try {
      await engine.connectGoogleDrive(custom);
      const secInput = el<HTMLInputElement>("driveSyncByoClientSecret");
      if (secInput) secInput.value = "";
      await renderBackupsList();
      await refreshDriveSyncSpaceStats();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("取消")) alert(`连接 Google Drive 失败：${msg}`);
    } finally {
      authInProgress = false;
      byoAuthInProgress = false;
      renderSnapshot(engine.getSnapshot());
    }
  };

  el<HTMLButtonElement>("driveSyncConnectBtn")?.addEventListener("click", () => {
    void startConnect(false);
  });
  el<HTMLButtonElement>("driveSyncByoConnectBtn")?.addEventListener("click", () => {
    void startConnect(true);
  });
  el<HTMLButtonElement>("driveSyncCancelAuthBtn")?.addEventListener("click", () => {
    void getDriveSyncEngine()?.cancelAuth();
  });
  el<HTMLButtonElement>("driveSyncNowBtn")?.addEventListener("click", () => {
    void getDriveSyncEngine()?.syncNow({ reason: "manual_button", forceIgnorePause: true }).then(() => {
      void renderBackupsList();
      void refreshDriveSyncSpaceStats();
    });
  });
  el<HTMLButtonElement>("driveSyncPauseBtn")?.addEventListener("click", () => {
    const engine = getDriveSyncEngine();
    if (!engine) return;
    const paused = Boolean(engine.getConfig().pausedManual);
    void engine.updateConfig({ pausedManual: !paused });
  });
  el<HTMLButtonElement>("driveSyncSignOutBtn")?.addEventListener("click", () => {
    if (!window.confirm("确认退出 Google Drive 并撤销本机授权？\n本地已下载的所有电子书、批注与阅读记录均会完整保留。")) {
      return;
    }
    void getDriveSyncEngine()?.signOut();
  });
  el<HTMLButtonElement>("driveSyncEnabledSwitch")?.addEventListener("click", () => {
    const engine = getDriveSyncEngine();
    if (!engine) return;
    const next = !engine.getConfig().enabled;
    void engine.updateConfig({ enabled: next, pausedManual: false });
  });

  // Space optimization controls
  el<HTMLButtonElement>("driveSyncCleanNowBtn")?.addEventListener("click", () => dispatchBatchCleanup());
  el<HTMLButtonElement>("driveSyncAutoOffloadSwitch")?.addEventListener("click", () => {
    const engine = getDriveSyncEngine();
    if (!engine) return;
    const cfg = normalizedConfig(engine.getConfig());
    const next = !cfg.autoOffloadEnabled;
    const patch: Partial<DriveSyncConfig> = {
      autoOffloadEnabled: next,
      autoOffloadGuideDismissed: true,
    };
    if (next && (cfg.autoDownloadPolicy === "up_to_50mb" || cfg.autoDownloadPolicy === "all")) {
      patch.autoDownloadPolicy = "on_demand";
      dispatchCloudToast("已开启自动空间优化，并将新书下载策略联动为「仅按需下载」以防循环下载");
    }
    updateConfigSafely(patch);
  });
  el<HTMLButtonElement>("driveSyncWifiOnlySwitch")?.addEventListener("click", () => {
    const engine = getDriveSyncEngine();
    if (!engine) return;
    const cfg = normalizedConfig(engine.getConfig());
    updateConfigSafely({ wifiOnlyAutoDownload: cfg.wifiOnlyAutoDownload === false });
  });
  el<HTMLSelectElement>("driveSyncKeepDaysSelect")?.addEventListener("change", (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    updateConfigSafely({ keepReadingDays: Number.isFinite(v) ? v : 14 });
  });
  el<HTMLSelectElement>("driveSyncKeepCountSelect")?.addEventListener("change", (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    updateConfigSafely({ keepReadingCount: Number.isFinite(v) ? v : 3 });
  });
  el<HTMLSelectElement>("driveSyncDonePolicySelect")?.addEventListener("change", (e) => {
    updateConfigSafely({ donePolicy: (e.target as HTMLSelectElement).value as DriveSyncConfig["donePolicy"] });
  });
  el<HTMLSelectElement>("driveSyncUnstartedPolicySelect")?.addEventListener("change", (e) => {
    updateConfigSafely({ unstartedPolicy: (e.target as HTMLSelectElement).value as DriveSyncConfig["unstartedPolicy"] });
  });
  el<HTMLSelectElement>("driveSyncAutoDownloadSelect")?.addEventListener("change", (e) => {
    const value = (e.target as HTMLSelectElement).value as DriveSyncConfig["autoDownloadPolicy"];
    // Keep old threshold select (if present) compatible too.
    const mapped = applyAutoDownloadPolicy(value);
    updateConfigSafely(mapped);
  });
  // Backward-compatible old threshold control (if a host page still renders it).
  el<HTMLSelectElement>("driveSyncThresholdSelect")?.addEventListener("change", (e) => {
    const mb = Number((e.target as HTMLSelectElement).value);
    updateConfigSafely({ autoDownloadMaxMb: Number.isFinite(mb) ? mb : 50 });
  });
}

export async function refreshDriveSyncSettings(): Promise<void> {
  initDriveSyncSettings();
  await ensureEngineSubscribed();
  await refreshDriveSyncSpaceStats();
}
