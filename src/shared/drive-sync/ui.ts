/**
 * Settings UI pane (`data-pane="sync"`) for Google Drive EPUB sync + local space optimization (v2).
 * Pure shared DOM logic; zero platform sniffing; safe DOM text construction.
 */
import { isTauri } from "../../platform";
import { applyAutoDownloadPolicy, autoDownloadPolicyFromConfig, formatBytesCompact } from "./eviction";
import { getDriveSyncEngine, initDriveSync } from "./index";
import type { DriveSyncConfig, SyncGlobalState, SyncStatusSnapshot } from "./types";
import { DEFAULT_DRIVE_SYNC_CONFIG } from "./types";

const STATE_LABEL: Record<SyncGlobalState, string> = {
  disabled: "已关闭",
  signed_out: "未连接账号",
  idle: "已同步",
  syncing: "正在同步…",
  paused_offline: "已离线",
  paused_manual: "已暂停",
  auth_expired: "授权已失效",
  quota_exceeded: "云盘空间不足",
  disk_full: "本机磁盘不足",
  error: "同步异常",
};

interface SpaceSummaryLike {
  localBytes: number;
  localBooks: number;
  cloudBooks: number;
  readingBytes: number;
  evictableBytes: number;
  localOnlyBytes: number;
  evictable: Array<{ book: { title: string; size: number }; evaluation: { reasonLabel: string } }>;
  protected: Array<{ book: { title: string; size: number }; evaluation: { reasonLabel: string } }>;
  localOnly: Array<{ book: { title: string; size: number }; evaluation: { reasonLabel: string } }>;
}

const EMPTY_SPACE_SUMMARY: SpaceSummaryLike = {
  localBytes: 0,
  localBooks: 0,
  cloudBooks: 0,
  readingBytes: 0,
  evictableBytes: 0,
  localOnlyBytes: 0,
  evictable: [],
  protected: [],
  localOnly: [],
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

function fmtSyncTime(ms: number | undefined): string {
  if (!ms) return "尚未同步";
  try {
    const d = new Date(ms);
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  } catch {
    return fmtDateTime(ms);
  }
}

function initialsOf(displayName?: string, email?: string): string {
  const name = (displayName ?? "").trim();
  if (name) {
    const parts = name.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
    }
    return name.slice(0, 2).toUpperCase();
  }
  const mail = (email ?? "").trim();
  if (mail) return mail.slice(0, 2).toUpperCase();
  return "GD";
}

function isBrowserOffline(): boolean {
  try {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  } catch {
    return false;
  }
}

let wired = false;
let unsubStatus: (() => void) | null = null;
let authInProgress = false;
let byoAuthInProgress = false;
let spaceStatsRequestSeq = 0;
let lastSpaceSummary: SpaceSummaryLike | null = null;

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

function isSyncActive(snap: SyncStatusSnapshot, cfg: DriveSyncConfig): boolean {
  return Boolean(isTauri && snap.auth.connected && cfg.enabled && snap.state !== "auth_expired");
}

function syncSpaceControlState(snap: SyncStatusSnapshot, cfg: DriveSyncConfig): void {
  const active = isSyncActive(snap, cfg);
  const optGroup = el<HTMLElement>("driveSyncAutoOptimizeGroup");
  if (optGroup) optGroup.classList?.toggle("is-muted", !active);

  setDisabled("driveSyncAutoOffloadSwitch", !active);
  setDisabled("driveSyncKeepDaysSelect", !active);
  setDisabled("driveSyncKeepCountSelect", !active);
  setDisabled("driveSyncDonePolicySelect", !active);
  setDisabled("driveSyncUnstartedPolicySelect", !active);
  setDisabled("driveSyncAutoDownloadSelect", !active);
  setDisabled("driveSyncWifiOnlySwitch", !active);

  const autoOn = Boolean(cfg.autoOffloadEnabled);
  setPressed("driveSyncAutoOffloadSwitch", autoOn);
  const subOptions = el<HTMLElement>("driveSyncAutoOffloadOptions");
  if (subOptions) subOptions.hidden = !autoOn;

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

function renderSpaceSummary(
  summary: SpaceSummaryLike,
  snap: SyncStatusSnapshot,
  cfg: DriveSyncConfig,
): void {
  lastSpaceSummary = summary;
  const totalEl = el<HTMLElement>("driveSyncSpaceTotal");
  if (totalEl) totalEl.textContent = formatBytesCompact(summary.localBytes);
  const breakdown = el<HTMLElement>("driveSyncSpaceBreakdown");
  if (breakdown) {
    breakdown.textContent = `已下载 ${summary.localBooks} 本 · 仅云端 ${summary.cloudBooks} 本`;
  }

  const cleanDesc = el<HTMLElement>("driveSyncCleanDesc");
  const cleanBtn = el<HTMLButtonElement>("driveSyncCleanNowBtn");
  const offline = isBrowserOffline() || snap.state === "paused_offline";
  const count = summary.evictable.length;

  let descText: string;
  let canClean = false;

  if (!snap.auth.connected || !cfg.enabled) {
    descText = "开启并连接云同步后可释放非在读书籍";
  } else if (snap.state === "auth_expired") {
    descText = "请先重新登录 Google Drive";
  } else if (offline) {
    descText = "离线状态下暂不可清理";
  } else if (count > 0) {
    descText = `可释放 ${fmtBytes(summary.evictableBytes)}（${count} 本）`;
    canClean = isTauri;
  } else {
    descText = "暂无可清理书籍";
  }

  if (cleanDesc) cleanDesc.textContent = descText;
  if (cleanBtn) {
    cleanBtn.disabled = !canClean;
    cleanBtn.textContent = "立即清理…";
  }
}

export async function refreshDriveSyncSpaceStats(): Promise<void> {
  const engine = getDriveSyncEngine();
  if (!engine || typeof engine.getSpaceOptimizationSnapshot !== "function") return;
  const seq = ++spaceStatsRequestSeq;
  const snap = engine.getSnapshot();
  const cfg = normalizedConfig(engine.getConfig());
  try {
    const summary = await engine.getSpaceOptimizationSnapshot();
    if (seq !== spaceStatsRequestSeq) return;
    renderSpaceSummary(summary as unknown as SpaceSummaryLike, snap, cfg);
  } catch {
    // Keep previous stats silently on failures (e.g. storage not ready).
  }
}

function renderSnapshot(snap: SyncStatusSnapshot): void {
  const engine = getDriveSyncEngine();
  const cfg = normalizedConfig(engine?.getConfig());
  const builtin = engine?.getBuiltinClientInfo();
  const usingByoClient = Boolean(cfg.customClientId) || byoAuthInProgress;
  const offline = isBrowserOffline() || snap.state === "paused_offline";

  const statusEl = el<HTMLElement>("driveSyncStateBadge");
  const enabledSwitch = el<HTMLButtonElement>("driveSyncEnabledSwitch");
  const enabledDesc = el<HTMLElement>("driveSyncEnabledDesc");
  const connectedPane = el<HTMLElement>("driveConnectedPane");
  const signedOutPane = el<HTMLElement>("driveSignedOutPane");
  const avatarEl = el<HTMLElement>("driveSyncAvatar");
  const accountNameEl = el<HTMLElement>("driveSyncAccountName");
  const accountEmailEl = el<HTMLElement>("driveSyncAccountEmail");
  const signedOutTitleEl = el<HTMLElement>("driveSyncSignedOutTitle");
  const accountDescEl = el<HTMLElement>("driveSyncAccountDesc");
  const errorLineEl = el<HTMLElement>("driveSyncErrorLine");
  const metaEl = el<HTMLElement>("driveSyncMetaDesc");
  const quotaWrap = el<HTMLElement>("driveSyncQuotaWrap");
  const quotaText = el<HTMLElement>("driveSyncQuotaText");
  const quotaFill = el<HTMLElement>("driveSyncQuotaFill");
  const transferWrap = el<HTMLElement>("driveSyncTransferWrap");
  const transferText = el<HTMLElement>("driveSyncTransferText");
  const transferPct = el<HTMLElement>("driveSyncTransferPct");
  const transferBar = el<HTMLElement>("driveSyncTransferBar");
  const connectBtn = el<HTMLButtonElement>("driveSyncConnectBtn");
  const reconnectBtn = el<HTMLButtonElement>("driveSyncReconnectBtn");
  const cancelBtn = el<HTMLButtonElement>("driveSyncCancelAuthBtn");
  const syncNowBtn = el<HTMLButtonElement>("driveSyncNowBtn");
  const pauseBtn = el<HTMLButtonElement>("driveSyncPauseBtn");
  const signOutBtn = el<HTMLButtonElement>("driveSyncSignOutBtn");
  const builtinHint = el<HTMLElement>("driveSyncBuiltinHint");
  const byoDetails = el<HTMLElement>("driveSyncByoDetails");
  const noticesSection = el<HTMLElement>("driveSyncNoticesSection");
  const noticesEl = el<HTMLElement>("driveSyncNoticesList");
  const devicesSection = el<HTMLElement>("driveSyncDevicesSection");
  const devicesEl = el<HTMLElement>("driveSyncDevicesList");
  const byoClientInput = el<HTMLInputElement>("driveSyncByoClientId");

  if (!statusEl) return;

  // 1. Top master switch
  if (enabledSwitch) {
    enabledSwitch.setAttribute("aria-pressed", String(Boolean(cfg.enabled)));
    enabledSwitch.disabled = !isTauri;
  }
  if (enabledDesc) {
    enabledDesc.textContent = cfg.enabled
      ? "关闭后保留本地书籍与批注"
      : "已关闭 · 仅使用本机书库，不影响本地书籍与批注";
  }

  // 2. Google Drive Account & Status Card
  if (connectedPane) connectedPane.hidden = !snap.auth.connected;
  if (signedOutPane) signedOutPane.hidden = snap.auth.connected;

  if (snap.auth.connected) {
    if (avatarEl) avatarEl.textContent = initialsOf(snap.auth.displayName, snap.auth.email);
    const hasName = Boolean(snap.auth.displayName?.trim());
    const hasEmail = Boolean(snap.auth.email?.trim());
    if (accountNameEl) {
      accountNameEl.textContent = hasName
        ? snap.auth.displayName!.trim()
        : hasEmail
          ? snap.auth.email!.trim()
          : `Google 账号 (${snap.auth.accountId ?? "已连接"})`;
    }
    if (accountEmailEl) {
      const showSubEmail = hasName && hasEmail;
      accountEmailEl.hidden = !showSubEmail;
      accountEmailEl.textContent = showSubEmail ? snap.auth.email!.trim() : "";
    }

    if (errorLineEl) {
      errorLineEl.hidden = true;
      errorLineEl.textContent = "";
    }
    if (transferWrap) transferWrap.hidden = true;
    if (reconnectBtn) reconnectBtn.hidden = true;
    if (syncNowBtn) syncNowBtn.hidden = false;
    if (pauseBtn) pauseBtn.hidden = false;
    if (signOutBtn) {
      signOutBtn.hidden = false;
      signOutBtn.disabled = authInProgress;
    }
    if (connectBtn) connectBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = !authInProgress;
    if (builtinHint) {
      builtinHint.hidden = true;
      builtinHint.textContent = "";
    }
    if (byoDetails) byoDetails.hidden = true;

    const lastSyncText = snap.lastSyncedAt ? `上次同步 ${fmtSyncTime(snap.lastSyncedAt)}` : "尚未同步";
    const pendingText = `待上传 ${snap.pendingOutboxCount} 项`;
    if (metaEl) metaEl.hidden = false;

    if (authInProgress) {
      statusEl.textContent = "等待授权…";
      statusEl.dataset.state = "syncing";
      if (syncNowBtn) syncNowBtn.disabled = true;
      if (pauseBtn) pauseBtn.disabled = true;
      if (metaEl) metaEl.textContent = "正在浏览器中完成 Google 授权…";
    } else if (!cfg.enabled) {
      statusEl.textContent = "已关闭";
      statusEl.dataset.state = "disabled";
      if (syncNowBtn) syncNowBtn.hidden = true;
      if (pauseBtn) pauseBtn.hidden = true;
      if (metaEl) metaEl.textContent = lastSyncText;
    } else if (snap.state === "auth_expired") {
      statusEl.textContent = "授权已失效";
      statusEl.dataset.state = "auth_expired";
      if (errorLineEl) {
        errorLineEl.hidden = false;
        errorLineEl.textContent = snap.lastError?.message || "Google 授权已过期，请重新登录以恢复同步。";
      }
      if (reconnectBtn) {
        reconnectBtn.hidden = false;
        reconnectBtn.disabled = !isTauri || authInProgress;
      }
      if (syncNowBtn) syncNowBtn.hidden = true;
      if (pauseBtn) pauseBtn.hidden = true;
      if (metaEl) metaEl.textContent = `${lastSyncText} · ${pendingText}`;
    } else if (snap.state === "error" || snap.state === "quota_exceeded" || snap.state === "disk_full") {
      statusEl.textContent = STATE_LABEL[snap.state];
      statusEl.dataset.state = snap.state;
      if (errorLineEl) {
        errorLineEl.hidden = false;
        errorLineEl.textContent = snap.lastError?.message || STATE_LABEL[snap.state];
      }
      if (syncNowBtn) syncNowBtn.disabled = !isTauri || authInProgress;
      if (pauseBtn) {
        pauseBtn.disabled = !isTauri;
        pauseBtn.textContent = cfg.pausedManual ? "继续同步" : "暂停同步";
      }
      if (metaEl) metaEl.textContent = `${lastSyncText} · ${pendingText}`;
    } else if (offline) {
      statusEl.textContent = "已离线";
      statusEl.dataset.state = "paused_offline";
      if (syncNowBtn) syncNowBtn.disabled = true;
      if (pauseBtn) {
        pauseBtn.disabled = !isTauri;
        pauseBtn.textContent = cfg.pausedManual ? "继续同步" : "暂停同步";
      }
      if (metaEl) metaEl.textContent = `等待恢复网络 · ${pendingText}`;
    } else if (snap.state === "syncing" || Boolean(snap.activeTransfer)) {
      statusEl.textContent = "正在同步…";
      statusEl.dataset.state = "syncing";
      if (syncNowBtn) syncNowBtn.disabled = true;
      if (pauseBtn) {
        pauseBtn.disabled = !isTauri;
        pauseBtn.textContent = "暂停同步";
      }
      if (metaEl) metaEl.textContent = `同步进行中 · ${pendingText}`;
      if (snap.activeTransfer && transferWrap && transferText && transferBar) {
        transferWrap.hidden = false;
        const dir = snap.activeTransfer.direction === "upload" ? "上传" : "下载";
        const pct = snap.activeTransfer.totalBytes > 0
          ? Math.min(100, Math.round((snap.activeTransfer.loadedBytes / snap.activeTransfer.totalBytes) * 100))
          : 0;
        transferText.textContent = `正在${dir}《${snap.activeTransfer.title}》(${fmtBytes(snap.activeTransfer.loadedBytes)} / ${fmtBytes(snap.activeTransfer.totalBytes)})`;
        if (transferPct) transferPct.textContent = `${pct}%`;
        transferBar.style.width = `${pct}%`;
      }
    } else if (snap.state === "paused_manual" || cfg.pausedManual) {
      statusEl.textContent = "已暂停";
      statusEl.dataset.state = "paused_manual";
      if (syncNowBtn) syncNowBtn.disabled = !isTauri || authInProgress;
      if (pauseBtn) {
        pauseBtn.disabled = !isTauri;
        pauseBtn.textContent = "继续同步";
      }
      if (metaEl) metaEl.textContent = `${lastSyncText} · ${pendingText}`;
    } else {
      statusEl.textContent = "已同步";
      statusEl.dataset.state = "idle";
      if (syncNowBtn) syncNowBtn.disabled = !isTauri || authInProgress;
      if (pauseBtn) {
        pauseBtn.disabled = !isTauri;
        pauseBtn.textContent = "暂停同步";
      }
      if (metaEl) metaEl.textContent = `${lastSyncText} · ${pendingText}`;
    }

    // Deduplicated Google Drive quota bar & label
    if (quotaText && quotaWrap && quotaFill) {
      if (snap.auth.quotaUsageBytes !== undefined && snap.auth.quotaLimitBytes) {
        const pct = Math.min(100, Math.max(2, (snap.auth.quotaUsageBytes / snap.auth.quotaLimitBytes) * 100));
        quotaText.hidden = false;
        quotaText.textContent = `云盘 ${fmtBytes(snap.auth.quotaUsageBytes)} / ${fmtBytes(snap.auth.quotaLimitBytes)}`;
        quotaWrap.hidden = false;
        quotaFill.style.width = `${pct.toFixed(1)}%`;
      } else if (snap.auth.quotaUsageBytes !== undefined) {
        quotaText.hidden = false;
        quotaText.textContent = `云盘已用 ${fmtBytes(snap.auth.quotaUsageBytes)}`;
        quotaWrap.hidden = true;
      } else {
        quotaText.hidden = true;
        quotaWrap.hidden = true;
      }
    }
  } else {
    // Disconnected layout
    statusEl.textContent = authInProgress ? "等待浏览器完成 Google 授权…" : STATE_LABEL[snap.state];
    statusEl.dataset.state = authInProgress ? "syncing" : snap.state;
    if (signedOutTitleEl) {
      signedOutTitleEl.textContent = authInProgress ? "等待浏览器完成 Google 授权…" : "未连接账号";
    }
    if (accountDescEl) {
      accountDescEl.textContent = isTauri
        ? "仅访问 Google Drive 中的 TauriView 目录"
        : "浏览器预览模式暂不支持连接 Google Drive";
    }
    if (metaEl) {
      const showMeta = Boolean(snap.lastSyncedAt) || Boolean(snap.lastError);
      metaEl.hidden = !showMeta;
      metaEl.textContent = showMeta && snap.lastError ? `错误：${snap.lastError.message}` : "";
    }
    if (quotaText) quotaText.hidden = true;
    if (quotaWrap) quotaWrap.hidden = true;
    if (transferWrap) transferWrap.hidden = true;
    if (errorLineEl) errorLineEl.hidden = true;
    if (connectBtn) {
      connectBtn.hidden = false;
      connectBtn.disabled = !isTauri || authInProgress;
      connectBtn.textContent = "连接 Google Drive";
    }
    if (cancelBtn) cancelBtn.hidden = !authInProgress;
    if (reconnectBtn) reconnectBtn.hidden = true;
    if (syncNowBtn) syncNowBtn.hidden = true;
    if (pauseBtn) pauseBtn.hidden = true;
    if (signOutBtn) signOutBtn.hidden = true;

    if (byoDetails) {
      byoDetails.hidden = Boolean(builtin?.configured) && !usingByoClient;
    }
    if (builtinHint) {
      if (!isTauri || builtin?.configured) {
        builtinHint.hidden = true;
        builtinHint.textContent = "";
      } else {
        builtinHint.hidden = false;
        builtinHint.textContent = "请在下方填写自定义 OAuth Client ID 后连接。";
      }
    }
  }

  if (byoClientInput && cfg.customClientId && !byoClientInput.value) {
    byoClientInput.value = cfg.customClientId;
  }

  // 3. Auto optimization controls & 4. Local storage summary
  syncSpaceControlState(snap, cfg);
  if (lastSpaceSummary) {
    renderSpaceSummary(lastSpaceSummary, snap, cfg);
  } else {
    renderSpaceSummary(EMPTY_SPACE_SUMMARY, snap, cfg);
  }
  if (isTauri && typeof engine?.getSpaceOptimizationSnapshot === "function") {
    void refreshDriveSyncSpaceStats();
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
    renderSnapshot(engine.getSnapshot());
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
  el<HTMLButtonElement>("driveSyncReconnectBtn")?.addEventListener("click", () => {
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
    updateConfigSafely({ pausedManual: !paused });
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
    const snap = engine.getSnapshot();
    const cfg = normalizedConfig(engine.getConfig());
    if (!snap.auth.connected && !cfg.enabled) {
      dispatchCloudToast("请先连接 Google Drive 账号");
      return;
    }
    const next = !cfg.enabled;
    updateConfigSafely({ enabled: next, pausedManual: false });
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

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onNetChange = () => {
      const engine = getDriveSyncEngine();
      if (engine) renderSnapshot(engine.getSnapshot());
    };
    window.addEventListener("online", onNetChange);
    window.addEventListener("offline", onNetChange);
  }
}

export async function refreshDriveSyncSettings(): Promise<void> {
  initDriveSyncSettings();
  await ensureEngineSubscribed();
  await refreshDriveSyncSpaceStats();
}
