import type { Update } from "@tauri-apps/plugin-updater";
import { isTauri } from "../../platform";
import {
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  isAllowedAboutUrl,
} from "./issue-template";

export interface AppRuntimeInfo {
  version: string;
  os: string;
  osVersion: string;
  arch: string;
  osLabel: string;
  engine: string;
  assetPlatform: string;
  repoUrl: string;
  updaterMode: "auto" | "manual";
  updaterReason: string | null;
  updaterHint: string | null;
}

export type UpdateStateKind =
  | "up_to_date"
  | "checking"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "error";

export interface UpdateSnapshot {
  kind: UpdateStateKind;
  currentVersion: string;
  newVersion: string | null;
  publishedAt: string | null;
  notes: string | null;
  releaseUrl: string | null;
  downloadUrl: string | null;
  assetName: string | null;
  assetSize: number | null;
  mode: "auto" | "manual";
  degradedHint: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  errorMessage: string | null;
  lastCheckedAt: number | null;
  noReleases: boolean;
  isApplying: boolean;
}

interface GithubReleaseCheckResult {
  status: "available" | "up_to_date" | "not_modified" | "no_releases";
  currentVersion: string;
  latestVersion: string | null;
  publishedAt: string | null;
  notes: string | null;
  releaseUrl: string | null;
  downloadUrl: string | null;
  assetName: string | null;
  assetSize: number | null;
  etag: string | null;
}

interface PersistedMeta {
  lastCheckedAt: number | null;
  etag: string | null;
  cachedAvailable?: {
    newVersion: string;
    publishedAt: string | null;
    notes: string | null;
    releaseUrl: string | null;
    downloadUrl: string | null;
    assetName: string | null;
    assetSize: number | null;
  } | null;
}

const META_STORAGE_KEY = "tauriview.updater.meta";
const AUTO_CHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function fallbackVersion(): string {
  return typeof __APP_VERSION__ === "string" && __APP_VERSION__.trim()
    ? __APP_VERSION__.trim()
    : "0.1.0";
}

function loadMeta(): PersistedMeta {
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY);
    if (!raw) return { lastCheckedAt: null, etag: null, cachedAvailable: null };
    const parsed = JSON.parse(raw) as Partial<PersistedMeta>;
    return {
      lastCheckedAt: typeof parsed.lastCheckedAt === "number" ? parsed.lastCheckedAt : null,
      etag: typeof parsed.etag === "string" ? parsed.etag : null,
      cachedAvailable: parsed.cachedAvailable ?? null,
    };
  } catch {
    return { lastCheckedAt: null, etag: null, cachedAvailable: null };
  }
}

function saveMeta(meta: PersistedMeta): void {
  try {
    localStorage.setItem(META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    /* localStorage 不可用时仅保留内存态 */
  }
}

let runtimeCache: AppRuntimeInfo | null = null;
let pendingUpdate: Update | null = null;
let activeCheckPromise: Promise<UpdateSnapshot> | null = null;
let persisted = loadMeta();

let snapshot: UpdateSnapshot = {
  kind: "up_to_date",
  currentVersion: fallbackVersion(),
  newVersion: null,
  publishedAt: null,
  notes: null,
  releaseUrl: GITHUB_RELEASES_URL,
  downloadUrl: null,
  assetName: null,
  assetSize: null,
  mode: "manual",
  degradedHint: null,
  downloadedBytes: 0,
  totalBytes: null,
  percent: null,
  errorMessage: null,
  lastCheckedAt: persisted.lastCheckedAt,
  noReleases: false,
  isApplying: false,
};

const listeners = new Set<(next: UpdateSnapshot) => void>();

function emit(patch: Partial<UpdateSnapshot>): UpdateSnapshot {
  snapshot = { ...snapshot, ...patch };
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch {
      /* 单个订阅者异常不影响状态广播 */
    }
  }
  return snapshot;
}

export function getUpdateSnapshot(): UpdateSnapshot {
  return snapshot;
}

export function subscribeUpdater(fn: (next: UpdateSnapshot) => void): () => void {
  listeners.add(fn);
  fn(snapshot);
  return () => listeners.delete(fn);
}

export async function getAppRuntimeInfo(): Promise<AppRuntimeInfo> {
  if (runtimeCache) return runtimeCache;

  const browserDefault: AppRuntimeInfo = {
    version: fallbackVersion(),
    os: "browser",
    osVersion: "浏览器预览",
    arch: "web",
    osLabel: "浏览器预览模式",
    engine: "Browser",
    assetPlatform: "browser",
    repoUrl: GITHUB_REPO_URL,
    updaterMode: "manual",
    updaterReason: "browser_preview",
    updaterHint: "浏览器预览模式不支持应用内原地更新，点击按钮将前往 GitHub Releases 页面下载。",
  };

  if (!isTauri) {
    runtimeCache = browserDefault;
    emit({
      currentVersion: browserDefault.version,
      mode: "manual",
      degradedHint: browserDefault.updaterHint,
    });
    return browserDefault;
  }

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const info = await invoke<AppRuntimeInfo>("get_app_runtime_info");
    try {
      const { getVersion } = await import("@tauri-apps/api/app");
      const appVer = await getVersion();
      if (appVer && appVer.trim()) info.version = appVer.trim();
    } catch {
      /* 保留 Rust package_info 版本 */
    }
    runtimeCache = info;
    emit({
      currentVersion: info.version,
      mode: info.updaterMode,
      degradedHint: info.updaterHint,
    });
    return info;
  } catch {
    runtimeCache = browserDefault;
    return browserDefault;
  }
}

export async function openAboutUrl(url: string): Promise<void> {
  if (!isAllowedAboutUrl(url)) {
    throw new Error("目标链接不在 TauriView 官方 GitHub 白名单内");
  }
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_about_url", { url });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

async function releasePendingUpdate(): Promise<void> {
  if (!pendingUpdate) return;
  const old = pendingUpdate;
  pendingUpdate = null;
  try {
    await old.close();
  } catch {
    /* 资源已释放 */
  }
}

async function checkViaGithubFallback(
  info: AppRuntimeInfo,
  silent: boolean,
): Promise<UpdateSnapshot> {
  if (!isTauri) {
    const now = Date.now();
    persisted = { ...persisted, lastCheckedAt: now };
    saveMeta(persisted);
    return emit({
      kind: "up_to_date",
      currentVersion: info.version,
      mode: "manual",
      degradedHint: info.updaterHint,
      lastCheckedAt: now,
      errorMessage: null,
      noReleases: false,
    });
  }

  const { invoke } = await import("@tauri-apps/api/core");
  const result = await invoke<GithubReleaseCheckResult>("check_github_release", {
    etag: persisted.etag,
  });

  const now = Date.now();
  if (result.status === "not_modified") {
    persisted = { ...persisted, lastCheckedAt: now, etag: result.etag ?? persisted.etag };
    saveMeta(persisted);
    if (persisted.cachedAvailable) {
      return emit({
        kind: "available",
        currentVersion: info.version,
        mode: "manual",
        degradedHint: info.updaterHint,
        lastCheckedAt: now,
        errorMessage: null,
        noReleases: false,
        ...persisted.cachedAvailable,
      });
    }
    return emit({
      kind: "up_to_date",
      currentVersion: info.version,
      mode: "manual",
      degradedHint: info.updaterHint,
      lastCheckedAt: now,
      errorMessage: null,
      noReleases: false,
    });
  }

  if (result.status === "no_releases") {
    persisted = { lastCheckedAt: now, etag: result.etag, cachedAvailable: null };
    saveMeta(persisted);
    return emit({
      kind: "up_to_date",
      currentVersion: info.version,
      newVersion: null,
      publishedAt: null,
      notes: null,
      releaseUrl: result.releaseUrl ?? GITHUB_RELEASES_URL,
      downloadUrl: null,
      assetName: null,
      assetSize: null,
      mode: "manual",
      degradedHint: info.updaterHint,
      lastCheckedAt: now,
      errorMessage: null,
      noReleases: true,
    });
  }

  if (result.status === "available" && result.latestVersion) {
    const available = {
      newVersion: result.latestVersion,
      publishedAt: result.publishedAt,
      notes: result.notes,
      releaseUrl: result.releaseUrl ?? GITHUB_RELEASES_URL,
      downloadUrl: result.downloadUrl ?? result.releaseUrl ?? GITHUB_RELEASES_URL,
      assetName: result.assetName,
      assetSize: result.assetSize,
    };
    persisted = { lastCheckedAt: now, etag: result.etag, cachedAvailable: available };
    saveMeta(persisted);
    return emit({
      kind: "available",
      currentVersion: info.version,
      mode: "manual",
      degradedHint: info.updaterHint,
      lastCheckedAt: now,
      errorMessage: null,
      noReleases: false,
      ...available,
    });
  }

  persisted = { lastCheckedAt: now, etag: result.etag, cachedAvailable: null };
  saveMeta(persisted);
  if (silent && snapshot.kind === "ready") return snapshot;
  return emit({
    kind: "up_to_date",
    currentVersion: info.version,
    newVersion: null,
    publishedAt: result.publishedAt,
    notes: null,
    releaseUrl: result.releaseUrl ?? GITHUB_RELEASES_URL,
    downloadUrl: null,
    assetName: null,
    assetSize: null,
    mode: "manual",
    degradedHint: info.updaterHint,
    lastCheckedAt: now,
    errorMessage: null,
    noReleases: false,
  });
}

export async function checkForUpdates(opts?: {
  silent?: boolean;
  force?: boolean;
}): Promise<UpdateSnapshot> {
  const silent = Boolean(opts?.silent);
  const force = Boolean(opts?.force);

  if (activeCheckPromise) return activeCheckPromise;
  if (snapshot.kind === "downloading" || snapshot.kind === "verifying" || snapshot.isApplying) {
    return snapshot;
  }

  if (silent) {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return snapshot;
    }
    if (
      !force &&
      persisted.lastCheckedAt !== null &&
      Date.now() - persisted.lastCheckedAt < AUTO_CHECK_COOLDOWN_MS
    ) {
      return snapshot;
    }
  }

  activeCheckPromise = (async () => {
    const info = await getAppRuntimeInfo();
    if (!silent) {
      emit({
        kind: "checking",
        currentVersion: info.version,
        mode: info.updaterMode,
        degradedHint: info.updaterHint,
        errorMessage: null,
      });
    }

    try {
      await releasePendingUpdate();

      if (isTauri && info.updaterMode === "auto") {
        try {
          const { check } = await import("@tauri-apps/plugin-updater");
          const update = await check({ timeout: 15000 });
          const now = Date.now();
          persisted = { ...persisted, lastCheckedAt: now };
          saveMeta(persisted);

          if (!update) {
            return emit({
              kind: "up_to_date",
              currentVersion: info.version,
              newVersion: null,
              publishedAt: null,
              notes: null,
              releaseUrl: GITHUB_RELEASES_URL,
              downloadUrl: null,
              assetName: null,
              assetSize: null,
              mode: "auto",
              degradedHint: null,
              lastCheckedAt: now,
              errorMessage: null,
              noReleases: false,
            });
          }

          pendingUpdate = update;
          const cleanVer = update.version.trim().replace(/^v/i, "");
          return emit({
            kind: "available",
            currentVersion: info.version,
            newVersion: cleanVer,
            publishedAt: update.date ?? null,
            notes: update.body ?? null,
            releaseUrl: `${GITHUB_REPO_URL}/releases/tag/v${cleanVer}`,
            downloadUrl: `${GITHUB_REPO_URL}/releases/tag/v${cleanVer}`,
            assetName: null,
            assetSize: null,
            mode: "auto",
            degradedHint: null,
            downloadedBytes: 0,
            totalBytes: null,
            percent: null,
            lastCheckedAt: now,
            errorMessage: null,
            noReleases: false,
          });
        } catch (updaterError) {
          // 若仓库尚未发布 latest.json，自动回退到 GitHub Releases API 检查，避免误报瘫痪
          try {
            return await checkViaGithubFallback(info, silent);
          } catch {
            throw updaterError;
          }
        }
      }

      return await checkViaGithubFallback(info, silent);
    } catch (error) {
      if (silent) return snapshot;
      const msg =
        error instanceof Error && error.message
          ? error.message
          : typeof error === "string" && error
            ? error
            : "无法连接到 GitHub 更新服务器，请检查网络连接后重试。";
      return emit({
        kind: "error",
        currentVersion: info.version,
        errorMessage: msg,
        lastCheckedAt: Date.now(),
      });
    }
  })().finally(() => {
    activeCheckPromise = null;
  });

  return activeCheckPromise;
}

export async function startUpdateDownload(): Promise<void> {
  if (snapshot.mode === "manual" || !pendingUpdate) {
    const target = snapshot.downloadUrl ?? snapshot.releaseUrl ?? GITHUB_RELEASES_URL;
    await openAboutUrl(target);
    return;
  }

  if (snapshot.kind === "downloading" || snapshot.kind === "verifying") return;

  const targetUpdate = pendingUpdate;
  let downloaded = 0;
  let total: number | null = null;

  emit({
    kind: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    percent: 0,
    errorMessage: null,
  });

  try {
    await targetUpdate.download((event) => {
      if (event.event === "Started") {
        total = typeof event.data.contentLength === "number" && event.data.contentLength > 0
          ? event.data.contentLength
          : null;
        emit({
          kind: "downloading",
          downloadedBytes: 0,
          totalBytes: total,
          percent: total ? 0 : null,
        });
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        const pct = total ? Math.min(99, Math.round((downloaded / total) * 100)) : null;
        emit({
          kind: "downloading",
          downloadedBytes: downloaded,
          totalBytes: total,
          percent: pct,
        });
      } else if (event.event === "Finished") {
        emit({
          kind: "verifying",
          downloadedBytes: total ?? downloaded,
          totalBytes: total,
          percent: 100,
        });
      }
    });

    emit({
      kind: "ready",
      downloadedBytes: total ?? downloaded,
      totalBytes: total,
      percent: 100,
      errorMessage: null,
    });
  } catch (error) {
    const msg =
      error instanceof Error && error.message
        ? error.message
        : typeof error === "string" && error
          ? error
          : "下载或校验更新包失败，请重试或前往 GitHub 手动下载。";
    emit({
      kind: "error",
      errorMessage: msg,
    });
  }
}

/**
 * 重启并应用已下载校验完成的更新包。
 * 在调用 install() 之前先执行全量落盘（停听书 + flushStorage + flushDriveSync），
 * 防止 Windows NSIS preinstall taskkill 或重启丢失阅读进度与批注。
 */
export async function applyReadyUpdate(
  prepareBeforeRestart: () => Promise<void>,
): Promise<void> {
  if (!pendingUpdate || snapshot.kind !== "ready" || snapshot.isApplying) return;
  emit({ isApplying: true, errorMessage: null });

  try {
    await prepareBeforeRestart();
    await pendingUpdate.install({ restartAfterInstall: true });
    // Windows 上 install() 启动 NSIS 后会自动退出当前进程；
    // macOS 上 install() 原地替换 .app 后不会自动退出，需显式 relaunch()。
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  } catch (error) {
    const msg =
      error instanceof Error && error.message
        ? error.message
        : typeof error === "string" && error
          ? error
          : "安装更新失败，请重试或前往 GitHub 手动下载安装包。";
    emit({
      kind: "error",
      isApplying: false,
      errorMessage: msg,
    });
  }
}
