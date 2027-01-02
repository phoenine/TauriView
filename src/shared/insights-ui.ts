import { listBooks, progressAt } from "./storage";
import {
  dayKey,
  loadSeconds,
  maxStreakRange,
  maxWeekStreakRange,
  streakDays,
  streakWeeks,
} from "./stats";
import { openLibMenu } from "./lib-menu";
import { setWindowTitle } from "./window-chrome";

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

const insightView = $<HTMLElement>("#insightView");
const inSummary = $<HTMLElement>("#inSummary");
const inStreaks = $<HTMLElement>("#inStreaks");
const inRecords = $<HTMLElement>("#inRecords");
const inChart = $<HTMLElement>("#inChart");
const inYearBtn = $<HTMLButtonElement>("#inYearBtn");
const inYearLabel = $<HTMLElement>("#inYearLabel");
const inScopeBtn = $<HTMLButtonElement>("#inScopeBtn");
const inScopeLabel = $<HTMLElement>("#inScopeLabel");
const inMetricBtn = $<HTMLButtonElement>("#inMetricBtn");
const inMetricLabel = $<HTMLElement>("#inMetricLabel");

type InsightMetric = "days" | "books" | "hours";

const METRIC_LABEL: Record<InsightMetric, string> = {
  days: "阅读天数",
  books: "已读书籍",
  hours: "阅读时长（小时）",
};

let insightYear = new Date().getFullYear();
/** null = 整年，1-12 = 只看某个月 */
let insightMonth: number | null = null;
let insightMetric: InsightMetric = "days";
let wired = false;

function monthLabel(m: number | null): string {
  return m === null ? "全部" : `${m}月`;
}

/** 有阅读活动的日期：时长账本 ≥60 秒，或该书有进度时间（兼容升级前的记录） */
function activityDays(): Set<string> {
  const days = new Set<string>();
  for (const [k, v] of Object.entries(loadSeconds())) if (v >= 60) days.add(k);
  for (const b of listBooks()) {
    const at = progressAt(b.id);
    if (at) days.add(dayKey(new Date(at)));
  }
  return days;
}

/** 日期键是否落在当前「年 + 可选月份」范围内 */
function inPeriod(key: string): boolean {
  if (!key.startsWith(String(insightYear))) return false;
  if (insightMonth === null) return true;
  return key.slice(5, 7) === String(insightMonth).padStart(2, "0");
}

/** 中国大陆习惯：2026年10月24日 */
function fmtDay(key: string): string {
  const [y, m, d] = key.split("-");
  return `${y}年${Number(m)}月${Number(d)}日`;
}

/** 连胜区间：同一天只写一次；同年时后半段省略年份 */
function fmtRange(start?: string, end?: string): string {
  if (!start || !end) return "还没有记录";
  if (start === end) return fmtDay(start);
  const [sy] = start.split("-");
  const [ey, em] = end.split("-");
  if (sy === ey) {
    const [, , d] = end.split("-");
    return `${fmtDay(start)} - ${Number(em)}月${Number(d)}日`;
  }
  return `${fmtDay(start)} - ${fmtDay(end)}`;
}

function card(label: string, value: string, foot = ""): HTMLElement {
  const el = document.createElement("div");
  el.className = "in-card";
  const l = document.createElement("div");
  l.className = "in-card-label";
  l.textContent = label;
  const v = document.createElement("div");
  v.className = "in-card-value";
  v.textContent = value;
  el.append(l, v);
  if (foot) {
    const f = document.createElement("div");
    f.className = "in-card-foot";
    f.textContent = foot;
    el.appendChild(f);
  }
  return el;
}

function renderInsightChart(days: Set<string>): void {
  const log = loadSeconds();
  const books = listBooks();
  const months = Array.from({ length: 12 }, (_, i) => `${insightYear}-${String(i + 1).padStart(2, "0")}`);
  const booksInMonth = (m: string): number =>
    books.filter((b) => {
      const at = progressAt(b.id);
      return at > 0 && dayKey(new Date(at)).startsWith(m);
    }).length;
  const secondsInMonth = (m: string): number => {
    let sec = 0;
    for (const [k, v] of Object.entries(log)) if (k.startsWith(m)) sec += v;
    return sec;
  };

  const values = months.map((m) => {
    switch (insightMetric) {
      case "days":
        return [...days].filter((d) => d.startsWith(m)).length;
      case "books":
        return booksInMonth(m);
      case "hours":
        return secondsInMonth(m) / 3600;
    }
  });

  const decimals = insightMetric === "hours";
  const fmt = (v: number): string => (decimals ? v.toFixed(1) : String(Math.round(v)));
  const max = Math.max(decimals ? 0.1 : 1, ...values);
  const rawStep = max / 5;
  const step = decimals ? Math.max(0.1, Math.round(rawStep * 10) / 10) : Math.max(1, Math.round(rawStep));
  const top = Math.ceil(max / step) * step;

  inChart.replaceChildren();

  const plot = document.createElement("div");
  plot.className = "in-plot";

  const yAxis = document.createElement("div");
  yAxis.className = "in-plot-y";
  const grid = document.createElement("div");
  grid.className = "in-grid";
  for (let t = top; t >= -0.0001; t -= step) {
    const y = document.createElement("span");
    y.textContent = fmt(t);
    yAxis.appendChild(y);
    const line = document.createElement("i");
    line.style.bottom = `${(t / top) * 100}%`;
    grid.appendChild(line);
  }

  const cols = document.createElement("div");
  cols.className = "in-cols";
  values.forEach((v, i) => {
    const col = document.createElement("div");
    col.className = "in-bar-col";
    const val = document.createElement("div");
    val.className = "in-bar-val";
    val.textContent = v ? fmt(v) : "";
    const bar = document.createElement("div");
    bar.className = `in-bar${insightMonth === i + 1 ? " on" : ""}`;
    bar.style.height = `${Math.round((v / top) * 100)}%`;
    bar.title = `${i + 1}月 · ${METRIC_LABEL[insightMetric]} ${fmt(v)}`;
    col.append(val, bar);
    cols.appendChild(col);
  });

  plot.append(grid, yAxis, cols);
  inChart.appendChild(plot);

  const axis = document.createElement("div");
  axis.className = "in-xaxis";
  for (let m = 1; m <= 12; m++) {
    const sp = document.createElement("span");
    sp.textContent = `${m}月`;
    axis.appendChild(sp);
  }
  inChart.appendChild(axis);
}

function renderInsight(): void {
  const all = activityDays();
  const days = new Set([...all].filter(inPeriod));
  const log = loadSeconds();
  let seconds = 0;
  for (const [k, v] of Object.entries(log)) if (inPeriod(k)) seconds += v;

  // 读书 = 这一期里有阅读记录的书（按进度时间落在范围内判断）
  const active = listBooks().filter((b) => {
    const at = progressAt(b.id);
    return at > 0 && inPeriod(dayKey(new Date(at)));
  });

  const hours = (seconds / 3600).toFixed(1);
  const perDay = days.size ? (seconds / 60 / days.size).toFixed(1) : "0";

  inSummary.replaceChildren(
    card("已读书籍", String(active.length)),
    card("阅读天数", String(days.size)),
    card("阅读时长（小时）", hours),
    card("日均阅读（分钟）", perDay),
  );

  inStreaks.replaceChildren(card("连续天数", String(streakDays(all))), card("连续周数", String(streakWeeks(all))));

  const dayBest = maxStreakRange(all);
  const weekBest = maxWeekStreakRange(all);
  inRecords.replaceChildren(
    card("最长连续天数", String(dayBest.length), fmtRange(dayBest.start, dayBest.end)),
    card("最长连续周数", String(weekBest.length), fmtRange(weekBest.start, weekBest.end)),
  );

  renderInsightChart(days);
}

/** 年份下拉：数据里出现过的年份 + 今年，倒序 */
function insightYears(): number[] {
  const years = new Set<number>([new Date().getFullYear()]);
  for (const k of activityDays()) years.add(Number(k.slice(0, 4)));
  return [...years].filter((y) => Number.isFinite(y)).sort((a, b) => b - a);
}

export function initInsightsUI(): void {
  if (wired) return;
  wired = true;

  inYearBtn.addEventListener("click", () => {
    const years = insightYears();
    openLibMenu(
      inYearBtn,
      years.map((y) => ({
        label: String(y),
        on: insightYear === y,
        run: () => {
          insightYear = y;
          inYearLabel.textContent = String(y);
          renderInsight();
        },
      })),
    );
  });

  inScopeBtn.addEventListener("click", () => {
    const months: Array<number | null> = [null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    openLibMenu(
      inScopeBtn,
      months.map((m) => ({
        label: monthLabel(m),
        on: insightMonth === m,
        run: () => {
          insightMonth = m;
          inScopeLabel.textContent = monthLabel(m);
          renderInsight();
        },
      })),
    );
  });

  inMetricBtn.addEventListener("click", () => {
    openLibMenu(
      inMetricBtn,
      (Object.keys(METRIC_LABEL) as InsightMetric[]).map((k) => ({
        label: METRIC_LABEL[k],
        on: insightMetric === k,
        run: () => {
          insightMetric = k;
          inMetricLabel.textContent = METRIC_LABEL[k];
          renderInsight();
        },
      })),
      { wide: true },
    );
  });
}

export function refreshInsightIfVisible(): void {
  if (!insightView.hidden) renderInsight();
}

export function showInsightView(): void {
  initInsightsUI();
  $<HTMLElement>("#libraryView").hidden = true;
  $<HTMLElement>("#annView").hidden = true;
  $<HTMLElement>("#settingsView").hidden = true;
  $<HTMLElement>("#readerView").hidden = true;
  insightView.hidden = false;
  $<HTMLElement>("#topbar").hidden = false;
  $<HTMLElement>("#libActions").hidden = true;
  $<HTMLElement>("#homeActions").hidden = true;
  $<HTMLElement>("#libFilterBar").hidden = true;
  const seg = document.getElementById("libFilterSeg");
  if (seg) seg.hidden = true;
  const annTop = document.getElementById("annTopFilters");
  if (annTop) annTop.hidden = true;
  const insightTop = document.getElementById("insightTopFilters");
  if (insightTop) insightTop.hidden = false;
  const quick = document.getElementById("libQuickCleanBtn");
  if (quick) quick.hidden = true;
  void setWindowTitle("TauriView");
  for (const b of Array.from(document.querySelectorAll<HTMLElement>("#rail .rail-btn"))) b.classList.remove("active");
  $<HTMLElement>("#railStats").classList.add("active");
  inYearLabel.textContent = String(insightYear);
  inScopeLabel.textContent = monthLabel(insightMonth);
  inMetricLabel.textContent = METRIC_LABEL[insightMetric];
  renderInsight();
}
