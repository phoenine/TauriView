#!/usr/bin/env node
/**
 * Build a unified Tauri 2 updater `latest.json` from macOS & Windows release artifacts.
 * Usage:
 *   node scripts/build-latest-json.mjs --version 0.2.0 --tag v0.2.0 --repo phoenine/TauriView --dir release-assets --out release-assets/latest.json
 */
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && i + 1 < argv.length) {
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const version = (args.version || "").trim().replace(/^v/i, "");
const tag = (args.tag || (version ? `v${version}` : "")).trim();
const repo = (args.repo || "phoenine/TauriView").trim();
const dir = path.resolve(args.dir || "release-assets");
const outPath = path.resolve(args.out || path.join(dir, "latest.json"));
const notes = (args.notes || `TauriView ${tag}`).trim();

if (!version || !tag) {
  console.error("Missing --version / --tag");
  process.exit(1);
}

const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const platforms = {};

function findSigPair(predicate) {
  const asset = files.find((f) => !f.endsWith(".sig") && predicate(f.toLowerCase()));
  if (!asset) return null;
  const sig = `${asset}.sig`;
  if (!files.includes(sig)) return null;
  const signature = fs.readFileSync(path.join(dir, sig), "utf8").trim();
  if (!signature) return null;
  return {
    signature,
    url: `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(asset)}`,
  };
}

const macArm = findSigPair((n) => n.endsWith(".app.tar.gz") && (n.includes("aarch64") || n.includes("arm64") || !n.includes("x64")));
if (macArm) platforms["darwin-aarch64"] = macArm;

const macX64 = findSigPair((n) => n.endsWith(".app.tar.gz") && (n.includes("x64") || n.includes("x86_64")));
if (macX64) platforms["darwin-x86_64"] = macX64;

const winX64 = findSigPair((n) => n.endsWith("-setup.exe") || (n.endsWith(".exe") && !n.includes("arm64")));
if (winX64) platforms["windows-x86_64"] = winX64;

if (Object.keys(platforms).length === 0) {
  console.log("No signed updater artifacts (*.sig) found; skipping latest.json generation.");
  process.exit(0);
}

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
};

fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Generated ${outPath} for platforms: ${Object.keys(platforms).join(", ")}`);
