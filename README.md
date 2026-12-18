# lms-helper

Small, zero-dependency CLI helpers for managing **LM Studio** models — as the `lms-helper`
command (see Install) or as pnpm scripts (see Commands).

The `lms` CLI has no delete command (feature request
[lms#579](https://github.com/lmstudio-ai/lms/issues/579), implementation PR
[lms#580](https://github.com/lmstudio-ai/lms/pull/580) — still open), and `lms get`
**skips a model that is already downloaded** even when the upstream repo has newer
files — tracked upstream (not in `lms` itself, but in the shared app/backend tracker) as
[lmstudio-bug-tracker#2121](https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/2121)
("downloaded model is out of date / has been replaced upstream") and
[#835](https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/835)
("no option to download the newer version"), both still open. These scripts fill both
gaps until `lms remove`/an update path ships upstream.

They talk only to the `lms` CLI (`lms ls/ps --json`, `lms get`, `lms unload`) plus the
filesystem — no extra dependencies.

## Install

```bash
./install.sh                  # symlinks bin/lms-helper.mjs onto ~/bin as `lms-helper`
./install.sh /usr/local/bin   # or any other directory already on $PATH
```

If the install directory isn't on `$PATH` yet, it prints a ready-to-run command that
appends the right `export PATH=...` line to your shell profile (`~/.zshrc`/`~/.bashrc`,
picked from `$SHELL`) and reloads it in one go — no separate "now restart your shell"
step.

Then:

```bash
lms-helper ls
lms-helper outdated --all -y
lms-helper rm gemma-4-26b-a4b-it@q4_k_m
lms-helper redownload gemma-4-26b-a4b-it@q4_k_m -y --unload
```

No pnpm, npm, or corepack involved — just Node 18+. The symlink resolves to this repo's
real path, so `lms-helper` works from any directory once it's on `$PATH`.

Each command's `--help` output and follow-up hints (e.g. `model:outdated`'s "update all"
tip) auto-detect which way you're running it and adapt accordingly — `lms-helper <cmd>`
examples once installed, `pnpm model:<cmd>` otherwise — so what you see is always
something you can actually copy-paste.

Skipping the install works too — call the scripts directly:

```bash
node scripts/list-models.mjs
node scripts/outdated-models.mjs --all -y
```

(This is also the fallback if pnpm/corepack isn't cooperating — e.g. an older corepack
that doesn't read `devEngines` yet.)

## Commands

Each `lms-helper <name>` above is a thin wrapper around one of these — use them directly
if you're already working inside this repo with pnpm:

```bash
pnpm model:ls                       # list models downloaded on THIS machine (size + path)
pnpm model:outdated                 # list models whose upstream HF repo has newer files
pnpm model:rm [modelKey]            # delete a downloaded model from disk
pnpm model:redownload [modelKey]    # delete + re-download (force-update to the latest upstream files)
```

### `model:ls`

Besides size + on-disk path, `model:ls` checks every GGUF vision model (`vision: true`
in `lms ls --json`) for a usable `mmproj` projector file next to it:

```text
  gemma-4-e4b-it Q4_K_XL  7.04 GB  unsloth/gemma-4-E4B-it-GGUF/gemma-4-E4B-it-UD-Q4_K_XL.gguf
  gemma-4-26b-a4b-it Q4_K_M  16.87 GB  unsloth/gemma-4-26B-A4B-it-GGUF/gemma-4-26B-A4B-it-UD-Q4_K_M.gguf
    ⚠ vision model, mmproj is 0 bytes — won't load ("Failed to load CLIP model")
```

LM Studio pairs a vision model with its `mmproj` file by filename, not content, so a
transfer that leaves a 0-byte or missing mmproj still shows up as a normal vision model —
the failure ("Failed to load CLIP model from ...") only surfaces when you actually load
it. This check reads the real file on disk (not LM Studio's cached model size, which sums
whatever it indexed and won't reflect a file that changed since), so it catches the
problem at listing time and exits non-zero if any vision model is affected — usable as a
deploy-verification gate (`pnpm model:ls || alert`). GGUF only; MLX/safetensors vision
models bundle the vision tower differently and aren't covered.

If this fires, don't just drop a fixed file in place — LM Studio doesn't re-scan a model
directory once it's indexed. Use `model:rm` then re-fetch/re-transfer so LM Studio
indexes the corrected files from scratch.

⚠ **Known blind spot**: this only catches a 0-byte/corrupt mmproj. `vision: true` turns out
to be *derived* from mmproj's current presence, not read from the base GGUF's own
architecture — deleting the mmproj file entirely flips `vision` back to `false`, so the
model silently drops out of this check too. `model:outdated` doesn't have this problem — it
cross-checks against the upstream repo's actual file listing instead, see below.

### `model:outdated`

Compares each downloaded model's Hugging Face repo `lastModified` against the local
file's mtime; a newer HF timestamp means the upstream repo changed after you downloaded
(re-quantized weights, chat template, or tokenizer) — updates `lms get` won't pull on its
own. Pair it with `model:redownload` to actually update.

```bash
pnpm model:outdated              # only models with an update available (or a ⚠ vision issue)
pnpm model:outdated -v           # every model, grouped by status (⬆ update / ✓ up-to-date / ? unknown)
pnpm model:outdated -i           # interactive: pick outdated models and re-download them
pnpm model:outdated --all        # re-download every outdated model, no picker
pnpm model:outdated --all -y     # same, fully unattended (skips the confirmation too)
pnpm model:outdated --json       # machine-readable (same filter; add -v for every model)
```

The top of the output shows whether a Hugging Face token is in effect, where it came from,
and whether HF accepted it — so it's obvious which download route `-i`/`--all` will take:

```text
HF_TOKEN: ✓ applied (from .env, user: you) — downloads go direct from Hugging Face
HF_TOKEN: ✗ rejected by Hugging Face (HTTP 401, from shell env) — downloads use `lms get`
HF_TOKEN: – not set — gated repos show as unknown; downloads use `lms get`
```

**Interactive update (`-i`)** lists the models with an update as an arrow-key checkbox
list — **↑/↓** to move, **space** to toggle, **a** to toggle all, **s** to cycle sort
(update date / name / size / local age), **r** to reverse, **enter** to confirm, **esc**
to cancel — then deletes and re-downloads each selected model, unloading any that are
loaded and fetching the same quant non-interactively. Add `-y` to skip the final
confirmation. (Sorting survives selection; when stdin isn't a TTY it falls back to numbered
input.) The `rm` / `redownload` model pickers offer the same UI, sortable by name / size.

**Batch update (`--all`)** skips the picker and re-downloads every model with an update —
same delete-then-fetch behavior as selecting all in `-i`. Combine with `-y` for a fully
unattended run (e.g. cron).

```text
  ⬆ update      gemma-4-26b-a4b-it@q4_k_m Q4_K_M   local 2026-04-10 → HF 2026-07-17
  ⬆ update      qwen3.8-27b@4bit 4bit   local 2026-07-02 → HF 2026-07-15

2 update(s) available · 27 up-to-date · 1 unknown
28 not shown — list everything with lms-helper outdated -v
```

The check is repo-level (any file change bumps `lastModified`). **Hub-aliased** models
(e.g. `google/gemma-4-31b-qat` → `lmstudio-community/gemma-4-31B-it-QAT-GGUF`) and **bundled**
models are resolved to their real underlying repo via LM Studio's model-index cache. What
still shows `unknown`: models you imported/created locally (no HF repo — e.g. a self-converted
MLX), and — without a token — gated repos.

**Vision check (ground-truth version of `model:ls`'s)**: for each GGUF model, the repo's
file listing (already fetched for the freshness check, no extra request) is checked for an
`mmproj` file. If the upstream repo ships one but the local copy is missing or 0 bytes,
that's flagged the same way `model:ls` does:

```text
  ✓ up-to-date  gemma-4-e4b-it Q4_K_XL   local 2026-07-21 → HF 2026-07-17
    ⚠ vision model, no mmproj file found — won't load ("Failed to load CLIP model")

1 vision model(s) missing a usable mmproj file (upstream repo ships one — see ⚠ above).
```

Unlike `model:ls`, this doesn't depend on LM Studio's local `vision` flag, so it also
catches an mmproj deleted entirely (not just corrupted) — at the cost of needing network
access. Affected models are always listed (even when otherwise up-to-date), and the command
exits non-zero, so it's usable as the same kind of deploy-verification gate
(`pnpm model:outdated || alert`). GGUF only.

Set a Hugging Face read token to check gated repos — either export it, or drop it in a
`.env` (auto-loaded, gitignored):

```bash
# option A — shell
export HF_TOKEN=hf_xxx        # a read token from https://huggingface.co/settings/tokens

# option B — .env (auto-loaded on every run)
cp .env.example .env          # then set HF_TOKEN=hf_xxx inside

pnpm model:outdated
```

Omit `modelKey` to pick interactively. Get a model's key from `pnpm model:ls` or `lms ls`.

### Examples

```bash
pnpm model:rm gemma-4-26b-a4b-it@q4_k_m           # confirm, then delete
pnpm model:rm gemma-4-26b-a4b-it@q4_k_m --dry-run # show what would be deleted
pnpm model:rm gemma-4-26b-a4b-it@q4_k_m -y --unload

pnpm model:redownload gemma-4-26b-a4b-it@q4_k_m   # delete, then interactive re-get (pick same quant)
pnpm model:redownload gemma-4-26b-a4b-it@q4_k_m -y --unload   # unattended, same quant
```

> If a flag isn't forwarded, put it after `--`: `pnpm model:rm -- gemma-4-... -y`.

## Options

| Flag | `rm` | `redownload` | Meaning |
| --- | :-: | :-: | --- |
| `-y`, `--yes` | ✓ | ✓ | Skip confirmation. For `redownload`, also try a non-interactive same-quant fetch. |
| `--unload` | ✓ | ✓ | Unload the model first if it is currently loaded. |
| `--dry-run` | ✓ | | Show what would be deleted, without deleting. |
| `--keep-partials` | | ✓ | Don't clean leftover download partials before re-fetching. |
| `--via-lms` | | ✓ | Force the `lms get` download path even when `$HF_TOKEN` is set. |
| `-h`, `--help` | ✓ | ✓ | Show help. |

## Safety model (ported from lms PR #580)

- **Local only** — operates on models stored on this machine (`deviceIdentifier === null`);
  remote LM Link peers are never touched.
- **Containment check** — refuses to delete anything outside the resolved models folder
  (read from `~/.lmstudio/settings.json` → `downloadsFolder`, default `~/.lmstudio/models`).
- **Loaded-model guard** — refuses to delete a model that is currently loaded (use `--unload`).
- **Confirmation** before any deletion (skip with `-y`).
- **Sweeps orphaned siblings** — a quant's folder can hold an mmproj projector or
  config.json that live next to it, not inside it; deleting just the quant would leave
  them behind (and a stale orphaned mmproj can later get silently re-paired with a fresh
  download of the same repo). If no *other* downloaded quant still shares that folder,
  the whole folder is removed instead of just the one file.
- **Split GGUFs are one model** — every `-0000N-of-0000M.gguf` shard is deleted and
  re-downloaded together.
- **Never deletes a GGUF it can't replace** — `redownload` finds the exact file(s) in the
  upstream repo first (LM Studio flattens repo subfolders, so `Q4_K_M/x.gguf` is matched by
  name) and stops without changing anything if they're missing or ambiguous.
- **Prunes** now-empty publisher/repo folders after a delete.
- **Cleans stale `downloading_*.part` files**, avoiding the "ghost resume" failure from lms#579.

## Why `redownload` replaces the old copy first

`lms get` matches by variant name and checks only whether that quant exists on disk — it
never compares the upstream Hugging Face revision. So re-running `lms get` on an updated
repo prints `Model already downloaded` and does nothing. `redownload` takes the local
variant out of the way (a GGUF is renamed to `*.lms-helper-bak` and restored if the same file
doesn't come back; an MLX directory is deleted), then re-fetches the **same** quant with
`lms get "https://huggingface.co/<publisher>/<repo>@<quant>" -y` (full HF URL — the short
`owner/repo` form stalls on LM Studio's catalog search) so a fresh copy is pulled with no
variant menu to re-pick. If that exact variant can't be found it falls back to LM Studio's
interactive `--select` picker (skipped under `-y`). It keeps sibling files (config / mmproj
/ other quants) intact. To switch to a *different* quant, use `lms get <repo>` directly —
`redownload` is for in-place same-variant updates.

### Fast path: direct-from-Hugging-Face when `$HF_TOKEN` is set

With a token set, `redownload` (and the `model:outdated -i`/`--all` re-download loop, which
shares the same code path) skips `lms get` entirely and fetches the file(s) straight from HF's
`resolve/main` endpoint instead — the `.gguf` (every shard of a split one) for GGUF models, every model file in the
repo (weights, config, tokenizer, …; README/`.gitattributes`/images are skipped) for
MLX/safetensors directory models — faster than going through LM Studio's own downloader, and
gated repos work the same way `model:outdated` already uses the token for. It downloads to a
temp file next to the target and only replaces the original once the transfer is verified
complete (byte count checked against `Content-Length`), retrying transient failures (network
errors, timeouts, 5xx) a few times before giving up; a gated repo the token can't access
(401/403) or a missing file (404) fails immediately instead of retrying. If the direct
attempt fails, it falls back to the normal `lms get` flow above automatically. Split GGUFs are
only swapped in once every shard has been verified.

Which route is used is never silent: before the confirmation, `redownload` prints a `Via:`
line (`Hugging Face direct` / `lms get (<reason>)` — no token, token rejected by HF,
`--via-lms`, …) and an `Auth:` line saying whether the token was applied and where it came
from (`.env` or the shell). The token is checked against HF once per run; a rejected token
skips the direct attempt instead of failing into the fallback. For a directory model, a
failed file makes the `lms get` fallback re-fetch the whole directory; after a successful
direct refresh, weight files the repo no longer ships (e.g. after a re-shard) are removed.

One exception: if the repo itself doesn't exist on Hugging Face at all — a self-quantized
or fine-tuned model living under a models-folder path that just happens to look like an HF
repo (`publisher/repo/file.gguf`) — it fails immediately with a message saying so and does
**not** fall back to `lms get`, since that would just hit the same nonexistent URL again.
A repo that exists but is merely gated (401/403) still falls back normally.

For a GGUF vision model this path also refreshes the upstream `mmproj` sibling (found via
the same repo file listing `model:outdated` uses), even though the plain `lms get` path
above leaves sibling files alone — so `redownload` can heal a stale or corrupted mmproj too,
not just the main weights. Pass `--via-lms` to opt back into the old `lms get`-only
behavior (siblings untouched) if you'd rather not.

LM Studio was found (empirically, replacing/adding/removing files under an already-indexed
model folder while it was running) to pick up a file swapped in place immediately, with no
need to restart it or run `lms get` afterward. If `lms ls` ever seems to be showing a stale
size for a model you just updated this way, restarting LM Studio is the fallback fix.

## Environment

- `LMS_BIN` — path to the `lms` binary (default: `~/.lmstudio/bin/lms`, else `lms` on `PATH`).
- `LMSTUDIO_HOME` — LM Studio home dir (default: `~/.lmstudio`).
- `HF_TOKEN` (or `HUGGING_FACE_HUB_TOKEN`) — Hugging Face read token, used by
  `model:outdated` to check gated repos, and by `model:redownload` (and `model:outdated
  -i`/`--all`) to re-download straight from Hugging Face instead of through `lms get` — see
  "Fast path" above. Never committed (`.env` is gitignored).
- `NO_COLOR` — disable colored output.

A `.env` file in the project root is auto-loaded on every run (see `.env.example`).
Values already set in your shell take precedence; override the path with `$DOTENV_PATH`.

Requires Node 18+ (uses `node:readline/promises`).

Run the tests with `pnpm test` (temp folder, fake `lms`, no network).
