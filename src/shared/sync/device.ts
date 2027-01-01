import type { DeviceFile } from "./schema";
import { validateDeviceId } from "./schema";
import { joinLogical, DEVICE_FILE } from "./layout";
import type { StoragePort } from "./backup";

export function newDeviceId(): string {
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : "00000000-0000-4000-8000-000000000000";
  return `dev_${random}`;
}

export async function readDevice(port: StoragePort): Promise<DeviceFile | undefined> {
  try {
    const text = await port.readText(joinLogical(port.root, DEVICE_FILE));
    if (!text) return undefined;
    const parsed = JSON.parse(text) as Partial<DeviceFile>;
    if (parsed.schemaVersion !== 2 || parsed.kind !== "device" || !parsed.deviceId || !validateDeviceId(parsed.deviceId)) {
      return undefined;
    }
    return {
      schemaVersion: 2,
      kind: "device",
      deviceId: parsed.deviceId,
      createdAt: Number(parsed.createdAt) || 0,
      hlc: {
        wall: Number(parsed.hlc?.wall) || 0,
        counter: Number(parsed.hlc?.counter) || 0,
      },
      nextSeq: Math.max(1, Math.floor(Number(parsed.nextSeq) || 1)),
    };
  } catch {
    return undefined;
  }
}

export async function writeDevice(port: StoragePort, device: DeviceFile): Promise<void> {
  await port.writeTextAtomic(
    joinLogical(port.root, DEVICE_FILE),
    JSON.stringify(device, null, 2),
  );
}

export async function ensureDevice(port: StoragePort, now = Date.now()): Promise<DeviceFile> {
  const existing = await readDevice(port);
  if (existing) return existing;
  const device: DeviceFile = {
    schemaVersion: 2,
    kind: "device",
    deviceId: newDeviceId(),
    createdAt: now,
    hlc: { wall: 0, counter: 0 },
    nextSeq: 1,
  };
  await writeDevice(port, device);
  return device;
}
