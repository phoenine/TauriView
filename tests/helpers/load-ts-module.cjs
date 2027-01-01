/**
 * Minimal TypeScript CommonJS loader for node:test files.
 * Resolves relative .ts imports recursively without adding runtime dependencies.
 */
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..", "..");
const compilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  esModuleInterop: true,
};

function resolveTs(fromFile, request) {
  const base = path.resolve(path.dirname(fromFile), request);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    path.join(base, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`Cannot resolve ${request} from ${fromFile}`);
}

function createLoader(options = {}) {
  const cache = options.cache ?? new Map();
  const mocks = options.mocks ?? {};
  const globals = options.globals ?? null;
  const replacements = options.replacements ?? [];

  function loadFile(absFile) {
    if (mocks[absFile]) return mocks[absFile];
    if (cache.has(absFile)) return cache.get(absFile).exports;
    const source = fs.readFileSync(absFile, "utf8");
    const transpiled = ts.transpileModule(source, { compilerOptions }).outputText;
    const module = { exports: {} };
    cache.set(absFile, module);
    const localRequire = (request) => {
      if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
      if (request.startsWith(".")) return loadFile(resolveTs(absFile, request));
      return require(request);
    };
    const fn = new Function(
      "exports", "require", "module", "__filename", "__dirname", transpiled,
    );
    fn(module.exports, localRequire, module, absFile, path.dirname(absFile));
    return module.exports;
  }

  function load(request) {
    const abs = path.isAbsolute(request) ? request : path.resolve(ROOT, request);
    return loadFile(abs);
  }

  return { load, cache };
}

function loadTsModule(request, options = {}) {
  const loader = createLoader(options);
  for (const { file, replace } of options.replacements ?? []) {
    // Replacements are applied for filesystem loads by path.
    const abs = path.isAbsolute(file) ? file : path.resolve(ROOT, file);
    const originalLoad = loader.load;
    void originalLoad;
    const source = fs.readFileSync(abs, "utf8");
    const patched = replace(source);
    const transpiled = ts.transpileModule(patched, { compilerOptions }).outputText;
    const module = { exports: {} };
    loader.cache.set(abs, module);
    const prevLoad = loader.load;
    loader.load = (req) => {
      const target = path.isAbsolute(req) ? req : path.resolve(ROOT, req);
      if (target === abs) return module.exports;
      return prevLoad(req);
    };
    // We need internal relative requires to use the same module map; recreate require here.
    const localRequire = (req) => {
      if (Object.prototype.hasOwnProperty.call(options.mocks ?? {}, req)) return options.mocks[req];
      if (req.startsWith(".")) {
        const child = resolveTs(abs, req);
        return loader.load(child);
      }
      return require(req);
    };
    const fn = new Function("exports", "require", "module", "__filename", "__dirname", transpiled);
    fn(module.exports, localRequire, module, abs, path.dirname(abs));
    return module.exports;
  }
  return loader.load(request);
}

module.exports = { createLoader, loadTsModule, ROOT, compilerOptions };
