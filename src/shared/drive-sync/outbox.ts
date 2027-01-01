/**
 * Persistent Drive sync outbox (`state/drive-sync/outbox.json`) + debounced flush scheduler.
 * Only tracks local authored shards and local EPUB uploads; remote pulls never enqueue outbox items.
 */
import type { StoragePort } from "../sync/backup";
import { joinLogical } from "../sync/layout";
import type { BookId, DeviceId, HashHex } from "../sync/schema";
import type { AuthoredShardRef, DriveOutboxFile, DriveOutboxItem, OutboxItemKind } from "./types";

export const OUTBOX_REL_PATH = "state/drive-sync/outbox.json";

export function outboxKeyForShard(ref: AuthoredShardRef): string {
  switch (ref.kind) {
    case "book_shard":
      return `book:${ref.bookId}:${ref.deviceId}`;
    case "progress_shard":
      return `progress:${ref.bookId}:${ref.deviceId}`;
    case "links_shard":
      return `links:${ref.deviceId}`;
    case "stats_shard":
      return `stats:${ref.deviceId}`;
  }
}

export function outboxKeyForEpub(fileHash: HashHex): string {
  return `epub:${fileHash}`;
}

export function debounceDelayMsForKind(kind: OutboxItemKind): number {
  switch (kind) {
    case "book_shard":
    case "links_shard":
      return 3_000;
    case "progress_shard":
    case "stats_shard":
      return 15_000;
    case "epub_upload":
      return 2_000;
  }
}

export class DriveOutboxStore {
  private data: DriveOutboxFile = { schemaVersion: 1, nextSeq: 1, items: [] };
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly port: StoragePort;
  private readonly nowFn: () => number;

  constructor(port: StoragePort, nowFn: () => number = () => Date.now()) {
    this.port = port;
    this.nowFn = nowFn;
  }

  private get absPath(): string {
    return joinLogical(this.port.root, OUTBOX_REL_PATH);
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await this.port.readText(this.absPath);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<DriveOutboxFile>;
      if (parsed?.schemaVersion === 1 && Array.isArray(parsed.items)) {
        this.data = {
          schemaVersion: 1,
          nextSeq: Math.max(1, Number(parsed.nextSeq) || 1),
          items: parsed.items.filter((it): it is DriveOutboxItem => Boolean(it && typeof it.key === "string")),
        };
      }
    } catch {
      this.data = { schemaVersion: 1, nextSeq: 1, items: [] };
    }
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writeChain = this.writeChain
      .then(async () => {
        await this.port.mkdir(this.absPath.slice(0, this.absPath.lastIndexOf("/")));
        await this.port.writeTextAtomic(this.absPath, snapshot);
      })
      .catch(() => { /* keep in-memory queue intact even if disk write transiently fails */ });
    return this.writeChain;
  }

  async enqueueShard(ref: AuthoredShardRef): Promise<DriveOutboxItem> {
    await this.load();
    const key = outboxKeyForShard(ref);
    const seq = this.data.nextSeq++;
    const now = this.nowFn();
    const existing = this.data.items.find((i) => i.key === key);
    if (existing) {
      existing.seq = seq;
      existing.enqueuedAt = now;
      existing.nextRetryAt = undefined;
      existing.lastError = undefined;
      await this.persist();
      return { ...existing };
    }
    const item: DriveOutboxItem = {
      key,
      kind: ref.kind,
      bookId: "bookId" in ref ? ref.bookId : undefined,
      deviceId: ref.deviceId,
      seq,
      enqueuedAt: now,
      attempts: 0,
    };
    this.data.items.push(item);
    await this.persist();
    return { ...item };
  }

  async enqueueEpubUpload(fileHash: HashHex, bookId?: BookId): Promise<DriveOutboxItem> {
    await this.load();
    const key = outboxKeyForEpub(fileHash);
    const seq = this.data.nextSeq++;
    const now = this.nowFn();
    const existing = this.data.items.find((i) => i.key === key);
    if (existing) {
      existing.seq = seq;
      existing.enqueuedAt = now;
      existing.nextRetryAt = undefined;
      existing.lastError = undefined;
      if (bookId) existing.bookId = bookId;
      await this.persist();
      return { ...existing };
    }
    const item: DriveOutboxItem = {
      key,
      kind: "epub_upload",
      fileHash,
      bookId,
      seq,
      enqueuedAt: now,
      attempts: 0,
    };
    this.data.items.push(item);
    await this.persist();
    return { ...item };
  }

  /**
   * Acknowledge an item ONLY if its `seq` has not advanced while the upload was in flight
   * (anti-race: edits made during an upload remain queued for the next pass).
   */
  async ack(key: string, expectedSeq: number): Promise<boolean> {
    await this.load();
    const idx = this.data.items.findIndex((i) => i.key === key);
    if (idx === -1) return false;
    if (this.data.items[idx].seq !== expectedSeq) return false;
    this.data.items.splice(idx, 1);
    await this.persist();
    return true;
  }

  async recordFailure(key: string, errorMessage: string, retryDelayMs?: number): Promise<void> {
    await this.load();
    const item = this.data.items.find((i) => i.key === key);
    if (!item) return;
    item.attempts += 1;
    item.lastError = errorMessage;
    const backoff = retryDelayMs ?? Math.min(30 * 60_000, 15_000 * Math.pow(2, Math.min(item.attempts - 1, 6)));
    item.nextRetryAt = this.nowFn() + backoff;
    await this.persist();
  }

  async clearAll(): Promise<void> {
    await this.load();
    this.data.items = [];
    await this.persist();
  }

  async listReady(now = this.nowFn(), ignoreBackoff = false): Promise<DriveOutboxItem[]> {
    await this.load();
    return this.data.items
      .filter((i) => ignoreBackoff || !i.nextRetryAt || i.nextRetryAt <= now)
      .map((i) => ({ ...i }))
      .sort((a, b) => a.seq - b.seq);
  }

  async listAll(): Promise<DriveOutboxItem[]> {
    await this.load();
    return this.data.items.map((i) => ({ ...i })).sort((a, b) => a.seq - b.seq);
  }

  getPendingCount(): number {
    return this.data.items.length;
  }

  hasPending(key: string): boolean {
    return this.data.items.some((i) => i.key === key);
  }

  /** Filter outbox entries targeting a specific deviceId if needed. */
  async getPendingShardKeys(deviceId: DeviceId): Promise<string[]> {
    await this.load();
    return this.data.items
      .filter((i) => i.kind !== "epub_upload" && i.deviceId === deviceId)
      .map((i) => i.key);
  }
}
