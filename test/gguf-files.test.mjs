// Runs entirely in a temp LM Studio home with a fake `lms` and a stubbed fetch — never touches
// real models or the network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lms-helper-test-"));
const models = path.join(home, "models");
const lms = path.join(home, "fake-lms");
const lmsLog = path.join(home, "lms.log");
const lsJson = path.join(home, "ls.json");
const getScript = path.join(home, "get.sh");
fs.writeFileSync(
  lms,
  `#!/bin/sh
case "$1" in
  ls) cat "${lsJson}" ;;
  ps) echo "[]" ;;
  get) echo "$@" >> "${lmsLog}"; . "${getScript}" ;;
esac
`,
  { mode: 0o755 },
);
Object.assign(process.env, { LMSTUDIO_HOME: home, LMS_BIN: lms, DOTENV_PATH: "/dev/null", HF_TOKEN: "t" });
for (const k of ["HUGGING_FACE_HUB_TOKEN", "HF_API_TOKEN"]) delete process.env[k];
const L = await import("../scripts/lib/lms.mjs");
after(() => fs.rmSync(home, { recursive: true, force: true }));

const S1 = "M-Q4_K_M-00001-of-00002.gguf";
const S2 = "M-Q4_K_M-00002-of-00002.gguf";
const dir = path.join(models, "o", "r");
const read = (n) => fs.readFileSync(path.join(dir, n), "utf8");
const gguf = (file) => ({
  modelKey: file, format: "gguf", path: `o/r/${file}`, sizeBytes: 6, deviceIdentifier: null,
  quantization: { name: "Q4_K_M" },
});

let upstream; // repo path → content, or null to simulate a failed download
beforeEach(() => {
  fs.rmSync(models, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(lmsLog, { force: true });
  fs.writeFileSync(getScript, "exit 1\n");
  for (const n of [S1, S2]) fs.writeFileSync(path.join(dir, n), "old");
  upstream = {};
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("whoami")) return Response.json({ name: "u" });
    if (u.includes("/api/models/")) {
      return Response.json({ siblings: Object.keys(upstream).map((rfilename) => ({ rfilename })) });
    }
    const body = upstream[decodeURIComponent(u.split("/resolve/main/")[1])];
    if (body == null) return new Response("", { status: 403 });
    return new Response(body, { headers: { "content-length": String(body.length) } });
  };
});
const redownload = (m) => L.redownloadModel(m, models, { yes: true, index: new Map() });

test("shardNames expands split names only", () => {
  assert.deepEqual(L.shardNames(S1), [S1, S2]);
  assert.deepEqual(L.shardNames("M-Q4.gguf"), ["M-Q4.gguf"]);
});

test("resolveUpstreamFiles: exact path, subfolder, ambiguous, missing shard", () => {
  assert.deepEqual(L.resolveUpstreamFiles("a.gguf", ["a.gguf", "x/a.gguf"]).files, ["a.gguf"]);
  assert.deepEqual(L.resolveUpstreamFiles(S1, [`q/${S1}`, `q/${S2}`]).files, [`q/${S1}`, `q/${S2}`]);
  assert.equal(L.resolveUpstreamFiles("a.gguf", ["x/a.gguf", "y/a.gguf"]).ok, false);
  assert.equal(L.resolveUpstreamFiles(S1, [`q/${S1}`]).ok, false);
  assert.equal(L.resolveUpstreamFiles("a.gguf", ["b.gguf"]).ok, false);
});

test("redownload fetches every shard from a subfolder and keeps the mmproj precision", async () => {
  fs.writeFileSync(path.join(dir, "mmproj-F32.gguf"), "oldmm");
  upstream = { [`Q/${S1}`]: "new1", [`Q/${S2}`]: "new2", "mmproj-BF16.gguf": "bf", "mmproj-F32.gguf": "f32" };
  const r = await redownload(gguf(S1));
  assert.equal(r.ok, true);
  assert.equal(r.method, "hf-direct");
  assert.deepEqual([read(S1), read(S2), read("mmproj-F32.gguf")], ["new1", "new2", "f32"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [S1, S2, "mmproj-F32.gguf"].sort());
  assert.equal(fs.existsSync(lmsLog), false);
});

test("a file that is gone upstream aborts without touching anything or calling lms get", async () => {
  upstream = { "other.gguf": "x" };
  const r = await redownload(gguf(S1));
  assert.equal(r.ok, false);
  assert.match(r.reason, /nothing changed/);
  assert.deepEqual([read(S1), read(S2)], ["old", "old"]);
  assert.equal(fs.existsSync(lmsLog), false);
});

test("second shard failing leaves both originals, even when lms get fails too", async () => {
  upstream = { [`Q/${S1}`]: "new1", [`Q/${S2}`]: null };
  const r = await redownload(gguf(S1));
  assert.equal(r.ok, false);
  assert.deepEqual([read(S1), read(S2)], ["old", "old"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [S1, S2]);
  assert.equal(fs.existsSync(lmsLog), true);
});

test("lms get fetching a different variant restores the originals", async () => {
  upstream = { [`Q/${S1}`]: null, [`Q/${S2}`]: null };
  fs.writeFileSync(getScript, `echo wrong > "${dir}/M-other.gguf"\nexit 0\n`);
  const r = await redownload(gguf(S1));
  assert.equal(r.ok, false);
  assert.match(r.reason, /did not fetch/);
  assert.deepEqual([read(S1), read(S2)], ["old", "old"]);
});

test("lms get succeeding replaces the originals and leaves no backups", async () => {
  upstream = { [`Q/${S1}`]: null, [`Q/${S2}`]: null };
  fs.writeFileSync(getScript, `printf n1 > "${dir}/${S1}"\nprintf n2 > "${dir}/${S2}"\nexit 0\n`);
  const r = await redownload(gguf(S1));
  assert.equal(r.ok, true);
  assert.deepEqual([read(S1), read(S2)], ["n1", "n2"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [S1, S2]);
});

test("rm deletes all shards but keeps another quant in the same folder", () => {
  fs.writeFileSync(path.join(dir, "M-Q8_0.gguf"), "keep");
  fs.writeFileSync(lsJson, JSON.stringify([gguf(S1), gguf("M-Q8_0.gguf")]));
  const rm = path.join(root, "scripts", "remove-model.mjs");
  const dry = spawnSync(process.execPath, [rm, S1, "--dry-run"], { encoding: "utf8" });
  assert.equal(dry.status, 0);
  assert.match(dry.stderr, new RegExp(S2));
  assert.equal(fs.readdirSync(dir).length, 3);
  assert.equal(spawnSync(process.execPath, [rm, S1, "-y"]).status, 0);
  assert.deepEqual(fs.readdirSync(dir), ["M-Q8_0.gguf"]);
});
