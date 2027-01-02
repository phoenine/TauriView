import type { Window as NativeWindow } from "@tauri-apps/api/window";
import type { Contents } from "epubjs";
import type { EpubHandle } from "./shared/reader/theme";
import type { BookMeta } from "./shared/storage";

export type AppearanceMode = "system" | "light" | "dark";

export interface AppearanceController {
  get(): AppearanceMode;
  set(mode: AppearanceMode): void;
  toggle(): AppearanceMode;
}

export interface ListeningContext {
  current(): { book: BookMeta; reader: EpubHandle } | null;
  getBytes(book: BookMeta): Promise<ArrayBuffer | undefined>;
  settings(): void;
}

export interface ListeningController {
  start(cfi?: string): Promise<void>;
  active(): boolean;
  stop(): void | Promise<void>;
  refreshSettings?(): Promise<void>;
}

export interface ReaderHooks {
  waitForLayout?(contents: Contents[]): Promise<void>;
  observeSelection?(
    contents: () => Contents[],
    selected: (content: Contents) => void,
    cleared: () => void,
  ): () => void;
}

export interface WindowBindings {
  getWindow(): Promise<NativeWindow | null>;
  beforeClose?(): void | Promise<void>;
  fullscreenChanged(active: boolean): void;
}

export interface MenuActions {
  open(): Promise<void>;
  settings(): void;
  about?(): void;
  checkUpdate?(): void;
  find(): void;
  exportObsidian?(): void;
  toggleSidebar?(): void;
  toggleAppearance?(): void;
  backToShelf?(): void;
  toggleToc?(): void;
  toggleAnnotations?(): void;
  toggleTypography?(): void;
  adjustFontSize?(delta: number): void;
  toggleListening?(): void;
  toggleBookmark?(): void;
}

export interface DesktopPlatform {
  fallbackFonts: string[];
  sourceKey(path: string): string;
  fullscreenShortcut: string;
  saveNoteShortcut: string;
  appearance?: AppearanceController;
  toggleSidebar?(): boolean;
  updateTitle?(text: string): void;
  bindWindow(bindings: WindowBindings): void;
  bindMenu?(actions: MenuActions): Promise<void>;
  createListening(context: ListeningContext): ListeningController;
}
