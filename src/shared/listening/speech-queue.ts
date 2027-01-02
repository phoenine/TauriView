import type { SpeechSegment } from "./types";

/** One synthesis at a time. Reuse pending clips across adjacent segments and discard stale work on seek. */
export class SpeechQueue {
  private clips = new Map<number, Promise<ArrayBuffer>>();
  private generation = 0;
  private tail = Promise.resolve();

  constructor(private readonly generate: (text: string) => Promise<ArrayBuffer>) {}

  reset() {
    this.generation++;
    this.clips.clear();
  }

  get(segments: SpeechSegment[], index: number): Promise<ArrayBuffer> {
    const hit = this.clips.get(index);
    if (hit) return hit;
    const generation = this.generation;
    const pending = this.tail.then(() => {
      if (generation !== this.generation) throw new DOMException("已切换朗读位置", "AbortError");
      return this.generate(segments[index].text);
    });
    this.tail = pending.then(() => {}, () => {
      if (this.clips.get(index) === pending) this.clips.delete(index);
    });
    this.clips.set(index, pending);
    return pending;
  }

  async preload(segments: SpeechSegment[], at: number, count: number) {
    const generation = this.generation;
    for (const key of this.clips.keys()) if (key <= at || key > at + count) this.clips.delete(key);
    for (let i = at + 1; i <= at + count && i < segments.length; i++) {
      if (this.generation !== generation) return;
      try { await this.get(segments, i); }
      catch { return; } // Retry when this segment is requested for playback.
    }
  }
}
