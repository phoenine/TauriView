/**
 * Lightweight WebP cover thumbnail generation (max width 420px, quality 80, ~30KB per book).
 * Shared DOM logic; safely returns undefined outside a browser/WebView environment.
 */
export interface CoverThumbnailOptions {
  maxWidth?: number;
  quality?: number;
}

async function encodeCanvasWebp(
  source: CanvasImageSource,
  width: number,
  height: number,
  quality: number,
): Promise<Uint8Array | undefined> {
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 420 / Math.max(1, width));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.drawImage(source, 0, 0, targetW, targetH);
    if (typeof canvas.toBlob !== "function") return undefined;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), "image/webp", quality));
    if (!blob) return undefined;
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return undefined;
  }
}

export async function makeCoverThumbnailWebp(
  bytes: Uint8Array,
  options: CoverThumbnailOptions = {},
): Promise<Uint8Array | undefined> {
  if (!bytes || !bytes.byteLength) return undefined;
  if (typeof document === "undefined" || typeof Blob === "undefined") return undefined;
  const maxWidth = options.maxWidth ?? 420;
  const quality = options.quality ?? 0.8;
  try {
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(new Blob([bytes as unknown as BlobPart]));
      try {
        const scale = Math.min(1, maxWidth / Math.max(1, bitmap.width));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        return await encodeCanvasWebp(bitmap, w, h, quality);
      } finally {
        bitmap.close?.();
      }
    }
    if (typeof Image !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart]));
      try {
        const img = await new Promise<HTMLImageElement | null>((resolve) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => resolve(null);
          el.src = url;
        });
        if (!img) return undefined;
        return await encodeCanvasWebp(img, img.naturalWidth || 420, img.naturalHeight || 600, quality);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}
