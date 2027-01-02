const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

export interface LibMenuEntry {
  label: string;
  on: boolean;
  run: () => void;
  /** Optional trusted static inline SVG icon (14x14 outline). */
  icon?: string;
  disabled?: boolean;
  /** Secondary right-side hint, e.g. size or short status. */
  sub?: string;
  /** Optional full hover tooltip (e.g. detailed disabled reason). */
  tooltip?: string;
  danger?: boolean;
  separator?: boolean;
}

export interface LibMenuPoint {
  x: number;
  y: number;
}

export interface LibMenuOptions {
  wide?: boolean;
  point?: LibMenuPoint;
  /** Anchor below the trigger with the menu's right edge near the trigger's right edge (prototype ··· menu). */
  alignRight?: boolean;
}

export function computeMenuPosition(params: {
  anchorRect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  point?: LibMenuPoint;
  margin?: number;
}): { left: number; top: number } {
  const margin = params.margin ?? 10;
  const maxLeft = Math.max(margin, params.viewportWidth - params.menuWidth - margin);
  const maxTop = Math.max(margin, params.viewportHeight - params.menuHeight - margin);

  if (params.point) {
    const offset = 2;
    let left = params.point.x + offset;
    if (left + params.menuWidth > params.viewportWidth - margin) {
      left = params.point.x - params.menuWidth - offset;
    }
    let top = params.point.y + offset;
    if (top + params.menuHeight > params.viewportHeight - margin) {
      top = params.point.y - params.menuHeight - offset;
    }
    return {
      left: Math.round(Math.max(margin, Math.min(left, maxLeft))),
      top: Math.round(Math.max(margin, Math.min(top, maxTop))),
    };
  }

  const gap = 6;
  const left = Math.max(margin, Math.min(params.anchorRect.left, maxLeft));
  let top = params.anchorRect.bottom + gap;
  if (top + params.menuHeight > params.viewportHeight - margin) {
    const above = params.anchorRect.top - params.menuHeight - gap;
    if (above >= margin) top = above;
    else top = maxTop;
  }
  return {
    left: Math.round(left),
    top: Math.round(Math.max(margin, Math.min(top, maxTop))),
  };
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
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !libMenu.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeLibMenu();
    }
  }, true);
  window.addEventListener("resize", () => {
    if (!libMenu.hidden) closeLibMenu();
  });
  document.addEventListener("scroll", (e) => {
    if (libMenu.hidden) return;
    if (e.target instanceof Node && libMenu.contains(e.target)) return;
    closeLibMenu();
  }, true);
}

export function openLibMenu(
  anchor: HTMLElement,
  entries: LibMenuEntry[],
  opts: LibMenuOptions = {},
): void {
  wireOnce();
  // 按钮下拉再点同一个按钮收起；右键菜单按新鼠标位置重新弹出
  if (!opts.point && menuAnchor === anchor && !libMenu.hidden) {
    closeLibMenu();
    return;
  }
  closeLibMenu();
  libMenu.innerHTML = "";
  for (const entry of entries) {
    if (entry.separator) {
      const sep = document.createElement("div");
      sep.className = "lib-menu-sep";
      libMenu.appendChild(sep);
      continue;
    }
    const item = document.createElement("button");
    item.className = `lib-menu-item${entry.on ? " on" : ""}${entry.danger ? " danger" : ""}${entry.disabled ? " disabled" : ""}`;
    item.type = "button";
    if (entry.disabled) item.disabled = true;
    if (entry.tooltip) item.title = entry.tooltip;
    else if (entry.disabled && entry.sub) item.title = entry.sub;
    const main = document.createElement("span");
    main.className = "lib-menu-main";
    if (entry.icon) {
      const ico = document.createElement("span");
      ico.className = "lib-menu-ico";
      ico.setAttribute("aria-hidden", "true");
      ico.innerHTML = entry.icon;
      main.appendChild(ico);
    }
    const label = document.createElement("span");
    label.className = "lib-menu-label";
    label.textContent = entry.label;
    main.appendChild(label);
    item.appendChild(main);
    if (entry.sub) {
      const sub = document.createElement("span");
      sub.className = "lib-menu-sub";
      sub.textContent = entry.sub;
      item.appendChild(sub);
    }
    if (entry.on) {
      const tick = document.createElement("span");
      tick.className = "tick";
      tick.textContent = "✓";
      item.appendChild(tick);
    }
    if (!entry.disabled) {
      item.addEventListener("click", () => {
        closeLibMenu();
        entry.run();
      });
    }
    libMenu.appendChild(item);
  }
  const r = anchor.getBoundingClientRect();
  libMenu.classList.toggle("wide", !!opts.wide);
  libMenu.style.minWidth = opts.wide
    ? "300px"
    : opts.point || opts.alignRight
      ? "224px"
      : `${Math.max(172, Math.round(r.width))}px`;
  libMenu.hidden = false;
  menuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  let pos: { left: number; top: number };
  if (opts.alignRight && !opts.point) {
    const margin = 10;
    const menuWidth = libMenu.offsetWidth;
    const menuHeight = libMenu.offsetHeight;
    const maxLeft = Math.max(margin, window.innerWidth - menuWidth - margin);
    let left = r.right - menuWidth + 20;
    let top = r.bottom + 4;
    if (top + menuHeight > window.innerHeight - margin) {
      const above = r.top - menuHeight - 4;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - menuHeight - margin);
    }
    pos = {
      left: Math.round(Math.max(margin, Math.min(left, maxLeft))),
      top: Math.round(Math.max(margin, Math.min(top, Math.max(margin, window.innerHeight - menuHeight - margin)))),
    };
  } else {
    pos = computeMenuPosition({
      anchorRect: r,
      menuWidth: libMenu.offsetWidth,
      menuHeight: libMenu.offsetHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      point: opts.point,
    });
  }
  libMenu.style.left = `${pos.left}px`;
  libMenu.style.top = `${pos.top}px`;
}
