/** Node fs implementation of StoragePort for unit tests (injected via storage test hook). */
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const crypto = require("node:crypto");

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function createNodePort(root, extras = {}) {
  let counter = 0;
  const abs = (p) => (path.isAbsolute(p) ? p : path.join(root, p));
  const port = {
    root,
    async readText(p) {
      try { return await fsp.readFile(abs(p), "utf8"); } catch { return undefined; }
    },
    async writeTextAtomic(p, text) {
      const target = abs(p);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp.${process.pid}.${counter++}`;
      await fsp.writeFile(tmp, text, "utf8");
      await fsp.rename(tmp, target);
    },
    async readBytes(p) {
      try { return new Uint8Array(await fsp.readFile(abs(p))); } catch { return undefined; }
    },
    async writeBytesAtomic(p, bytes) {
      const target = abs(p);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp.${process.pid}.${counter++}`;
      await fsp.writeFile(tmp, bytes);
      await fsp.rename(tmp, target);
    },
    async exists(p) {
      try { await fsp.access(abs(p)); return true; } catch { return false; }
    },
    async stat(p) {
      try {
        const st = await fsp.lstat(abs(p));
        return { size: st.size, isFile: st.isFile(), isDir: st.isDirectory() };
      } catch { return undefined; }
    },
    async move(src, dest) {
      const s = abs(src), d = abs(dest);
      await fsp.mkdir(path.dirname(d), { recursive: true });
      await fsp.rename(s, d);
    },
    async copy(src, dest) {
      const s = abs(src), d = abs(dest);
      await fsp.mkdir(path.dirname(d), { recursive: true });
      await fsp.copyFile(s, d);
    },
    async remove(p) {
      await fsp.rm(abs(p), { recursive: true, force: true });
    },
    async list(dir) {
      try { return (await fsp.readdir(abs(dir))).sort(); } catch { return []; }
    },
    async mkdir(dir) {
      await fsp.mkdir(abs(dir), { recursive: true });
    },
    async hashFile(p) {
      const target = abs(p);
      const bytes = await fsp.readFile(target);
      return { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    },
    ...extras,
  };
  return port;
}

module.exports = { createNodePort, sha256File };
