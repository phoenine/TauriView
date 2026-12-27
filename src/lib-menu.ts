const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

export interface LibMenuEntry {
  label: string;
  on: boolean;
  run: () => void;
}

const libMenu = $<HTMLElement>("#libMenu");
let menuAnchor: HTMLElement | null = null;
let wired = false;

export function closeLibMenu(): void {
  menuAnchor?.setAttribute("aria-expanded", "false");
  menuAnchor = null;
  libMenu.hidden = true;
}

export function isLibMenuOpen(): boolean {
  return !libMenu.hidden;
}

function wireOnce(): void {
  if (wired) return;
  wired = true;
  document.addEventListener("mousedown", (e) => {
    const t = e.target as Node | null;
    if (!libMenu.hidden) {
      const inside = (t instanceof Element && !!t.closest("#libMenu")) || (!!menuAnchor && !!t && menuAnchor.contains(t));
      if (!inside) closeLibMenu();
    }
  });
}

export function openLibMenu(
  anchor: HTMLElement,
  entries: LibMenuEntry[],
  opts: { wide?: boolean } = {},
): void {
  wireOnce();
  // 再点同一个按钮就收起
  if (menuAnchor === anchor && !libMenu.hidden) {
    closeLibMenu();
    return;
  }
  closeLibMenu();
  libMenu.innerHTML = "";
  for (const entry of entries) {
    const item = document.createElement("button");
    item.className = `lib-menu-item${entry.on ? " on" : ""}`;
    item.type = "button";
    const label = document.createElement("span");
    label.textContent = entry.label;
    item.appendChild(label);
    if (entry.on) {
      const tick = document.createElement("span");
      tick.className = "tick";
      tick.textContent = "✓";
      item.appendChild(tick);
    }
    item.addEventListener("click", () => {
      closeLibMenu();
      entry.run();
    });
    libMenu.appendChild(item);
  }
  const r = anchor.getBoundingClientRect();
  libMenu.classList.toggle("wide", !!opts.wide);
  libMenu.style.minWidth = opts.wide ? "300px" : `${Math.max(172, Math.round(r.width))}px`;
  libMenu.hidden = false;
  menuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  const w = libMenu.offsetWidth;
  libMenu.style.top = `${Math.round(r.bottom + 6)}px`;
  libMenu.style.left = `${Math.round(Math.min(r.left, window.innerWidth - w - 10))}px`;
}
