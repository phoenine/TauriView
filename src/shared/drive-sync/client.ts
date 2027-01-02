/**
 * Tauri IPC transport client for Rust `src-tauri/src/shared/drive_sync`.
 * Degrades cleanly in browser dev mode (`isTauri === false`) without throwing at module import time.
 */
import { isTauri } from "../../platform";
import type {
  BuiltinClientInfo,
  CustomOAuthClientInput,
  DriveChangesResponse,
  DriveDownloadResult,
  DriveFileMeta,
  DriveLayout,
  DriveTransferProgress,
  DriveTransport,
  DriveUploadResult,
  SyncAuthStatus,
} from "./types";
import { DriveSyncError, parseDriveIpcError } from "./types";

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri) {
    throw new DriveSyncError("unsupported_runtime", "Google Drive 同步仅支持桌面客户端（Tauri）环境");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw parseDriveIpcError(err);
  }
}

export function createTauriDriveTransport(): DriveTransport {
  return {
    async builtinClientInfo(): Promise<BuiltinClientInfo> {
      if (!isTauri) {
        return { configured: false, defaultDeviceName: "Browser Dev" };
      }
      return tauriInvoke<BuiltinClientInfo>("drive_builtin_client_info");
    },

    async authStart(customClient?: CustomOAuthClientInput | null): Promise<SyncAuthStatus> {
      return tauriInvoke<SyncAuthStatus>("drive_auth_start", {
        customClient: customClient ?? null,
      });
    },

    async authCancel(): Promise<void> {
      if (!isTauri) return;
      await tauriInvoke<void>("drive_auth_cancel");
    },

    async authStatus(): Promise<SyncAuthStatus> {
      if (!isTauri) return { connected: false };
      return tauriInvoke<SyncAuthStatus>("drive_auth_status");
    },

    async authSignOut(): Promise<void> {
      if (!isTauri) return;
      await tauriInvoke<void>("drive_auth_sign_out");
    },

    async ensureLayout(): Promise<DriveLayout> {
      return tauriInvoke<DriveLayout>("drive_ensure_layout");
    },

    async getStartPageToken(): Promise<string> {
      return tauriInvoke<string>("drive_get_start_token");
    },

    async listChanges(pageToken: string): Promise<DriveChangesResponse> {
      return tauriInvoke<DriveChangesResponse>("drive_list_changes", { pageToken });
    },

    async listFiles(query: string): Promise<DriveFileMeta[]> {
      return tauriInvoke<DriveFileMeta[]>("drive_list_files", { query });
    },

    async readJson(fileId: string): Promise<string> {
      return tauriInvoke<string>("drive_read_json", { fileId });
    },

    async upsertJson(params): Promise<DriveFileMeta> {
      return tauriInvoke<DriveFileMeta>("drive_upsert_json", {
        fileId: params.fileId ?? null,
        name: params.name,
        parentId: params.parentId,
        appProperties: params.appProperties,
        jsonText: params.jsonText,
      });
    },

    async trashFile(fileId: string): Promise<DriveFileMeta> {
      return tauriInvoke<DriveFileMeta>("drive_trash_file", { fileId });
    },

    async untrashFile(fileId: string): Promise<DriveFileMeta> {
      return tauriInvoke<DriveFileMeta>("drive_untrash_file", { fileId });
    },

    async uploadEpub(params): Promise<DriveUploadResult> {
      if (!isTauri) {
        throw new DriveSyncError("unsupported_runtime", "Google Drive 同步仅支持桌面客户端（Tauri）环境");
      }
      const { invoke, Channel } = await import("@tauri-apps/api/core");
      const progress = new Channel<DriveTransferProgress>();
      progress.onmessage = (ev) => {
        params.onProgress?.(ev);
      };
      try {
        return await invoke<DriveUploadResult>("drive_epub_upload", {
          fileHash: params.fileHash,
          localPath: params.localPath,
          fileName: params.fileName,
          booksFolderId: params.booksFolderId,
          resumeSessionUri: params.resumeSessionUri ?? null,
          progress,
        });
      } catch (err) {
        throw parseDriveIpcError(err);
      }
    },

    async downloadEpub(params): Promise<DriveDownloadResult> {
      if (!isTauri) {
        throw new DriveSyncError("unsupported_runtime", "Google Drive 同步仅支持桌面客户端（Tauri）环境");
      }
      const { invoke, Channel } = await import("@tauri-apps/api/core");
      const progress = new Channel<DriveTransferProgress>();
      progress.onmessage = (ev) => {
        params.onProgress?.(ev);
      };
      try {
        return await invoke<DriveDownloadResult>("drive_epub_download", {
          fileHash: params.fileHash,
          driveFileId: params.driveFileId,
          tempPartPath: params.tempPartPath,
          expectedSize: params.expectedSize,
          progress,
        });
      } catch (err) {
        throw parseDriveIpcError(err);
      }
    },

    async cancelTransfers(): Promise<void> {
      if (!isTauri) return;
      await tauriInvoke<void>("drive_cancel_transfers");
    },

    async getFile(fileId: string): Promise<DriveFileMeta> {
      return tauriInvoke<DriveFileMeta>("drive_get_file", { fileId });
    },

    async uploadCover(params): Promise<DriveFileMeta> {
      if (!isTauri) {
        throw new DriveSyncError("unsupported_runtime", "Google Drive 同步仅支持桌面客户端（Tauri）环境");
      }
      return tauriInvoke<DriveFileMeta>("drive_cover_upload", {
        fileHash: params.fileHash,
        localPath: params.localPath,
        fileName: params.fileName,
        coversFolderId: params.coversFolderId,
      });
    },

    async downloadCover(params): Promise<{ tempPath: string; size: number }> {
      if (!isTauri) {
        throw new DriveSyncError("unsupported_runtime", "Google Drive 同步仅支持桌面客户端（Tauri）环境");
      }
      return tauriInvoke<{ tempPath: string; size: number }>("drive_cover_download", {
        fileHash: params.fileHash,
        driveFileId: params.driveFileId,
        tempPath: params.tempPath,
      });
    },

    async isMeteredNetwork(): Promise<boolean | null> {
      if (!isTauri) return null;
      try {
        const metered = await tauriInvoke<boolean>("drive_is_metered_network");
        return Boolean(metered);
      } catch {
        return null;
      }
    },
  };
}
