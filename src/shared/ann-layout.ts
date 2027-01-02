/**
 * Pure layout & pagination helpers for the Annotations view:
 * - Mutually exclusive accordion group state (defaults to most recently read book)
 * - Batched lazy-rendering slice calculator
 * - Shortest-column masonry column picker (no column jumping on incremental append)
 */

export const ANN_BATCH_SIZE = 24;

export interface AnnAccordionInput {
  groupIds: readonly string[];
  /** Explicit single-book filter (`annFilterBook`), or empty string */
  filterBookId: string;
  /** Most recently read book id from `lastRead()?.id` */
  recentReadBookId?: string | null;
  /**
   * Current user accordion choice:
   * - `undefined`: initial state (auto-expand default book)
   * - `null`: user explicitly collapsed all groups
   * - `string`: user explicitly expanded this book id
   */
  selectedBookId: string | null | undefined;
}

/**
 * Determine which single book group (if any) should be expanded.
 * At most one book is expanded at a time (accordion).
 */
export function resolveExpandedAnnBook(input: AnnAccordionInput): string | null {
  const { groupIds, filterBookId, recentReadBookId, selectedBookId } = input;
  if (!groupIds.length) return null;
  if (filterBookId && groupIds.includes(filterBookId)) return filterBookId;
  if (selectedBookId === null) return null;
  if (selectedBookId && groupIds.includes(selectedBookId)) return selectedBookId;
  if (recentReadBookId && groupIds.includes(recentReadBookId)) return recentReadBookId;
  return groupIds[0];
}

/** Toggle a book group in mutually exclusive accordion mode. */
export function toggleExpandedAnnBook(currentExpandedId: string | null, clickedBookId: string): string | null {
  return currentExpandedId === clickedBookId ? null : clickedBookId;
}

/**
 * Extract only the final meaningful section label from a hierarchical chapter path.
 * Splits on ›, >, /, · (and full-width slash), trimming whitespace and skipping empty segments.
 */
export function shortChapterLabel(path: string): string {
  const raw = (path ?? "").trim();
  if (!raw) return "";
  const parts = raw
    .split(/[›>／/·]/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : raw;
}

/** Pick the index of the shortest column (ties break left-to-right). */
export function pickShortestColumn(heights: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < heights.length; i++) {
    if (heights[i] < heights[best]) best = i;
  }
  return best;
}

/** Compute the next lazy-render batch slice. */
export function nextAnnBatch<T>(
  items: readonly T[],
  renderedCount: number,
  batchSize = ANN_BATCH_SIZE,
): { batch: T[]; nextRendered: number; remaining: number } {
  const start = Math.max(0, Math.min(renderedCount, items.length));
  const step = Math.max(1, batchSize);
  const end = Math.min(items.length, start + step);
  return {
    batch: items.slice(start, end),
    nextRendered: end,
    remaining: items.length - end,
  };
}

/**
 * Distribute items with known/estimated heights across `columnCount` columns
 * using the shortest-column-first strategy, preserving existing column heights
 * so incremental batch appends never move earlier cards.
 */
export function distributeShortestColumn<T>(
  items: readonly T[],
  columnCount: number,
  measureHeight: (item: T) => number,
  initialHeights?: readonly number[],
  gap = 14,
): { columns: T[][]; heights: number[] } {
  const count = Math.max(1, Math.floor(columnCount));
  const columns: T[][] = Array.from({ length: count }, () => []);
  const heights = Array.from({ length: count }, (_, i) => initialHeights?.[i] ?? 0);
  for (const item of items) {
    const col = pickShortestColumn(heights);
    columns[col].push(item);
    const h = Math.max(1, measureHeight(item));
    heights[col] += (heights[col] > 0 ? gap : 0) + h;
  }
  return { columns, heights };
}
