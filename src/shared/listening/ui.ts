import { platform } from "../../platform";
import type { ListeningContext, ListeningController } from "../../contracts";
import { bindEscapeDismiss, bindOutsideDismiss, closestTarget } from "../reader/overlay-dismiss";

let player: ListeningController | undefined;
let menuBound = false;

export function initListeningUI(context: ListeningContext): void {
  player ??= platform.createListening(context);
  if (!menuBound) {
    const menu = document.getElementById("listenMenu");
    if (menu) {
      menuBound = true;
      bindOutsideDismiss({
        isOpen: () => !menu.hidden,
        contains: (target) => menu.contains(target),
        ignore: (target) => Boolean(closestTarget(target, "#listenMore")),
        close: closeListeningMenu,
      });
      bindEscapeDismiss(() => !menu.hidden, closeListeningMenu);
    }
  }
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
}
