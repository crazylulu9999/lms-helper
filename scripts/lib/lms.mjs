// Shared helpers for the LM Studio model helper scripts.
//
// Zero-dependency: talks to the `lms` CLI (JSON output) plus the local filesystem.
// The safety model is ported from lmstudio-ai/lms PR #580 ("Add `lms remove`"):
//   - only ever touch models stored on THIS machine (deviceIdentifier === null)
//   - never delete anything outside the resolved models folder (path-containment check)
//   - refuse to delete a model that is currently loaded
// See: https://github.com/lmstudio-ai/lms/pull/580  (issue https://github.com/lmstudio-ai/lms/issues/579)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { emitKeypressEvents } from "node:readline";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

// --- tiny ANSI helpers (no dependency) ---
const useColor = process.stderr.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const c = {
  bold: paint(1),
  dim: paint(2),
  red: paint(91),
  green: paint(92),
  yellow: paint(93),
  cyan: paint(96),
};

// --- .env auto-loading (zero-dependency) ---
/** Absolute path to the project root (two levels up from scripts/lib). */
function projectRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** Keys that loadDotEnv() actually injected (i.e. weren't already set in the shell). */
const dotenvKeys = new Set();

/**
 * Load KEY=VALUE pairs from a .env file into process.env WITHOUT overriding variables
 * that are already set (real env always wins). Supports blank lines, `#` comments,
 * `export ` prefixes, and single/double-quoted values. Silently no-ops if absent.
 *
 * @param file Optional explicit path; defaults to $DOTENV_PATH or <projectRoot>/.env.
 */
export function loadDotEnv(file) {
  const envPath = file || process.env.DOTENV_PATH || path.join(projectRoot(), ".env");
  let content;
  try {
    content = fs.readFileSync(envPath, "utf8");
  } catch {
    return; // no .env — nothing to do
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trimStart() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!key) continue;
    let value = body.slice(eq + 1).trim();
    const q = value[0];
    if (value.length >= 2 && (q === '"' || q === "'") && value.at(-1) === q) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
      dotenvKeys.add(key);
    }
  }
}

// Auto-load .env on import so every helper script picks up local config (e.g. HF_TOKEN).
loadDotEnv();

// --- LM Studio paths ---
export function lmstudioHome() {
  return process.env.LMSTUDIO_HOME || path.join(os.homedir(), ".lmstudio");
}

/** Resolve the `lms` binary: $LMS_BIN → ~/.lmstudio/bin/lms → "lms" on PATH. */
export function lmsBin() {
  if (process.env.LMS_BIN) return process.env.LMS_BIN;
  const bundled = path.join(lmstudioHome(), "bin", "lms");
  return fs.existsSync(bundled) ? bundled : "lms";
}

/**
 * Resolve the models folder. Reads `downloadsFolder` from LM Studio's settings.json,
 * falling back to <home>/models — the same resolution as PR #580's resolveModelsFolderPath.
 */
export function modelsFolder() {
  const home = lmstudioHome();
  let folder = path.join(home, "models");
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8"));
    if (typeof settings.downloadsFolder === "string" && settings.downloadsFolder) {
      folder = settings.downloadsFolder;
    }
  } catch {
    // ignore — fall back to the default folder
  }
  return folder;
}

// --- lms CLI invocation ---
function run(args, opts = {}) {
  const r = spawnSync(lmsBin(), args, { encoding: "utf8", ...opts });
  if (r.error) {
    if (r.error.code === "ENOENT") {
      throw new Error("Could not find the 'lms' CLI. Set $LMS_BIN or install LM Studio.");
    }
    throw r.error;
  }
  return r;
}

/** Run an `lms ... --json` command and parse stdout. */
export function lmsJson(args) {
  const r = run(args);
  if (r.status !== 0) {
    throw new Error(`\`lms ${args.join(" ")}\` failed:\n${(r.stderr || r.stdout || "").trim()}`);
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`\`lms ${args.join(" ")}\` did not return valid JSON.`);
  }
}

/** Run an interactive `lms` command (inherits the terminal). Returns the exit code. */
export function lmsInteractive(args) {
  const r = run(args, { stdio: "inherit", encoding: undefined });
  return r.status ?? 1;
}

// --- model queries (local only) ---
/** Downloaded models stored on THIS machine (deviceIdentifier === null; remote LM Link peers excluded). */
export function listDownloadedLocal() {
  const all = lmsJson(["ls", "--json"]);
  return (Array.isArray(all) ? all : []).filter((m) => m.deviceIdentifier == null);
}

/** Loaded models on THIS machine. */
export function listLoadedLocal() {
  let all;
  try {
    all = lmsJson(["ps", "--json"]);
  } catch {
    all = [];
  }
  return (Array.isArray(all) ? all : []).filter((m) => m.deviceIdentifier == null);
}

// --- path safety (ported from PR #580) ---
/** True if childPath equals parentPath or is nested inside it (segment-aware, so ".../ab" ⊄ ".../a"). */
export function pathIsAtOrInside(parentPath, childPath) {
  if (parentPath === childPath) return true;
  const rel = path.relative(parentPath, childPath);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Every file name of a split GGUF (`name-00001-of-00003.gguf` → all three names), or just the
 * name itself when it isn't split. LM Studio lists a split model by its first shard only.
 */
export function shardNames(fileName) {
  const m = /^(.+-)\d{5}-of-(\d{5})(\.gguf)$/i.exec(fileName);
  if (!m) return [fileName];
  const total = Number.parseInt(m[2], 10);
  return Array.from({ length: total }, (_, i) => `${m[1]}${String(i + 1).padStart(5, "0")}-of-${m[2]}${m[3]}`);
}

/** Absolute paths of every shard belonging to the model file at `absPath`. */
export function shardPaths(absPath) {
  return shardNames(path.basename(absPath)).map((n) => path.join(path.dirname(absPath), n));
}

/**
 * Decide what `model:rm` should actually delete, and how much space that frees. For a flat
 * GGUF repo folder, a quant's own file has siblings (an mmproj projector, config.json) that
 * live NEXT TO it, not inside it — deleting just the quant orphans them, and a stale
 * orphaned mmproj can silently get re-paired with a future re-download of the same repo. So
 * the whole containing folder is swept instead of just the one file, but only when no OTHER
 * downloaded model still has a file in that same folder (a sibling quant needs it).
 *
 * `deletePaths` is the folder when sweeping, otherwise the model's own path — every shard of it
 * for a split GGUF.
 *
 * @returns { absPath, dir, deletePaths, sweepFolder, sharedBySibling, freedBytes }
 */
export async function planRemoval(target, models, folder) {
  const absPath = absPathOf(target, folder);
  let stat = null;
  try {
    stat = await fsp.stat(absPath);
  } catch {
    // leave null — treated like the folder-style case below (no sweep, plain delete).
  }
  const isFile = Boolean(stat?.isFile());
  const dir = path.dirname(absPath);
  const sharedBySibling =
    isFile && models.some((m) => m !== target && path.dirname(absPathOf(m, folder)) === dir);
  const sweepFolder = isFile && !sharedBySibling;
  const ownPaths = isFile ? shardPaths(absPath) : [absPath];
  let freedBytes = target.sizeBytes;
  if (sharedBySibling) {
    const sizes = await Promise.all(ownPaths.map((p) => fsp.stat(p).then((s) => s.size, () => 0)));
    freedBytes = sizes.reduce((a, b) => a + b, 0);
  }
  return {
    absPath,
    dir,
    deletePaths: sweepFolder ? [dir] : ownPaths,
    sweepFolder,
    sharedBySibling,
    freedBytes,
  };
}

/** Delete now-empty parent dirs up towards (but never including) the models folder. */
export async function pruneEmptyParents(absolutePath, folder) {
  let dir = path.dirname(absolutePath);
  while (pathIsAtOrInside(folder, dir) && dir !== folder) {
    let entries;
    try {
      entries = await fsp.readdir(dir);
    } catch {
      break;
    }
    if (entries.length > 0) break;
    try {
      await fsp.rmdir(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

/**
 * Remove any stale `downloading_<file>.part` / `<file>.part` next to a variant file.
 * Prevents the "ghost resume" failure reported in lms issue #579, where a leftover
 * partial makes `lms get` try to resume a download that no longer exists.
 */
export async function cleanPartials(absolutePath) {
  const dir = path.dirname(absolutePath);
  const base = path.basename(absolutePath);
  for (const name of [`downloading_${base}.part`, `${base}.part`]) {
    await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
  }
}

// --- formatting ---
/** Decimal (1000-based) size, matching how LM Studio reports model sizes. */
export function formatBytes(n) {
  if (n == null) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v.toFixed(i >= 3 ? 2 : 0)} ${units[i]}`;
}

export function absPathOf(model, folder) {
  return path.isAbsolute(model.path) ? model.path : path.join(folder, model.path);
}

export function describe(model) {
  const q = model.quantization?.name ? ` ${c.dim(model.quantization.name)}` : "";
  return `${c.cyan(model.modelKey)}${q}  ${c.dim(formatBytes(model.sizeBytes))}  ${c.dim(model.path)}`;
}

// --- tiny arg parser ---
export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (const a of argv) {
    if (a === "--") continue;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      flags[k] = v === undefined ? true : v;
    } else if (a.startsWith("-") && a.length > 1) {
      for (const ch of a.slice(1)) flags[ch] = true;
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

export const wantsYes = (flags) => Boolean(flags.y || flags.yes);

/**
 * True when running through the installed `lms-helper` dispatcher (bin/lms-helper.mjs) —
 * it loads each subcommand via dynamic `import()` without touching `process.argv[1]`, so
 * that stays the dispatcher's own path (the symlink name "lms-helper", or "lms-helper.mjs"
 * running it unsymlinked). A `pnpm model:*` script (or a raw `node scripts/*.mjs` run) can
 * never end up with that basename, since argv[1] there is always the script's own file.
 */
export function invokedViaLmsHelper() {
  const argv1 = path.basename(process.argv[1] || "");
  return argv1 === "lms-helper" || argv1 === "lms-helper.mjs";
}

/** The user-facing command to show in help/hint text for a subcommand. */
export function cmdExample(sub) {
  return invokedViaLmsHelper() ? `lms-helper ${sub}` : `pnpm model:${sub}`;
}

// --- interactive prompts (rendered on stderr so stdout stays clean) ---
export async function confirm(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const ans = (await rl.question(`${question} ${c.dim("[y/N]")} `)).trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } finally {
    rl.close();
  }
}

/**
 * Arrow-key selector rendered on stderr (requires a TTY).
 * - multi=true  → array of chosen items ([] if confirmed with none), or null on cancel.
 * - multi=false → the chosen item, or null on cancel.
 * Controls: ↑/↓ (or k/j) move · space toggle (multi) · a toggle-all (multi) ·
 *           s cycle sort · r reverse sort (when `sorts` provided) · enter confirm · esc/Ctrl-C cancel.
 *
 * @param sorts Optional list of `{ label, cmp }` sort modes; `cmp` is an Array.sort comparator
 *              (omit/null for the given order). Selection is tracked by item identity, so it
 *              survives re-sorting.
 */
export function interactiveSelect({
  items,
  render,
  message,
  multi,
  sorts = [],
  input = process.stdin,
  output = process.stderr,
}) {
  return new Promise((resolve) => {
    const out = output;
    const stdin = input;
    const selected = new Set(); // holds item references (survives re-sort)
    let view = items.slice();
    let index = 0;
    let top = 0;
    let sortIndex = 0;
    let reversed = false;
    let lastLines = 0;

    const applySort = (preserveCursor = true) => {
      const current = preserveCursor ? view[index] : null;
      view = items.slice();
      const cmp = sorts[sortIndex]?.cmp;
      if (cmp) view.sort(cmp);
      if (reversed) view.reverse();
      const at = current ? view.indexOf(current) : -1;
      index = at >= 0 ? at : 0; // keep cursor on the same item across a re-sort; start at top on init
      top = 0;
    };
    if (sorts.length) applySort(false);

    const pageSize = () => Math.max(3, (out.rows || 24) - (sorts.length ? 6 : 5));

    const draw = () => {
      const page = pageSize();
      if (index < top) top = index;
      else if (index >= top + page) top = index - page + 1;
      const end = Math.min(view.length, top + page);

      const lines = [message];
      if (top > 0) lines.push(c.dim("   ↑ more"));
      for (let i = top; i < end; i++) {
        const item = view[i];
        const pointer = i === index ? c.cyan("❯") : " ";
        const box = multi ? (selected.has(item) ? c.green("◉ ") : "◯ ") : "";
        lines.push(`${pointer} ${box}${render(item)}`);
      }
      if (end < view.length) lines.push(c.dim("   ↓ more"));
      if (sorts.length) {
        lines.push(
          c.dim(`sort: `) +
            c.cyan(sorts[sortIndex].label) +
            c.dim(`${reversed ? " ▲" : " ▼"}  (s: next · r: reverse)`),
        );
      }
      lines.push(
        c.dim(
          multi
            ? "↑/↓ move · space toggle · a all · enter confirm · esc cancel"
            : "↑/↓ move · enter select · esc cancel",
        ),
      );

      let s = lastLines > 0 ? `\x1b[${lastLines}A` : "";
      s += `\x1b[0J${lines.join("\n")}\n`;
      out.write(s);
      lastLines = lines.length;
    };

    const wasRaw = Boolean(stdin.isRaw);
    const cleanup = () => {
      stdin.removeListener("keypress", onKey);
      if (stdin.setRawMode) stdin.setRawMode(wasRaw);
      stdin.pause();
      out.write("\x1b[?25h"); // show cursor
    };

    const onKey = (str, key = {}) => {
      const isSpace = key.name === "space" || str === " ";
      if ((key.ctrl && key.name === "c") || key.name === "escape") {
        cleanup();
        resolve(null);
        return;
      }
      if (key.name === "up" || key.name === "k") index = (index - 1 + view.length) % view.length;
      else if (key.name === "down" || key.name === "j") index = (index + 1) % view.length;
      else if (sorts.length && key.name === "s") {
        sortIndex = (sortIndex + 1) % sorts.length;
        applySort();
      } else if (sorts.length && key.name === "r") {
        reversed = !reversed;
        applySort();
      } else if (multi && isSpace) {
        const it = view[index];
        selected.has(it) ? selected.delete(it) : selected.add(it);
      } else if (multi && key.name === "a") {
        if (view.every((it) => selected.has(it))) view.forEach((it) => selected.delete(it));
        else view.forEach((it) => selected.add(it));
      } else if (key.name === "return") {
        cleanup();
        if (multi) resolve(view.filter((it) => selected.has(it)));
        else resolve(view[index]);
        return;
      }
      draw();
    };

    emitKeypressEvents(stdin);
    if (stdin.setRawMode) stdin.setRawMode(true);
    stdin.resume();
    out.write("\x1b[?25l"); // hide cursor
    stdin.on("keypress", onKey);
    draw();
  });
}

/** Single-select picker: arrow-key UI on a TTY, numbered prompt otherwise. `opts.sorts` optional. */
export async function pick(items, render, message, opts = {}) {
  if (items.length === 0) return null;
  if (items.length === 1) return items[0];
  if (process.stdin.isTTY && process.stderr.isTTY) {
    return interactiveSelect({ items, render, message, multi: false, sorts: opts.sorts || [] });
  }
  return pickNumbered(items, render, message);
}

/** Numbered single-select fallback (used when stdin isn't a TTY). */
async function pickNumbered(items, render, message) {
  process.stderr.write(`\n${message}\n`);
  items.forEach((it, i) =>
    process.stderr.write(`  ${c.yellow(String(i + 1).padStart(2))}. ${render(it)}\n`),
  );
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const ans = (await rl.question(`\n${c.dim("번호 선택 (엔터=취소): ")}`)).trim();
    const idx = Number.parseInt(ans, 10) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) return null;
    return items[idx];
  } catch {
    return null; // e.g. EOF on redirected/closed stdin
  } finally {
    rl.close();
  }
}

/**
 * Resolve which downloaded model the user means.
 * - key given & unique → that model
 * - key given & many   → pick among the matching variants
 * - no key             → pick among all downloaded models
 */
export async function resolveTarget(key, models, action) {
  if (key) {
    const matches = models.filter((m) => m.modelKey === key || m.path === key);
    if (matches.length === 0) {
      throw new Error(`No downloaded model matches "${key}".\nRun \`lms ls\` to see downloaded models.`);
    }
    if (matches.length === 1) return matches[0];
    return pick(matches, describe, `"${key}" matches multiple variants — choose one to ${action}:`, {
      sorts: modelSorts(),
    });
  }
  return pick(models, describe, `Select a model to ${action}:`, { sorts: modelSorts() });
}

/** Loaded local models whose files sit at/inside the target path (these block deletion). */
export function loadedBlockers(targetAbsPath, folder) {
  return listLoadedLocal().filter((m) => pathIsAtOrInside(targetAbsPath, absPathOf(m, folder)));
}

// --- update checking (Hugging Face repo lastModified vs local file mtime) ---
/** Split a repo-relative path into a Hugging Face { owner, name }, or null. */
export function hfRepoFromPath(relPath) {
  const segs = String(relPath || "")
    .split(/[\\/]/)
    .filter(Boolean);
  if (segs.length < 2) return null;
  return { owner: segs[0], name: segs[1] };
}

/** Derive the Hugging Face repo ({owner, name}) from a model's on-disk path, or null. */
export function hfRepoOf(model) {
  return hfRepoFromPath(model?.path);
}

/**
 * Read LM Studio's internal model-index cache to recover the REAL on-disk location and
 * source repo for models addressed by a Hub/catalog alias (e.g. "google/gemma-4-31b-qat"
 * → "lmstudio-community/gemma-4-31B-it-QAT-GGUF") or stored as bundled models. Best-effort:
 * returns an empty Map if the cache is missing/unparseable (its format is internal to LM
 * Studio and may change between versions).
 *
 * @returns Map keyed by a model's `path` (== the cache's `containingDirSubpath`).
 */
export function loadModelIndex() {
  const map = new Map();
  const file = path.join(lmstudioHome(), ".internal", "model-index-cache.json");
  let json;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return map;
  }
  const models = Array.isArray(json?.models) ? json.models : [];
  // Keep the most informative record when several cache entries share a key (LM Studio
  // can hold multiple entries per subpath, some lacking the real Hub→repo mapping).
  const put = (key, rec) => {
    if (!key) return;
    const prev = map.get(key);
    if (!prev || rec.score > prev.score) map.set(key, rec);
  };
  for (const e of models) {
    const id = typeof e.indexedModelIdentifier === "string" ? e.indexedModelIdentifier : "";
    const atSuffix = id.includes("@") ? id.slice(id.indexOf("@") + 1) : null;
    const fileAbsPath = e.entryPoint?.absPath || e.concreteModelDirAbsolutePath || null;
    const repoRelPath = e.entryPoint?.relPath || atSuffix || null;
    const rec = {
      fileAbsPath,
      repoRelPath,
      sourceType: e.sourceDirectoryType || null,
      score: (fileAbsPath ? 1 : 0) + (repoRelPath ? 2 : 0),
    };
    // Key by directory subpath (matches Hub-style `path`) and, when known, by the concrete
    // file relPath (matches file-style `path`, e.g. bundled models).
    put(e.containingDirSubpath, rec);
    if (e.entryPoint?.relPath) put(e.entryPoint.relPath, rec);
  }
  return map;
}

/**
 * Resolve a model's effective delete target, HF repo path, and source type — consulting the
 * model-index cache so Hub-aliased and bundled models map to their real underlying files.
 * Falls back to the model's own `path` when the cache has no entry.
 */
export function enrichModel(model, folder, index) {
  const e = index?.get(model.path);
  return {
    fileAbsPath: e?.fileAbsPath || absPathOf(model, folder),
    repoRelPath: e?.repoRelPath || model.path,
    sourceType: e?.sourceType || null,
  };
}

/**
 * Scan the directory containing `fileAbsPath` for a usable `*mmproj*.gguf` sibling (present
 * and non-empty). Pure filesystem check, no opinion on whether one is expected — see callers.
 *
 * @returns { ok, reason, mmprojPath, mmprojBytes }
 */
export function scanMmprojNear(fileAbsPath) {
  const dir = path.dirname(fileAbsPath);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { ok: false, reason: "model directory not found", mmprojPath: null, mmprojBytes: null };
  }
  const candidates = entries.filter((e) => e.isFile() && /mmproj/i.test(e.name)).map((e) => e.name);
  if (candidates.length === 0) {
    return { ok: false, reason: "no mmproj file found", mmprojPath: null, mmprojBytes: null };
  }
  // If several mmproj variants exist (rare), the largest is presumably the one in use.
  let best = null;
  for (const name of candidates) {
    let size;
    try {
      size = fs.statSync(path.join(dir, name)).size;
    } catch {
      continue;
    }
    if (!best || size > best.size) best = { path: path.join(dir, name), size };
  }
  if (!best || best.size === 0) {
    return {
      ok: false,
      reason: "mmproj is 0 bytes",
      mmprojPath: best?.path || path.join(dir, candidates[0]),
      mmprojBytes: best?.size ?? 0,
    };
  }
  return { ok: true, reason: null, mmprojPath: best.path, mmprojBytes: best.size };
}

/**
 * For a GGUF vision model, check that a sibling `*mmproj*.gguf` projector file exists and is
 * non-empty. Gated on LM Studio's live `vision` flag — which turns out to be DERIVED from
 * mmproj's current presence, not from the base GGUF's own architecture (confirmed by dumping
 * a real vision GGUF's header: no vision/clip keys anywhere in it). So this catches a 0-byte
 * or corrupted mmproj (vision stays true, a file is just unusable), but NOT one deleted
 * entirely — `vision` flips false right along with the file, so this returns null and the
 * model silently drops out of the check. `sizeBytes` can't catch either case: it sums
 * whatever LM Studio currently finds in the folder, so 0-byte and missing report the same
 * total as the text weights alone. Only meaningful for `format === "gguf"` — MLX/safetensors
 * vision models bundle the vision tower differently and aren't covered.
 *
 * For the "deleted entirely" blind spot, see model:outdated's HF-repo-backed check, which
 * knows a model *should* have an mmproj from the upstream repo's file listing instead of
 * from any local, circular signal.
 *
 * @returns null when not applicable (not vision, or not gguf), otherwise
 *   { ok, reason, mmprojPath, mmprojBytes }
 */
export function checkVisionMmproj(model, folder, index) {
  if (!model.vision || model.format !== "gguf") return null;
  const { fileAbsPath } = enrichModel(model, folder, index);
  return scanMmprojNear(fileAbsPath);
}

/** True if a Hugging Face repo's sibling filenames include an mmproj (GGUF vision projector). */
export function repoHasMmproj(siblings) {
  return Array.isArray(siblings) && siblings.some((f) => /mmproj/i.test(f));
}

const HF_TOKEN_VARS = ["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HF_API_TOKEN"];

/**
 * Which Hugging Face token is in effect and where it came from: `{ token, varName, source }`,
 * where `source` is ".env" (injected by loadDotEnv), "shell" (already in the environment), or
 * null when no token is set.
 */
export function hfTokenInfo() {
  for (const varName of HF_TOKEN_VARS) {
    const token = process.env[varName];
    if (token) return { token, varName, source: dotenvKeys.has(varName) ? ".env" : "shell" };
  }
  return { token: "", varName: null, source: null };
}

/** A Hugging Face access token from the environment, if set (used for gated repos). */
export function hfToken() {
  return hfTokenInfo().token;
}

/** Validate a token against HF's whoami endpoint: `{ ok, user }` or `{ ok: false, status?, error? }`. */
export async function hfWhoami(token) {
  try {
    const res = await fetch("https://huggingface.co/api/whoami-v2", {
      headers: { "user-agent": "lms-helper", authorization: `Bearer ${token}` },
    });
    if (!res.ok) return { ok: false, status: res.status };
    const json = await res.json();
    return { ok: true, user: json?.name || null };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

let hfAuthPromise;
/**
 * Resolve (once per process) whether the HF token is usable:
 * `{ state: "applied" | "rejected" | "unverified" | "unset", varName, source, user?, status?, error? }`.
 * "unverified" = whoami couldn't be reached (network) — the token is still used.
 */
export function hfAuth() {
  hfAuthPromise ??= (async () => {
    const { token, varName, source } = hfTokenInfo();
    if (!token) return { state: "unset", varName: "HF_TOKEN", source: null };
    const who = await hfWhoami(token);
    if (who.ok) return { state: "applied", varName, source, user: who.user };
    if (who.status === 401 || who.status === 403) return { state: "rejected", varName, source, status: who.status };
    return { state: "unverified", varName, source, status: who.status, error: who.error };
  })();
  return hfAuthPromise;
}

/** True when direct-from-HF downloads should be attempted for this auth state. */
export function hfDirectUsable(auth) {
  return auth.state === "applied" || auth.state === "unverified";
}

/**
 * One-line, human-readable HF token status (never includes the token itself).
 * @param opts viaLms: downloads are forced through `lms get` regardless of the token.
 */
export async function describeHfAuth(opts = {}) {
  const a = await hfAuth();
  const origin = a.source ? `from ${a.source === ".env" ? ".env" : "shell env"}` : "";
  const name = c.bold(a.varName);
  if (a.state === "unset") {
    return `${name}: ${c.dim("– not set")} ${c.dim("— gated repos show as unknown; downloads use `lms get`")}`;
  }
  if (a.state === "rejected") {
    return (
      `${name}: ${c.red(`✗ rejected by Hugging Face (HTTP ${a.status}, ${origin})`)} ` +
      c.dim("— downloads use `lms get`")
    );
  }
  const who = a.state === "applied" ? `, user: ${a.user || "?"}` : ", not verified — whoami unreachable";
  const tail = opts.viaLms
    ? c.dim("— ignored for downloads (--via-lms)")
    : c.dim("— downloads go direct from Hugging Face");
  return `${name}: ${c.green(`✓ applied (${origin}${who})`)} ${tail}`;
}

/**
 * Fetch a repo's `lastModified` timestamp and file listing from the Hugging Face API (auth if
 * $HF_TOKEN set). `siblings` is the repo's filenames — used to check whether the upstream repo
 * ships an mmproj at all (see `repoHasMmproj`), independent of what the local copy has.
 */
export async function hfLastModified(owner, name) {
  const url = `https://huggingface.co/api/models/${owner}/${name}`;
  const headers = { "user-agent": "lms-helper" };
  const token = hfToken();
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await fetch(url, { headers });
    if (!res.ok) return { ok: false, status: res.status };
    const json = await res.json();
    return {
      ok: true,
      lastModified: json.lastModified ? new Date(json.lastModified) : null,
      siblings: Array.isArray(json.siblings) ? json.siblings.map((s) => s.rfilename) : [],
    };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

/** Newest mtime among the files that make up a downloaded model (single file or folder path). */
export async function localMTime(absolutePath) {
  let st;
  try {
    st = await fsp.stat(absolutePath);
  } catch {
    return null;
  }
  if (st.isFile()) return st.mtime;
  if (!st.isDirectory()) return null;
  let newest = 0;
  const walk = async (dir) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(p);
      } else {
        try {
          const s = await fsp.stat(p);
          if (s.mtimeMs > newest) newest = s.mtimeMs;
        } catch {
          // ignore unreadable entries
        }
      }
    }
  };
  await walk(absolutePath);
  return newest ? new Date(newest) : null;
}

/** Format a Date as YYYY-MM-DD, or "—" when unavailable. */
export function ymd(d) {
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : "—";
}

/** Multi-select picker: arrow-key checkbox UI on a TTY, numbered prompt otherwise. `opts.sorts` optional. */
export async function pickMany(items, render, message, opts = {}) {
  if (items.length === 0) return [];
  if (process.stdin.isTTY && process.stderr.isTTY) {
    const res = await interactiveSelect({
      items,
      render,
      message,
      multi: true,
      sorts: opts.sorts || [],
    });
    return res === null ? [] : res; // cancel and "confirmed none" both mean nothing to do
  }
  return pickManyNumbered(items, render, message);
}

/** Sort modes for a list of model objects (by id / disk size). Pass to pick()/pickMany(). */
export function modelSorts() {
  return [
    { label: "name", cmp: (a, b) => a.modelKey.localeCompare(b.modelKey) },
    { label: "size", cmp: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0) },
  ];
}

/** Numbered multi-select fallback (used when stdin isn't a TTY). */
async function pickManyNumbered(items, render, message) {
  process.stderr.write(`\n${message}\n`);
  items.forEach((it, i) =>
    process.stderr.write(`  ${c.yellow(String(i + 1).padStart(2))}. ${render(it)}\n`),
  );
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const ans = (
      await rl.question(`\n${c.dim("번호 선택 (공백/쉼표 구분, 'a'=전체, 엔터=취소): ")}`)
    ).trim();
    if (!ans) return [];
    if (/^(a|all|\*)$/i.test(ans)) return items.slice();
    const seen = new Set();
    return ans
      .split(/[\s,]+/)
      .map((x) => Number.parseInt(x, 10) - 1)
      .filter((i) => Number.isInteger(i) && i >= 0 && i < items.length && !seen.has(i) && seen.add(i))
      .map((i) => items[i]);
  } catch {
    return []; // e.g. EOF on redirected/closed stdin
  } finally {
    rl.close();
  }
}

// --- direct-from-HF downloads (used when $HF_TOKEN is set — see redownloadModel) ---
// Bypasses `lms get`/LM Studio's own downloader: fetches the file(s) straight from HF's
// `resolve/main` endpoint (auth'd with the token, so gated repos work too) and streams them
// to the final path ourselves. Covers both single-file models (GGUF) and directory models
// (MLX/safetensors — every model file in the repo). Verified empirically (see plan notes) that LM Studio picks
// up a file rewritten at an already-indexed path immediately — no follow-up `lms get` needed.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Build a Hugging Face `resolve/main` URL for a file inside a repo (each segment percent-encoded). */
export function hfResolveUrl(owner, name, fileRelPath) {
  const encoded = fileRelPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `https://huggingface.co/${owner}/${name}/resolve/main/${encoded}`;
}

function drawProgress(label, loaded, total) {
  if (!process.stderr.isTTY) return;
  const pct = total ? ` (${((loaded / total) * 100).toFixed(1)}%)` : "";
  const size = total ? `${formatBytes(loaded)} / ${formatBytes(total)}` : formatBytes(loaded);
  process.stderr.write(`\r\x1b[2K  ${c.dim(`${label ? `${label}: ` : ""}${size}${pct}`)}`);
}

function clearProgress() {
  if (process.stderr.isTTY) process.stderr.write("\r\x1b[2K");
}

/**
 * Download one file straight from Hugging Face, streaming to `destAbsPath` via a
 * `downloading_<name>.part` temp file in the same directory — the same naming
 * `cleanPartials()` already recognizes, so an interrupted attempt is swept automatically
 * on the next run. The original file at `destAbsPath` (if any) is left untouched until the
 * new one is fully verified, then replaced with a single atomic rename.
 *
 * Retries retryable failures (network errors, timeouts, 5xx, an incomplete stream) up to
 * `attempts` times with a short backoff; 401/403 (no access) and 404 (not found) fail
 * immediately. Never throws — returns `{ ok: false, reason, retryable }` so the caller can
 * fall back to `lms get` cleanly.
 *
 * With `stage: true` the verified temp file is left in place and returned as `tmpPath`
 * instead of being renamed, so a caller can swap several files in together.
 */
export async function downloadFileDirect({ url, destAbsPath, token, label, attempts = 3, stage = false }) {
  const dir = path.dirname(destAbsPath);
  const tmpPath = path.join(dir, `downloading_${path.basename(destAbsPath)}.part`);
  await fsp.mkdir(dir, { recursive: true });
  const headers = { "user-agent": "lms-helper" };
  if (token) headers.authorization = `Bearer ${token}`;

  let lastReason = "unknown error";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await fsp.rm(tmpPath, { force: true });
    const retry = async (reason) => {
      lastReason = reason;
      if (attempt >= attempts) return false;
      process.stderr.write(
        c.dim(`  ${label ? `${label}: ` : ""}attempt ${attempt}/${attempts} failed (${reason}) — retrying…\n`),
      );
      await sleep(attempt * 1000);
      return true;
    };
    try {
      const res = await fetch(url, { headers });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          return { ok: false, reason: `access denied (HTTP ${res.status}) — check $HF_TOKEN has access`, retryable: false };
        }
        if (res.status === 404) {
          return { ok: false, reason: "HTTP 404 (file not found)", retryable: false };
        }
        if (await retry(`HTTP ${res.status}`)) continue;
        break;
      }

      const total = Number(res.headers.get("content-length")) || null;
      let loaded = 0;
      let lastDraw = 0;
      const tracker = new Transform({
        transform(chunk, _enc, cb) {
          loaded += chunk.length;
          const now = Date.now();
          if (now - lastDraw > 200) {
            lastDraw = now;
            drawProgress(label, loaded, total);
          }
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), tracker, fs.createWriteStream(tmpPath));
      clearProgress();

      const finalSize = total != null ? (await fsp.stat(tmpPath)).size : null;
      if (total != null && finalSize !== total) {
        if (await retry(`incomplete download (${finalSize}/${total} bytes)`)) continue;
        break;
      }

      if (stage) return { ok: true, tmpPath, bytes: (await fsp.stat(tmpPath)).size };
      await fsp.rename(tmpPath, destAbsPath);
      return { ok: true, bytes: (await fsp.stat(destAbsPath)).size };
    } catch (e) {
      if (await retry(e.message || String(e))) continue;
      break;
    }
  }
  await fsp.rm(tmpPath, { force: true }).catch(() => {});
  return { ok: false, reason: lastReason, retryable: true };
}

/**
 * Find a local GGUF's files in its upstream repo. LM Studio flattens repo subfolders on disk
 * (`Q4_K_M/x.gguf` is stored as `x.gguf`), so the local path can't be used as the repo path:
 * match by exact path first, then by file name. A split GGUF resolves to all of its shards.
 *
 * @returns `{ ok: true, files }` (repo-relative, shard order) or `{ ok: false, reason }`.
 */
export function resolveUpstreamFiles(fileRelPath, siblings) {
  const names = shardNames(path.posix.basename(fileRelPath));
  const first = path.posix.basename(fileRelPath);
  const dirs = siblings.includes(fileRelPath)
    ? [path.posix.dirname(fileRelPath)]
    : siblings.filter((f) => path.posix.basename(f) === first).map((f) => path.posix.dirname(f));
  if (dirs.length === 0) return { ok: false, reason: `${first} is not in the upstream repo (renamed or removed)` };
  if (dirs.length > 1) {
    return { ok: false, reason: `${first} exists in several upstream folders (${dirs.join(", ")})` };
  }
  const files = names.map((n) => path.posix.join(dirs[0], n));
  const missing = files.filter((f) => !siblings.includes(f));
  if (missing.length > 0) return { ok: false, reason: `upstream repo is missing ${missing.join(", ")}` };
  return { ok: true, files };
}

/**
 * Direct-download a GGUF model — every shard of it — plus its upstream mmproj sibling, so
 * redownload can heal a stale or missing mmproj, not just the main weights. All shards are
 * downloaded and verified before any original is replaced, so a failure part-way never leaves
 * shards from two different revisions. The mmproj refresh is best-effort: the weights are
 * already safely in place by then.
 *
 * @param files    Repo-relative paths, in the order of `shardPaths(fileAbsPath)`.
 * @param siblings The repo's file listing ([] when it couldn't be fetched — skips the mmproj).
 */
async function directRedownload({ fileAbsPath, files, siblings, repo, token, model, quant }) {
  const label = quant ? `${model.modelKey} ${quant.toUpperCase()}` : model.modelKey;
  const dests = shardPaths(fileAbsPath);

  const staged = [];
  for (const [i, f] of files.entries()) {
    const res = await downloadFileDirect({
      url: hfResolveUrl(repo.owner, repo.name, f),
      destAbsPath: dests[i],
      token,
      label: files.length > 1 ? `${label} (${i + 1}/${files.length})` : label,
      stage: true,
    });
    if (!res.ok) {
      for (const t of staged) await fsp.rm(t, { force: true }).catch(() => {});
      return res;
    }
    staged.push(res.tmpPath);
  }
  for (const [i, t] of staged.entries()) await fsp.rename(t, dests[i]);

  let mmproj;
  if (model.format === "gguf") {
    const existing = scanMmprojNear(fileAbsPath);
    const all = siblings.filter((f) => /mmproj/i.test(f));
    // Next to the weights if the repo keeps one there, else at the repo root.
    const nearby = all.filter((f) => path.posix.dirname(f) === path.posix.dirname(files[0]));
    const candidates = nearby.length > 0 ? nearby : all.filter((f) => !f.includes("/"));
    // Keep the precision already on disk (F16, BF16, …) when upstream still ships it.
    const localName = existing.mmprojPath && path.basename(existing.mmprojPath);
    const sibling = candidates.find((f) => path.posix.basename(f) === localName) || candidates[0];
    if (sibling) {
      const destAbsPath = path.join(path.dirname(fileAbsPath), path.posix.basename(sibling));
      const res = await downloadFileDirect({
        url: hfResolveUrl(repo.owner, repo.name, sibling),
        destAbsPath,
        token,
        label: `${label} mmproj`,
      });
      if (res.ok) {
        mmproj = path.posix.basename(sibling);
        if (existing.mmprojPath && existing.mmprojPath !== destAbsPath) {
          await fsp.rm(existing.mmprojPath, { force: true });
        }
      }
    }
  }
  return { ok: true, mmproj };
}

// Repo files LM Studio doesn't pull for a directory model (docs, repo metadata, images).
const NON_MODEL_FILE = /(^|\/)\.gitattributes$|\.md$|\.(png|jpe?g|gif|webp|svg)$/i;
// Weight files that are safe to prune when upstream no longer ships them (e.g. re-sharded).
const WEIGHT_FILE = /\.(safetensors|npz|bin)$/i;

/**
 * Direct-download a directory model (MLX/safetensors): every model file in the repo is fetched
 * into `dirAbsPath` via downloadFileDirect (each one temp-file → atomic rename). Any failure
 * returns `{ ok: false }` so the caller's `lms get` fallback — which deletes the directory
 * first — cleans up a half-refreshed directory. After success, local weight files that the
 * repo no longer ships (a changed shard count) are pruned; nothing else local is touched.
 */
async function directRedownloadDir({ dirAbsPath, repo, token, model }) {
  const info = await hfLastModified(repo.owner, repo.name);
  if (!info.ok) {
    if (info.status === 404) {
      return {
        ok: false,
        notOnHf: true,
        reason:
          `no such repo on Hugging Face (${repo.owner}/${repo.name}) — looks like a ` +
          "self-quantized/fine-tuned or manually imported model, not one downloaded from HF",
        retryable: false,
      };
    }
    return { ok: false, reason: `can't list repo files (${info.status ? `HTTP ${info.status}` : info.error})` };
  }
  const files = info.siblings.filter((f) => !NON_MODEL_FILE.test(f));
  if (files.length === 0) return { ok: false, reason: "repo lists no model files" };

  for (const [i, f] of files.entries()) {
    const res = await downloadFileDirect({
      url: hfResolveUrl(repo.owner, repo.name, f),
      destAbsPath: path.join(dirAbsPath, ...f.split("/")),
      token,
      label: `${model.modelKey} (${i + 1}/${files.length}) ${f}`,
    });
    if (!res.ok) return { ok: false, reason: `${f}: ${res.reason}`, retryable: res.retryable };
  }

  const wanted = new Set(files);
  let entries = [];
  try {
    entries = await fsp.readdir(dirAbsPath, { withFileTypes: true });
  } catch {
    // directory unreadable — nothing to prune
  }
  for (const e of entries) {
    if (e.isFile() && WEIGHT_FILE.test(e.name) && !wanted.has(e.name)) {
      await fsp.rm(path.join(dirAbsPath, e.name), { force: true });
    }
  }
  return { ok: true, files: files.length };
}

/**
 * Decide how a model would be re-downloaded: `{ direct, kind, fileRelPath?, reason? }`.
 * `direct` means straight from Hugging Face (`kind` "file" or "dir"); otherwise `reason` says
 * why it goes through `lms get` instead. Never prints — callers show it.
 */
export async function downloadRoute({ repoRelPath, fileAbsPath, viaLms = false }) {
  if (viaLms) return { direct: false, reason: "--via-lms" };
  const auth = await hfAuth();
  if (auth.state === "unset") return { direct: false, reason: "no $HF_TOKEN" };
  if (!hfDirectUsable(auth)) return { direct: false, reason: `$${auth.varName} rejected (HTTP ${auth.status})` };
  const segs = String(repoRelPath || "")
    .split(/[\\/]/)
    .filter(Boolean);
  if (segs.length > 2) return { direct: true, kind: "file", fileRelPath: segs.slice(2).join("/") };
  let isDir = false;
  try {
    isDir = fs.statSync(fileAbsPath).isDirectory();
  } catch {
    // missing locally — can't tell which files make up the model
  }
  if (segs.length === 2 && isDir) return { direct: true, kind: "dir" };
  return { direct: false, reason: "can't tell which repo file(s) make up this model" };
}

const BACKUP_SUFFIX = ".lms-helper-bak";

/**
 * Run an `lms get` flow for a GGUF with the originals moved aside instead of deleted. `lms get`
 * picks by quant name, which can match a different file in the same repo, so success means the
 * exact original file names came back; anything else restores the originals. Ctrl-C during
 * `lms get` restores them too, then ends the process.
 */
async function withBackup(files, fetchAgain) {
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
  };
  process.on("SIGINT", onSigint);
  const moved = [];
  let result;
  try {
    for (const f of files) {
      if (!fs.existsSync(f)) continue;
      await fsp.rename(f, f + BACKUP_SUFFIX);
      moved.push(f);
    }
    const code = fetchAgain();
    const missing = files.filter((f) => !fs.existsSync(f));
    if (code !== 0) result = { ok: false, code, reason: `\`lms get\` exited with code ${code}` };
    else if (missing.length > 0) {
      result = { ok: false, code, reason: `\`lms get\` did not fetch ${missing.map((f) => path.basename(f)).join(", ")}` };
    } else result = { ok: true, code };
  } catch (e) {
    result = { ok: false, reason: e.message || String(e) };
  }
  try {
    for (const f of moved) {
      if (result.ok) await fsp.rm(f + BACKUP_SUFFIX, { force: true });
      else await fsp.rename(f + BACKUP_SUFFIX, f);
    }
  } catch (e) {
    result = { ...result, ok: false, reason: `${result.reason || "cleanup failed"}; originals may remain as *${BACKUP_SUFFIX} (${e.message})` };
  }
  if (!result.ok && moved.length > 0) result.reason += " — original files kept";
  await sleep(0); // let a pending SIGINT reach onSigint before it is removed
  process.removeListener("SIGINT", onSigint);
  if (interrupted) process.kill(process.pid, "SIGINT");
  return result;
}

/**
 * Force-update one model: (optionally unload), then re-fetch it from Hugging Face. Does NOT
 * prompt — the caller is responsible for confirmation. Returns
 * { ok, method?, code?, reason?, repoUrl?, quant?, mmproj? }.
 *
 * @param model  A model object from listDownloadedLocal().
 * @param folder The resolved models folder.
 * @param opts   yes: run fully non-interactively — never open lms's `--select` picker (a failed
 *               exact-quant fetch just reports failure instead of falling back to it);
 *               unload: unload the model first if it is loaded;
 *               keepPartials: skip cleaning leftover download partials (`lms get` fallback only);
 *               viaLms: force the `lms get` path even when $HF_TOKEN is set.
 *
 * When $HF_TOKEN is set and accepted by HF (and `viaLms` isn't), fetches straight from Hugging
 * Face instead of shelling out to `lms get` — a single file for GGUF, every model file of the
 * repo for a directory (MLX) model; see the direct-download helpers above. That path downloads
 * to temp files and only replaces originals once complete, so it never needs to delete first.
 * The route taken (and why, when it's `lms get`) is always printed.
 * A GGUF whose exact file(s) can't be found upstream is refused before anything is touched.
 * A failed direct attempt falls back to the `lms get` flow below, which takes the old copy away
 * first (a GGUF is moved aside and restored on failure; a directory is deleted): `lms get` matches by variant name and skips an already-present quant, so the known
 * quant (`model.quantization.name`) is only re-fetched exactly (`get <url>@<quant>`) after the
 * old copy is gone — no variant menu in the normal path; `--select` is only a fallback
 * (interactive runs).
 */
export async function redownloadModel(model, folder, opts = {}) {
  const { yes = false, unload = false, keepPartials = false, index, viaLms = false } = opts;
  const { fileAbsPath, repoRelPath, sourceType } = enrichModel(model, folder, index || loadModelIndex());

  if (!pathIsAtOrInside(folder, fileAbsPath)) {
    return {
      ok: false,
      reason: sourceType === "bundled" ? "bundled model — not re-downloadable" : "path outside models folder",
    };
  }
  const repo = hfRepoFromPath(repoRelPath);
  if (!repo) {
    return { ok: false, reason: "cannot derive Hugging Face repo from path" };
  }
  const repoUrl = `https://huggingface.co/${repo.owner}/${repo.name}`;
  const quant = model.quantization?.name?.toLowerCase();

  const blockers = loadedBlockers(fileAbsPath, folder);
  if (blockers.length > 0 && !unload) {
    return {
      ok: false,
      reason: `loaded (${blockers.map((b) => b.identifier).join(", ")}) — unload first`,
    };
  }

  const route = await downloadRoute({ repoRelPath, fileAbsPath, viaLms });

  // Single-file (GGUF) models: pin down the exact upstream file(s) before unloading or touching
  // anything. If the listing itself is unavailable (gated, network), carry on with the local
  // path as the best guess — every later step keeps the originals until it has succeeded.
  const fileRelPath = repoRelPath.split(/[\\/]/).filter(Boolean).slice(2).join("/");
  let files = [];
  let siblings = [];
  if (fileRelPath) {
    const info = await hfLastModified(repo.owner, repo.name);
    if (!info.ok && info.status === 404) {
      return {
        ok: false,
        reason:
          `no such repo on Hugging Face (${repo.owner}/${repo.name}) — looks like a ` +
          "self-quantized/fine-tuned or manually imported model, not one downloaded from HF",
      };
    }
    if (info.ok) {
      siblings = info.siblings;
      const found = resolveUpstreamFiles(fileRelPath, siblings);
      if (!found.ok) return { ok: false, reason: `${found.reason} — nothing changed` };
      files = found.files;
    } else {
      const dir = path.posix.dirname(fileRelPath);
      files = shardNames(path.posix.basename(fileRelPath)).map((n) => path.posix.join(dir, n));
    }
  }

  for (const b of blockers) lmsInteractive(["unload", b.identifier]);

  if (route.direct) {
    process.stderr.write(c.dim(`  ↓ direct from Hugging Face (${repo.owner}/${repo.name})\n`));
    const token = hfToken();
    const direct =
      route.kind === "file"
        ? await directRedownload({ fileAbsPath, files, siblings, repo, token, model, quant })
        : await directRedownloadDir({ dirAbsPath: fileAbsPath, repo, token, model });
    if (direct.ok) {
      return { ok: true, method: "hf-direct", repoUrl, quant, mmproj: direct.mmproj, files: direct.files };
    }
    if (direct.notOnHf) return { ok: false, reason: direct.reason };
    process.stderr.write(c.yellow(`  Direct download failed (${direct.reason}) — falling back to \`lms get\`.\n`));
  } else {
    process.stderr.write(c.dim(`  ↓ lms get (${route.reason})\n`));
  }

  if (!quant && yes) return { ok: false, reason: "quant unknown; can't pick non-interactively with -y" };

  const paths = fileRelPath ? shardPaths(fileAbsPath) : [fileAbsPath];
  if (!keepPartials) for (const p of paths) await cleanPartials(p);

  const fetchAgain = () => {
    if (!quant) return lmsInteractive(["get", repoUrl, "--select"]); // prompting allowed
    // Re-fetch the exact quant the model already had — no variant menu, no re-picking.
    const code = lmsInteractive(["get", `${repoUrl}@${quant}`, "-y"]);
    // Only if that exact variant is missing do we (interactively) let lms present its picker.
    return code !== 0 && !yes ? lmsInteractive(["get", repoUrl, "--select"]) : code;
  };

  if (fileRelPath) return { method: "lms-get", repoUrl, quant, ...(await withBackup(paths, fetchAgain)) };
  await fsp.rm(fileAbsPath, { recursive: true, force: true });
  const code = fetchAgain();
  return { ok: code === 0, method: "lms-get", code, repoUrl, quant };
}
