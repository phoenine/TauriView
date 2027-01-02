const CAPTION_KEY = "tauriview.listen.showCaption";

const PLAY_SVG = '<svg viewBox="0 0 24 24"><path d="m8.5 5.5 10.5 6.5-10.5 6.5z"/></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zm6.5 0H17v14h-3.5z"/></svg>';

export interface PlayerChromeCallbacks {
  onPlayToggle(): void;
  onLocate(): void;
  onOpenSettings(): void;
  systemButton?: HTMLButtonElement;
  onUseSystem?(): void;
  onRetry?(): void;
  onClose(): void;
  onExpand(): void;
}

export interface PlayerChromeState {
  playing: boolean;
  preparing?: boolean;
  active: boolean;
  engineLabel?: string;
  pillLabel: string;
  playAriaLabel: string;
  bannerText?: string;
  showUseSystem?: boolean;
  showRetry?: boolean;
  canLocate?: boolean;
  playDisabled?: boolean;
}

export interface PlayerChromeHandle {
  sync(state: PlayerChromeState): void;
  syncRange(): void;
  minimize(): void;
  expand(): void;
  hideAll(): void;
  closeMenus(): void;
}

export function clampPlayerPosition(
  left: number,
  top: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 12,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewportWidth - width - margin);
  const maxTop = Math.max(margin, viewportHeight - height - margin);
  return {
    left: Math.round(Math.max(margin, Math.min(left, maxLeft))),
    top: Math.round(Math.max(margin, Math.min(top, maxTop))),
  };
}

export function computeRangePercent(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(((value - min) / (max - min)) * 1000) / 10));
}

function readCaptionPref(): boolean {
  try {
    return localStorage.getItem(CAPTION_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCaptionPref(show: boolean): void {
  try {
    localStorage.setItem(CAPTION_KEY, show ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function initListeningPlayerChrome(callbacks: PlayerChromeCallbacks): PlayerChromeHandle {
  const player = document.getElementById("listenPlayer") as HTMLElement | null;
  const pill = document.getElementById("listenPill") as HTMLElement | null;
  const grab = document.getElementById("listenGrab");
  const dragHead = document.getElementById("listenDragHead");
  const dot = document.getElementById("listenDot");
  const pillDot = document.getElementById("listenPillDot");
  const liveDot = document.getElementById("listenLiveDot");
  const engineTag = document.getElementById("listenEngineTag");
  const banner = document.getElementById("listenBanner");
  const bannerText = document.getElementById("listenBannerText");
  const openSettingsBtn = document.getElementById("listenOpenSettings");
  const useSystemBtn = callbacks.systemButton;
  const retryBtn = document.getElementById("listenRetry");
  const quote = document.getElementById("listenQuote");
  const slider = document.getElementById("listenSeek") as HTMLInputElement | null;
  const speedSelect = document.getElementById("listenSpeed") as HTMLSelectElement | null;
  const speedBtn = document.getElementById("listenSpeedBtn") as HTMLButtonElement | null;
  const speedMenu = document.getElementById("listenSpeedMenu");
  const menu = document.getElementById("listenMenu");
  const moreBtn = document.getElementById("listenMore");
  const locateBtn = document.getElementById("listenLocate") as HTMLButtonElement | null;
  const captionToggle = document.getElementById("listenCaptionToggle");
  const captionCheck = document.getElementById("listenCaptionCheck");
  const pillLabel = document.getElementById("listenPillLabel");
  const pillPlay = document.getElementById("listenPillPlay") as HTMLButtonElement | null;
  const pillExpand = document.getElementById("listenPillExpand");
  const pillClose = document.getElementById("listenPillClose");

  let showCaption = readCaptionPref();
  let lastHasBanner = false;

  const syncCaptionDom = () => {
    if (captionToggle) captionToggle.setAttribute("aria-checked", String(showCaption));
    if (captionCheck) captionCheck.textContent = showCaption ? "✓" : "";
    if (quote) {
      const hasText = Boolean(quote.textContent && quote.textContent.trim().length > 0);
      quote.hidden = lastHasBanner || !showCaption || !hasText;
    }
  };

  const syncSpeed = () => {
    if (!speedSelect || !speedBtn) return;
    const val = speedSelect.value || "1";
    const selectedOpt = Array.from(speedSelect.options).find((o) => o.value === val);
    speedBtn.textContent = selectedOpt?.textContent || `${val}×`;
    if (speedMenu) {
      for (const item of Array.from(speedMenu.querySelectorAll<HTMLButtonElement>("button[data-speed]"))) {
        const active = item.dataset.speed === val;
        item.classList.toggle("on", active);
        const tick = item.querySelector(".speed-tick");
        if (tick) tick.textContent = active ? "✓" : "";
      }
    }
  };

  const syncRange = () => {
    if (!slider) return;
    const pct = computeRangePercent(Number(slider.value), Number(slider.min || 0), Number(slider.max || 0));
    slider.style.setProperty("--pct", `${pct}%`);
  };

  const closeMenus = () => {
    if (menu) menu.hidden = true;
    if (speedMenu) speedMenu.hidden = true;
    moreBtn?.setAttribute("aria-expanded", "false");
    speedBtn?.setAttribute("aria-expanded", "false");
  };

  // Both menus normally open upward. Flip at the top edge after a drag or resize.
  const fitMenus = () => {
    for (const popover of [menu, speedMenu]) {
      if (!popover || popover.hidden) continue;
      popover.classList.remove("open-below");
      if (popover.getBoundingClientRect().top < 8) popover.classList.add("open-below");
    }
  };
  moreBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!menu) return;
    const open = menu.hidden;
    closeMenus();
    menu.hidden = !open;
    moreBtn.setAttribute("aria-expanded", String(open));
    fitMenus();
  });

  // Keep the drag handle below the window controls, even when the caption
  // or a service error changes the player's height after positioning.
  const positionPlayer = (left: number, top: number) => {
    if (!player) return;
    const bar = document.getElementById("readerBar");
    const inset = Math.max(0, bar?.getBoundingClientRect().bottom ?? 0);
    const pos = clampPlayerPosition(left, top - inset, player.offsetWidth, player.offsetHeight,
      window.innerWidth, window.innerHeight - inset);
    player.style.left = pos.left + "px";
    player.style.top = (pos.top + inset) + "px";
    player.style.right = "auto";
    player.style.bottom = "auto";
  };
  const fitPlayer = () => {
    if (!player || player.hidden) return;
    if (player.style.left) positionPlayer(player.offsetLeft, player.offsetTop);
    fitMenus();
  };
  if (player) new ResizeObserver(fitPlayer).observe(player);
  window.addEventListener("resize", fitPlayer);

  let dragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  const startDrag = (e: PointerEvent) => {
    if (!player || e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest("button, input, select")) return;
    const rect = player.getBoundingClientRect();
    closeMenus();
    dragging = true;
    dragOffsetX = e.clientX - rect.left;
    dragOffsetY = e.clientY - rect.top;
    player.classList.add("is-dragging");
    (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId);
  };
  const onDrag = (e: PointerEvent) => {
    if (!dragging || !player) return;
    positionPlayer(e.clientX - dragOffsetX, e.clientY - dragOffsetY);
  };
  const endDrag = () => {
    if (!dragging || !player) return;
    dragging = false;
    player.classList.remove("is-dragging");
  };

  for (const handle of [grab, dragHead]) {
    handle?.addEventListener("pointerdown", startDrag);
    handle?.addEventListener("pointermove", onDrag);
    handle?.addEventListener("pointerup", endDrag);
    handle?.addEventListener("pointercancel", endDrag);
    handle?.addEventListener("lostpointercapture", endDrag);
  }

  // Speed pill menu
  speedBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!speedMenu) return;
    const open = speedMenu.hidden;
    if (menu) menu.hidden = true;
    moreBtn?.setAttribute("aria-expanded", "false");
    speedMenu.hidden = !open;
    speedBtn.setAttribute("aria-expanded", String(open));
    fitMenus();
  });

  speedMenu?.addEventListener("click", (e) => {
    e.stopPropagation();
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-speed]");
    if (!btn || !speedSelect) return;
    const next = btn.dataset.speed;
    if (next && speedSelect.value !== next) {
      speedSelect.value = next;
      speedSelect.dispatchEvent(new Event("change"));
    }
    syncSpeed();
    closeMenus();
  });

  speedSelect?.addEventListener("change", syncSpeed);
  slider?.addEventListener("input", syncRange);

  captionToggle?.addEventListener("click", (e) => {
    e.stopPropagation();
    showCaption = !showCaption;
    writeCaptionPref(showCaption);
    syncCaptionDom();
    closeMenus();
  });

  locateBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    callbacks.onLocate();
  });

  openSettingsBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeMenus();
    callbacks.onOpenSettings();
  });

  useSystemBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeMenus();
    callbacks.onUseSystem?.();
  });

  retryBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeMenus();
    callbacks.onRetry?.();
  });

  pillPlay?.addEventListener("click", (e) => {
    e.stopPropagation();
    callbacks.onPlayToggle();
  });

  pillExpand?.addEventListener("click", (e) => {
    e.stopPropagation();
    callbacks.onExpand();
  });

  pillClose?.addEventListener("click", (e) => {
    e.stopPropagation();
    callbacks.onClose();
  });

  document.addEventListener("mousedown", (e) => {
    const t = e.target as Node | null;
    if (!t) return;
    if (speedMenu && !speedMenu.hidden && !speedMenu.contains(t) && !(t instanceof Element && t.closest("#listenSpeedBtn"))) {
      speedMenu.hidden = true;
      speedBtn?.setAttribute("aria-expanded", "false");
    }
    if (menu && !menu.hidden && !menu.contains(t) && !(t instanceof Element && t.closest("#listenMore"))) {
      menu.hidden = true;
      moreBtn?.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if ((speedMenu && !speedMenu.hidden) || (menu && !menu.hidden)) {
      e.preventDefault();
      e.stopPropagation();
      closeMenus();
    }
  }, true);

  syncSpeed();
  syncRange();
  syncCaptionDom();

  return {
    sync(state) {
      const hasBanner = Boolean(state.bannerText && state.bannerText.trim().length > 0);
      lastHasBanner = hasBanner;
      if (banner) banner.hidden = !hasBanner;
      if (bannerText) bannerText.textContent = state.bannerText ?? "";
      if (useSystemBtn) useSystemBtn.hidden = !state.showUseSystem;
      if (retryBtn) retryBtn.hidden = !state.showRetry;

      if (engineTag) {
        engineTag.textContent = state.engineLabel ?? "";
        engineTag.hidden = !state.engineLabel;
      }

      const playingNow = state.playing || Boolean(state.preparing);
      for (const el of [dot, pillDot]) {
        if (!el) continue;
        el.classList.toggle("is-playing", playingNow && !hasBanner);
        el.classList.toggle("is-warn", hasBanner);
      }

      if (liveDot) {
        liveDot.hidden = !state.active && !hasBanner;
        liveDot.classList.toggle("is-warn", hasBanner);
      }

      if (pillLabel) pillLabel.textContent = state.pillLabel;
      if (pillPlay) {
        pillPlay.innerHTML = playingNow ? PAUSE_SVG : PLAY_SVG;
        pillPlay.setAttribute("aria-label", state.playAriaLabel);
        pillPlay.title = state.playAriaLabel;
        pillPlay.disabled = Boolean(state.playDisabled);
      }

      if (locateBtn) locateBtn.disabled = state.canLocate === false;
      const playBtn = document.getElementById("listenPlay") as HTMLButtonElement | null;
      if (playBtn) {
        playBtn.disabled = Boolean(state.playDisabled);
        playBtn.classList.toggle("is-preparing", Boolean(state.preparing));
      }

      syncCaptionDom();
      syncSpeed();
      syncRange();
    },
    syncRange,
    minimize() {
      closeMenus();
      if (player) player.hidden = true;
      if (pill) pill.hidden = false;
    },
    expand() {
      closeMenus();
      if (pill) pill.hidden = true;
      if (player) player.hidden = false;
      fitPlayer();
    },
    hideAll() {
      closeMenus();
      if (player) player.hidden = true;
      if (pill) pill.hidden = true;
      if (liveDot) liveDot.hidden = true;
    },
    closeMenus,
  };
}
