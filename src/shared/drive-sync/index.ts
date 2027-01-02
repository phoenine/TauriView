/**
 * App-level singleton entrypoint for Google Drive EPUB sync.
 */
import * as storage from "../storage";
import { createTauriDriveTransport } from "./client";
import { DriveSyncEngine } from "./engine";
import { createAppFoundationAdapter } from "./foundation-adapter";
import type { SyncStatusSnapshot } from "./types";

export * from "./types";
export * from "./gc";
export * from "./eviction";
export * from "./outbox";
export * from "./foundation-adapter";
export * from "./client";
export * from "./engine";

let engineInstance: DriveSyncEngine | null = null;
let onMaterializedCallback: (() => void | Promise<void>) | undefined;

export function getDriveSyncEngine(): DriveSyncEngine | null {
  return engineInstance;
}

export async function initDriveSync(options: {
  onRemoteDataMaterialized?: () => void | Promise<void>;
} = {}): Promise<DriveSyncEngine | null> {
  if (options.onRemoteDataMaterialized) {
    onMaterializedCallback = options.onRemoteDataMaterialized;
  }
  if (engineInstance) return engineInstance;
  const rt = storage.getStorageDriveRuntime();
  if (!rt) return null;
  engineInstance = new DriveSyncEngine({
    port: rt.port,
    adapter: createAppFoundationAdapter(),
    transport: createTauriDriveTransport(),
    onRemoteDataMaterialized: () => onMaterializedCallback?.(),
  });
  await engineInstance.start();
  return engineInstance;
}

export function getDriveSyncSnapshot(): SyncStatusSnapshot | null {
  return engineInstance?.getSnapshot() ?? null;
}

export async function flushDriveSyncBeforeClose(): Promise<void> {
  if (!engineInstance) return;
  await engineInstance.flushBeforeClose(2500);
}
