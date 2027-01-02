import { platform } from "../../platform";
import type { ListeningContext, ListeningController } from "../../contracts";

let player: ListeningController | undefined;

export function initListeningUI(context: ListeningContext): void {
  player ??= platform.createListening(context);
}

export function listenFrom(cfi: string) {
  return player?.start(cfi);
}

export function isListeningActive(): boolean {
  return player?.active() ?? false;
}

export async function stopListening(): Promise<void> {
  await player?.stop();
}

export function refreshListeningSettings() {
  return player?.refreshSettings?.();
}

export function closeListeningMenu(): void {
  const menu = document.getElementById("listenMenu");
  if (menu) menu.hidden = true;
  const speedMenu = document.getElementById("listenSpeedMenu");
  if (speedMenu) speedMenu.hidden = true;
  document.getElementById("listenMore")?.setAttribute("aria-expanded", "false");
  document.getElementById("listenSpeedBtn")?.setAttribute("aria-expanded", "false");
}
