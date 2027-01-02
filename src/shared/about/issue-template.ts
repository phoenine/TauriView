export const GITHUB_REPO_URL = "https://github.com/phoenine/TauriView";
export const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;

export interface IssueEnvInfo {
  version: string;
  osLabel: string;
  engine: string;
  updaterMode: "auto" | "manual";
}

/**
 * 构建脱敏的 GitHub Issue 正文模板。
 * 隐私红线：只包含版本号、系统/架构、渲染引擎与更新通道，绝不含书名、路径或个人数据。
 */
export function buildIssueBody(env: IssueEnvInfo): string {
  const cleanVer = env.version.trim().replace(/^v/i, "") || "0.1.0";
  const channel =
    env.updaterMode === "auto"
      ? "自动更新（minisign 签名校验）"
      : "手动下载（GitHub Releases）";
  return [
    "### 问题描述",
    "<!-- 请简述你遇到的问题或功能建议 -->",
    "",
    "### 复现步骤（如适用）",
    "1. ",
    "2. ",
    "",
    "### 运行环境（由 TauriView 自动填写）",
    `- TauriView 版本：v${cleanVer}`,
    `- 操作系统：${env.osLabel || "未知"}`,
    `- 渲染引擎：${env.engine || "未知"}`,
    `- 更新通道：${channel}`,
  ].join("\n");
}

export function buildIssueUrl(env: IssueEnvInfo): string {
  const params = new URLSearchParams({
    labels: "feedback",
    body: buildIssueBody(env),
  });
  const url = `${GITHUB_REPO_URL}/issues/new?${params.toString()}`;
  return url.length <= 2000 ? url : `${GITHUB_REPO_URL}/issues/new?labels=feedback`;
}

export function isAllowedAboutUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:") return false;
    if (u.hostname !== "github.com") return false;
    if (u.port !== "" || u.username !== "" || u.password !== "") return false;
    const lowerPath = u.pathname.toLowerCase();
    if (
      u.pathname.split("/").includes("..") ||
      u.pathname.includes("\\") ||
      lowerPath.includes("%2e") ||
      lowerPath.includes("%2f") ||
      lowerPath.includes("%5c")
    ) {
      return false;
    }
    return (
      u.pathname === "/phoenine/TauriView" ||
      u.pathname.startsWith("/phoenine/TauriView/")
    );
  } catch {
    return false;
  }
}

/** 将远端 Release Notes 安全拆解为纯文本要点，避免任何 HTML 注入。 */
export function parseReleaseNotesLines(raw: string | null | undefined, maxLines = 12): string[] {
  if (!raw || !raw.trim()) return [];
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .trim();
    if (!cleaned || /^<!--.*-->$/.test(cleaned)) continue;
    if (/^full changelog:/i.test(cleaned)) continue;
    out.push(cleaned);
    if (out.length >= maxLines) break;
  }
  return out;
}

export function compareSemVer(a: string, b: string): number {
  const parse = (raw: string) => {
    const stripped = raw.trim().replace(/^v/i, "").split("+")[0];
    const [core, pre] = stripped.split("-", 2);
    const parts = core.split(".");
    if (parts.length === 0 || parts.length > 3 || parts.some((n) => !/^\d+$/.test(n))) {
      return null;
    }
    const nums = parts.map((n) => Number.parseInt(n, 10));
    return {
      major: nums[0] ?? 0,
      minor: nums[1] ?? 0,
      patch: nums[2] ?? 0,
      pre: pre?.trim() || null,
    };
  };
  const va = parse(a);
  const vb = parse(b);
  if (!va || !vb) return 0;
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
  if (va.pre === vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  const pa = va.pre.split(".");
  const pb = vb.pre.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i];
    const sb = pb[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}
