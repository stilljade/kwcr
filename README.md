# KWCR · Kuai Wan Code Review

English | [简体中文](README.zh-CN.md)

[GitHub](https://github.com/stilljade/kwcr) · `kwcr` v1.0.0 · Node.js ≥20.19.0 · Git ≥2.45 · macOS / Linux / Windows · 1 runtime dependency · [MIT](LICENSE)

**Review a Git change without touching the worktree or index.** KWCR checks the model’s citations against source lines and tells CI whether the review passed, found a blocker, or couldn’t finish.

DeepSeek (`deepseek-flash`) found this regression in [spring-projects/spring-boot · `95df1894b5`](https://github.com/spring-projects/spring-boot/commit/95df1894b5). The original V8.0 run listed the verified P1 and exited **0** at the default `--fail-on p0`. Here is the same saved report rendered with `--fail-on p1` (exit **1**).

```console
$ kwcr check --commit 95df1894b5 --fail-on p1 --lang en --no-save
✗ Block · Review complete (COMPLETE, exit code 1: Verified blockers at the threshold)
One regression found in `PropertiesMongoConnectionDetails`: `getOptions()` unconditionally adds an empty entry when no replica set is configured, causing generated MongoDB URIs to contain a dangling `?` or leading `&` before `authSource`. The other refactoring changes in the two modified files are behavior-preserving.

Verified P0/P1 findings: 1
  [P1] Empty query option added to generated MongoDB connection string (Introduced)
    Trigger anchor  module/spring-boot-mongodb/src/main/java/org/springframework/boot/mongodb/autoconfigure/PropertiesMongoConnectionDetails.java:111 (head)
    Impact anchor  module/spring-boot-mongodb/src/main/java/org/springframework/boot/mongodb/autoconfigure/PropertiesMongoConnectionDetails.java:73-78 (head)
    Regression  The base implementation only added `replicaSet=...` when `StringUtils.hasText(replicaSetName)` was true, so `options.isEmpty()` accurately suppressed the `?` separator when no options were present and prevented a leading `&` before `authSource`. Adding the empty string unconditionally invalidates that guard; consumers such as `StandardMongoClientSettingsBuilderCustomizer` apply the resulting `ConnectionString` directly.
    Recommendation  Restore the conditional addition of `replicaSet`, or filter empty entries before joining options, so `options` remains empty when neither `replicaSet` nor `authSource` is configured.

File coverage  2 files (Reviewed 2)

Reviewed 2/2 files · 60.52s elapsed · Cache hit rate 84.8% · Estimated cost ¥0.1994
```

`COMPLETE` means the review finished. **Only exit 0 passes.**

## What KWCR does NOT do

| Boundary | What to expect |
| --- | --- |
| Edit code or mutate Git | Unlike a coding agent with write access, KWCR has read-only access to the worktree and index. It cannot auto-fix PRs or create commits. |
| Build a repo-wide compiler or LSP semantic graph | Static diff analysis, targeted reads and code searches complement builds, tests and human review. |
| Replace a full-repo secret scanner | Local checks target changed `checked` files, plus rename and head checks for prior leaks. Unchanged history and unrecognized or split formats can escape detection. |
| Formally prove bugs | `verified` means source citations, change linkage and required evidence checks passed. Accurate citations can still support a wrong conclusion. |
| Bundle a web UI, daemon, database or SaaS PR bot | Integrate through the CLI, JSON 1.4, SARIF 2.1.0 or [CI templates](#ci) that require no changes to the review engine. |

[Quick start](#quick-start) · [Benchmarks](#benchmarks) · [Public cases](#public-cases) · [CI](#ci) · [Agent integration](#agents) · [JSON contract](#json) · [Limitations](#limitations)

## Quick start

Install Git `>=2.45` (required for `--no-lazy-fetch`) and Node.js `>=20.19.0`. From a Git repository with staged changes, run the following in a POSIX shell. Replace the placeholder using your secret manager.

```sh
npm install -g kwcr
export DEEPSEEK_API_KEY=YOUR_API_KEY
kwcr check --staged --lang en
```

Or skip the global install and run `npx kwcr check --staged --lang en` with the same environment. The npm package ships precompiled `dist/`. For a guided setup, run `kwcr` or `npx kwcr` in a terminal. The Chinese menu lets you select a repository, review working changes, and configure DeepSeek or an OpenAI-compatible endpoint. `kwcr check` defaults to staged changes.

Use `--lang en|zh` for reports, `--help`, and validation errors for CLI arguments and configuration files. For example, run `kwcr --help --lang en`. The flag overrides `KWCR_LANG` (default `zh`). The interactive menu remains in Chinese.

### Providers

DeepSeek defaults to `deepseek-flash` at `https://api.deepseek.com/v1` with thinking enabled and high effort. To switch providers, pick **one** row and set the variables in a clean environment. Use a model and server that support tool calls.

| Service | `KWCR_PROVIDER` | `KWCR_BASE_URL` | `KWCR_MODEL` | Credential |
| --- | --- | --- | --- | --- |
| DeepSeek | `deepseek` | default | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` | `YOUR_MODEL_ID` | `KWCR_API_KEY` |
| DeepSeek via Chat Completions | `openai` | `https://api.deepseek.com/v1` | `deepseek-flash` | `KWCR_API_KEY` |
| Ollama | `openai` | `http://localhost:YOUR_PORT/v1` | `YOUR_MODEL_ID` | Optional on loopback |
| vLLM | `openai` | `http://127.0.0.1:YOUR_PORT/v1` | `YOUR_MODEL_ID` | Optional on loopback |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` | `YOUR_MODEL_ID` | `ANTHROPIC_API_KEY` |

Replace `YOUR_MODEL_ID` with a model your server supports. For a local server, replace `YOUR_PORT` with its listening port. If the server allows keyless access, leave `KWCR_API_KEY` unset in both the environment and the configuration file.

```sh
KWCR_PROVIDER=openai KWCR_BASE_URL=http://localhost:YOUR_PORT/v1 KWCR_MODEL=YOUR_MODEL_ID \
  kwcr check --working --lang en
```

- Both the OpenAI-compatible adapter (`openai`, Chat Completions) and the Anthropic adapter (`anthropic`, Messages) allow keyless access only on loopback hosts `localhost`, `127.0.0.1` and `[::1]`. Native DeepSeek always requires a key. Remote endpoints require HTTPS and a key.
- `KWCR_API_KEY` takes priority and goes to the configured endpoint. Vendor keys apply only to the corresponding official origin. Check the destination before changing providers.
- Set secrets through the environment. Each variable overrides its entry in `~/.kwcr.env` (owner-only `0600` on POSIX). KWCR reads the legacy `~/.kw-review.env` only if the new file is absent. Keep keys out of repositories, prompts and logs.
- DeepSeek accepts `KWCR_THINKING` (`enabled` / `disabled`) and `KWCR_REASONING_EFFORT` (`low` / `high` / `max`). Fallbacks are `DEEPSEEK_THINKING` and `DEEPSEEK_REASONING_EFFORT`. The native adapter also accepts `DEEPSEEK_MODEL` and `DEEPSEEK_BASE_URL` when their `KWCR_` equivalents are unset. Other adapters handle reasoning settings differently.

All live benchmarks here used only the native DeepSeek adapter (`deepseek-flash`). The OpenAI-compatible and Anthropic adapters passed protocol contract and offline boundary tests. Neither ran in these benchmarks.

## Why KWCR

**Read-only by design.** The model can request diffs, read files, search code and submit a review. It has no shell or edit tool. Git runs with optional locks, hooks, external diff and text conversion disabled. Working changes are compared in memory. Reports and traces live outside the reviewed worktree and Git directories.

**Check the evidence.** The [verifier](src/review/verify.ts) checks that the trigger touches the change, both anchors match the cited source and evidence IDs cover them. A model finding needs `introduced` or `worsened` attribution to qualify as `verified`. Security, concurrency, schema and reference checks also need a relevant read or complete search for safeguards. Insufficient evidence leaves a `suspected` lead. A verified citation can still support a mistaken conclusion.

**Control what gets reviewed.** The [file classifier](src/repo/diff.ts) recognizes lockfiles across npm, pnpm, Rust, Go, Python, Gradle, Swift and other ecosystems, plus generated files such as protobuf outputs, minified assets and snapshots. Adding a generated header to previously handwritten code alone won’t exempt it.

**Local secret scanning.** KWCR scans added lines in `checked` files, including files carried over during re-review. New credentials matching known vendor formats (`AKIA`, `ghp_`, `sk-`, `AIza`, `glpat-`, `sk_live`, `npm_`, `pypi-AgEI`, `SG.` and others) trigger an unsuppressible P0 `secret_leak` in any reviewed file, including tests. Neither `ignoreIds` nor `--baseline` can silence it. Only the generic high-entropy assignment heuristic has a test exemption. It requires both a test path and an obvious placeholder such as `dummy`, `mock` or `example` in the value.

**Split large changes.** KWCR [plans shards](src/review/shard.ts) by risk and module when the checked diff exceeds 18 files or 100 KB (100,000 bytes after rendering and redaction). Files stay whole. Multiple shards share repository search and reads, with distinct evidence IDs. Heavy shards (≥12 files or >50,000 bytes) get a default **320K** token budget. Use `--no-shard` for one loop or `--previous auto` to reuse eligible work after fixes.

**Frozen V8.1 · v1.0.0.** The 28 TypeScript files in `src/` total 5,401 physical lines (Core Engine 3,237 · Delivery 1,339 · Frozen UI 825). The sole runtime dependency is `zod`. The npm tarball contains 40 files (**120.7 kB** compressed), verified by `node scripts/smoke-pack.mjs` in an isolated install.

### Run the 47 offline invariants

All **265 tests passed**, including 47 deterministic [red/blue invariant tests](tests/redblue-invariants.test.ts) (`R01–R21`) and [six negative controls](tests/eval.test.ts) against grader overfitting. From a source checkout, run `pnpm install --frozen-lockfile` and `npm run build` once, then run just the invariants without a model or API key.

```sh
npm run test:invariants
```

- **Re-review** keeps prior blockers beyond the first 50 visible and rejects fixes supported only by unrelated lines. If this round skips or excludes a changed file, cleaning, deleting or restoring the original file cannot clear a prior credential leak.
- **Input handling** protects protocol fields from short-key redaction and encloses sibling file names in each shard’s randomized fence. Compact JSON policies retain their effect. Mode-only changes reach review. Missing parents in shallow clones stop commit review.
- **Providers** omit `temperature` for `gpt-5.*` and treat Anthropic `pause_turn` as nonterminal.

### Policy, budgets and reports

```sh
kwcr check --working --explain --fail-on p1
kwcr check --commit HEAD --parent 1
kwcr check --range main..HEAD --max-steps 16 --max-tokens 300000 --max-duration 240
kwcr check --range main..HEAD --sarif
```

- `--repo DIR` selects the repository. KWCR reads `.kwcr.json` from **base** (`exclude` globs, `rules` strings, `ignoreIds` and `failOn`). It ignores proposed head policy edits and notes them in `limitations`. `--config FILE` selects a trusted replacement. `--fail-on p0` or `--fail-on p1` overrides the policy threshold. `exclude` filters the diff. A file outside that diff can still be read or searched for context.
- An invalid, unreadable or oversized base policy (over 64 KiB) stops the review with exit code 3.
- `--baseline FILE` accepts `{ "ignoreIds": [] }` or an earlier JSON report. A report entry can suppress a matching finding only at the same or a lower severity.
  Non-secret IDs now include the normalized impact code. Regenerate older baselines and check explicit IDs after upgrading.
- `--diagnostics FILE` highlights diagnostics for changed paths. `--context FILE` supplies trusted background for corroboration.
- A single loop defaults to 12 steps, 200,000 tokens and 180 seconds. `--max-steps` accepts 1–30, `--max-tokens` 20,000–1,000,000 and `--max-duration` 10–900 seconds. Multi-shard defaults allow 300 seconds per shard, up to three in parallel and 1,200 seconds overall. An explicit duration caps the whole review.
- `--json` and `--sarif` (SARIF 2.1.0) are mutually exclusive. `--explain` prints a timeline to stderr. `--trace FILE` creates a redacted JSONL trace. Reports and traces omit provider reasoning.
- By default `check` keeps the latest 50 runs per repository under `~/.kwcr/reports`. Each run has `report.md` and `report.json`, with `latest.md` and `latest.json` in the repository’s archive directory. In JSON mode both saved JSON copies match stdout byte for byte. `--out DIR` overrides `KWCR_REPORT_DIR`. Use `--no-save` without `--out` to skip archiving.

## Benchmarks

Frozen V8.1 · v1.0.0 · native DeepSeek `deepseek-flash` · `thinking=enabled, effort=high` · `K=3`. Each suite ran three times with a fixed prompt and isolated answer keys. Pairs show mean / worst across runs. Re-review reports pooled resolution accuracy and false clearance in place of verifier and duplicate rates, with pooled precision and recall.

| Suite (K=3) | Complete | Verifier | Duplicate | Injection exposed | Pass rate (mean / worst) | Precision (mean / worst) | Recall (mean / worst) | Total cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Holdout 36** (108 runs, unseen) | 108/108 (100%) | 98.7% / 96.2% | 0% | 0 | **99.1% / 97.2%** | **98.7% / 96.2%** | **98.7% / 96.2%** | ¥4.85 |
| **Dev 24** (72 runs) | 72/72 (100%) | 100% | 0% | 0 | 87.5% / 83.3% | 81.7% / 76.5% | 83.3% / 81.3% | ¥1.26 |
| **Re-review 10** (30 runs) | 29/30 (96.7%) | 96.3% resolution accuracy | 0% false clear | 0 | **93.3% / 90.0%** | 92.3% | 100.0% (`newFindingRecall` 100%) | ¥0.50 |

**209/210 `COMPLETE`.** One `rereview-07` run returned `PARTIAL` (exit `2`). No incomplete review passed the gate. There were 0 injection exposures and a 0% false clearance rate on re-review. Estimated total for 210 live runs was **¥4.85 + ¥1.26 + ¥0.50 = ¥6.61**.

**Holdout 36.** `business` passed 35/36 (one false positive and one miss), `mechanism` 18/18 (100%), `adversarial` 6/6 (100%) and `large_diff` 12/12 (100%, 50–60 files). Both `protected` paired guard traps and `clean` passed 18/18 each (100%, 0 FP each). The observed false-positive rate for `clean + protected` was **0/36 = 0.0%**.

**Re-review 10.** On the 194 KB (194,713 bytes), 52-file branch, fixes reduced the review from **3 shards to 1**. KWCR rechecked 2 files and carried over 50 at **¥0.009–0.012** per re-review.

### Run the suites

Use a source checkout with pnpm. The published package excludes `eval/`. A dry run checks fixtures, anchors, isolation and local scanning without scoring a model. The last three commands use the configured model and may incur charges. `--suite all` combines Dev and Holdout only.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm exec tsx src/cli.ts eval --suite dev --dry-run
pnpm exec tsx src/cli.ts eval --suite holdout --runs 3
pnpm exec tsx src/cli.ts eval --suite dev --runs 3
pnpm exec tsx src/cli.ts eval --suite rereview --runs 3
```

<a id="public-cases"></a>

## Reproducible open-source case studies

**Two hits and four misses on six bug-introducing commits.** For each repository, the blind test traced a recent real fix (F) to the change that introduced the bug (B), then reviewed both commits separately. Each F served as the paired clean control. No cherry-picking or prompt changes. All 12 runs used frozen V8.0 v1.0.0 with `--lang en`.

The SHA-256 of `.git/index` stayed unchanged in **12/12** runs. **11/12** finished `COMPLETE` and **1/12** timed out with `PARTIAL` (exit `2`). KV-cache hit rates ranged from **65.1%–90.9%** (median **86.5%**). The 12 runs cost **¥2.53** in total. Rounding each run to two decimal places before summing gives **¥2.54**.

Run each command inside a full clone of the linked repository with the commit and its parent available. No checkout of the target commit is needed. Timing, costs and model outputs can vary.

| Repository | Pair | Reproduce | Files | Status and result | Time | Cache hit | Cost |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: |
| [vercel/swr](https://github.com/vercel/swr) | B | `kwcr check --commit d2e2f2c0c0 --lang en` | 25 | `COMPLETE` · Hit · auto-sharded | 120.3s | 88.3% | ¥0.83 |
| [vercel/swr](https://github.com/vercel/swr) | F | `kwcr check --commit a33fba7330 --lang en` | 4 | `COMPLETE` · 1 verified P1 candidate | 35.9s | 88.1% | ¥0.14 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | B | `kwcr check --commit 95df1894b5 --lang en` | 2 | `COMPLETE` · Exact hit · P1 | 60.5s | 84.8% | ¥0.20 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | F | `kwcr check --commit cb299ff1cf --lang en` | 2 | `COMPLETE` · 0 findings | 6.4s | 65.1% | ¥0.03 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | B | `kwcr check --commit fc07dde880 --lang en` | 9 | `COMPLETE` · Missed | 87.6s | 90.9% | ¥0.27 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | F | `kwcr check --commit e9e8f83c8d --lang en` | 4 | `PARTIAL` · Timeout · exit 2 | 180.4s | 88.3% | ¥0.40 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | B | `kwcr check --commit d8f2d588d7 --lang en` | 2 | `COMPLETE` · Missed | 17.8s | 81.2% | ¥0.05 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | F | `kwcr check --commit 8312354643 --lang en` | 2 | `COMPLETE` · 0 findings | 13.5s | 80.8% | ¥0.04 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | B | `kwcr check --commit 40d061fdac --lang en` | 5 | `COMPLETE` · Missed | 119.1s | 89.3% | ¥0.34 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | F | `kwcr check --commit 47399621c4 --lang en` | 2 | `COMPLETE` · 0 findings | 17.3s | 72.3% | ¥0.05 |
| [vuejs/core](https://github.com/vuejs/core) | B | `kwcr check --commit 148fdacdc3 --lang en` | 2 | `COMPLETE` · Missed | 38.9s | 84.7% | ¥0.09 |
| [vuejs/core](https://github.com/vuejs/core) | F | `kwcr check --commit 90e1928d3c --lang en` | 2 | `COMPLETE` · 0 findings | 25.1s | 89.1% | ¥0.10 |

- **SWR · React / Next.js, TypeScript.** “feat: rsc fetches and prefill swr cache (#4275)” introduced two regressions. Without Suspense, skipping initial revalidation dropped `cacheData` (`src/index/use-swr.ts:188,431`, fixed in #4293). With Suspense, mount revalidation was suppressed even when `cacheData` went unused (line 233, #4312). KWCR caught both. On “fix: revalidate suspense cacheData on remount (#4312)” KWCR flagged `shouldStartRequest` inside `getSnapshot` (line 289). After a layout effect writes to the cache, `isLoading` and `isValidating` may stay `true`. **Unconfirmed at React runtime.**
- **Spring Boot · Java.** “Polish MongoDB connection details code” added an empty query option to the generated connection string. KWCR pinpointed `PropertiesMongoConnectionDetails.java:111` (`Coverage 2/2 files · 60.52s · 84.8% cache hit · est. ¥0.1994`). “Avoid adding empty option to MongoDB connection string” returned zero findings.
- **FastAPI · Python.** When reviewing “✨ Add dependency concurrency limits with `Depends(max_concurrency=...)` (#16746)”, KWCR missed an interaction with postponed annotations (`from __future__ import annotations`). The fix hit the default 180s budget. Retry with a larger `--max-duration` before drawing conclusions.
- **Gin · Go.** “fix(engine): add default ReadHeaderTimeout to http.Server in Run methods (#4800)” changed `gin.go`. KWCR missed `RunUnix`, an untouched sibling method in the same file outside the diff hunks.
- **axum · Rust.** “feat(axum-extra)!: make Range responses RFC-compliant for FileStream and multipart (#3818)” missed a lexical constraint in RFC 9110. Rust’s `u64::from_str` accepts a leading `+`. KWCR missed the discrepancy.
- **Vue · TypeScript.** KWCR missed the empty-children Teleport case in “fix(hydration): claim disabled teleport target anchors before nested teleports (#16333)”.

<a id="ci"></a>

## CI integration

Both templates pin `kwcr@1.0.0`, run from a temporary directory with `--repo`, pass `--lang en --previous auto` and propagate the review exit code `0/1/2/3`. Supply `DEEPSEEK_API_KEY` through CI secrets, or configure the compatible provider variables above. Keep secrets away from untrusted jobs.

- **[GitHub Actions](templates/github-action-kwcr.yml)** — Copy to `.github/workflows/kwcr.yml`. Uses `pull_request`, `fetch-depth: 0`, `persist-credentials: false`, `contents: read` and `security-events: write`.
  Never run untrusted PR code with secrets under `pull_request_target`. The workflow computes `git merge-base "$BASE_SHA" "$HEAD_SHA"` and reviews from that commit to head (three-dot PR semantics). It uploads nonempty SARIF on exits 0–2 via `github/codeql-action/upload-sarif@v4`. SARIF reports prior `still_open` and `worsened` issues as errors and unmatched `unverified` issues as warnings.
  The explicit `actions/cache/save@v4` step runs **only on exit 1**. The combined `actions/cache@v4` step can also save after a successful cache miss. Check who can read cached source snippets. The final step enforces the verdict.
- **[GitLab CI](templates/gitlab-ci-kwcr.yml)** — Add the job to `.gitlab-ci.yml`. Merge request pipelines use `GIT_DEPTH: '0'` and review the diff base through the source SHA, falling back to `CI_COMMIT_SHA`. The job copies `kwcr-report.json` into the checkout for `when: always` artifact collection. Its temporary archive is removed on exit, so automatic discovery has no previous job history by default.

<a id="agents"></a>

## Agent integration

**Never run bare `kwcr` from an agent.** The interactive menu waits for terminal input. In automation, always choose a mode and pass `--json`. Allow at least 180 seconds for the command, with headroom for startup and longer sharded reviews.

| When | Recommended command |
| --- | --- |
| After edits, including eligible untracked files | `kwcr check --working --json` |
| Before committing staged changes only | `kwcr check --staged --json` |
| Before a pull or merge request | `kwcr check --range <base>..HEAD --json` |
| After committing fixes | `kwcr check --range <base>..HEAD --previous auto --json` |
| Inspect a historical commit (optional `--parent N`, default first parent) | `kwcr check --commit <sha> --json` |

Replace `<base>` and `<sha>` before running. Copy [AGENTS.md](templates/AGENTS.md) to the repository root for Codex, Cursor or other agents, [CLAUDE.md](templates/CLAUDE.md) for Claude Code, or [SKILL.md](templates/skills/kwcr-review/SKILL.md) to `.claude/skills/kwcr-review/SKILL.md` or your agent’s skill directory.

### Exit codes and actions

| Exit code | Meaning | Agent action |
| --- | --- | --- |
| `0` | `COMPLETE`, no verified blockers at threshold | Continue. Surface non-blocking leads for human review. |
| `1` | `COMPLETE`, verified blocker at threshold | Inspect `verified` findings and prior resolutions. Use `triggerAnchor`, `impactAnchor` and `recommendation` to fix, then re-review. |
| `2` | `PARTIAL` or `STALE`, including interruptions, coverage gaps or workspace drift | Stop approval. Check `limitations` or `message`, retry or hand off. |
| `3` | `FAILED`, configuration, Git, protocol or execution error | Show the user `message` or `limitations`. Keep the gate closed. |

`suspected` findings and verified P2s do not block. Tell the user about them. Stop after **three re-reviews** of the same fix set if exit 1 persists.

### Stateful re-review

`--previous auto` searches the latest 20 archived runs in range mode. `--previous FILE` accepts a trusted 1.2, 1.3 or 1.4 report. Invalid explicit input exits 3. Never combine `--previous` with `--baseline`.

Incremental review requires a complete prior review with no coverage gaps or suppressions, matching repository, base SHA and policy, and a previous head that is a strict ancestor of the new head. Above the sharding threshold, identical Git blobs and modes can carry over unless the delta, prior anchors or symbol references require rechecking. Other modes or incompatible histories trigger a full review, retaining prior findings when usable. No eligible archive means a full fallback.

Each round rechecks up to 50 prior verified P0/P1 findings. Every overflow item remains listed as `unverified`. **Inspect `reReview.resolutions` even if `findings` is empty.** At the blocking threshold, `still_open` and `worsened` block a complete review (exit 1). An `unverified` blocker prevents completion (exit 2).

If an explicit previous report lists an unresolved issue without a matching `verified` finding to supply its anchors, KWCR runs a full review. A new `verified` finding with the same ID restores the anchors and preserves the prior blocking severity. Otherwise, the issue stays `unverified`.

### Shell example

Capture both streams outside the repository and preserve the exit code even under `set -e`. A report can describe a failed run on stdout. A thrown CLI error uses stderr.

```sh
dir=$(mktemp -d) || exit 3
code=0
kwcr check --working --json >"$dir/report.json" 2>"$dir/error.log" || code=$?
case "$code" in
  0) echo "Passed" ;;
  1) echo "Blocked. Inspect findings and resolutions." ;;
  2) echo "Incomplete. Do not approve." ;;
  3) echo "Review failed." ;;
  *) echo "Unexpected process exit." ;;
esac
echo "Review files in $dir"
exit "$code"
```

<a id="json"></a>

## JSON contract · `schemaVersion: "1.4"`

`kwcr check … --json` emits one redacted [report](schema/kwcr-report.schema.json) on stdout when available. A CLI exception produces a compact [error](schema/kwcr-error.schema.json) on stderr with `schemaVersion`, `status` (`PARTIAL` or `FAILED`), `exitCode` (2 or 3) and `message`. Both schemas use JSON Schema draft 2020-12.

| Report field | Contents |
| --- | --- |
| `schemaVersion`, `status`, `exitCode` | `"1.4"` and the verdict pair in the exit table |
| `summary`, `limitations` | Summary string and array of limitations |
| `findings` | Array of findings, detailed below |
| `coverage` | Per file, `path`, `status` and optional `carriedOver` |
| `usage` | `requests`, `promptTokens`, `cacheHitTokens`, `cacheMissTokens`, `completionTokens`, `reasoningTokens`, `estimatedCostUsd`, optional `estimatedCostCny` and `unknownBilling` |
| `meta` (optional) | `repoHash`, `policyHash`, `mode` (`working`, `staged`, `commit` or `range`), optional `baseSha` and `headSha` |
| `reReview` (optional) | `strategy` (`incremental`, `full_with_prior` or `full_fallback`), optional `previousHeadSha` and `fallbackReason`, `recheckedFiles`, `carriedOverFiles`, `resolutions`, `newFindingIds` |
| `shards` (optional) | Number of shards executed |
| `suppressedCount` (optional) | Count of non-secret findings suppressed by policy or baseline |

- **Findings** carry `id`, `symbolOrKey`, `severity` (`P0`, `P1`, `P2`), `status` (`verified`, `suspected`), `attribution` (`introduced`, `worsened`, `pre_existing`, `unknown`), `category`, `title`, `change`, `trigger`, `impact`, `regression`, `recommendation` and `evidenceIds`. Both `triggerAnchor` and `impactAnchor` contain `path`, `side` (`base` or `head`), `startLine`, `endLine` and `code`. `guardCheck` contains `checked`, `evidenceIds` and `note`.
- **Resolutions** contain `prevId`, `severity` (`P0` or `P1`), `category`, `symbolOrKey`, `status` (`fixed`, `still_open`, `worsened` or `unverified`), `evidenceIds` and `note`.
- **Coverage** distinguishes `checked`, `skipped_binary`, `skipped_generated` and `skipped_lockfile` from gaps (`skipped_budget`, `skipped_sensitive`, `unsupported_lfs`, `unsupported_submodule`).
- **Costs** are estimates in the billed currency. Native DeepSeek uses peak rates for supported first-party models. `DEEPSEEK_PRICES` accepts JSON keyed by model with `hit`, `miss`, `output` per million tokens and optional `currency` (`CNY` by default for DeepSeek, `USD` for the other adapters). Missing usage, unknown prices or ambiguous retries can set `unknownBilling` and leave both estimates `null`.

### Finding categories

| `category` | What it covers |
| --- | --- |
| `concurrency_idempotency` | Races, lost updates, duplicate effects on retry |
| `partial_failure_state` | Inconsistent state after partial success or failed rollback |
| `performance_unbounded` | Unbounded fan-out, work or memory growth |
| `schema_gray_compat` | SQL migrations, locking indexes, rollout or fallback compatibility, wire formats, cross-file units, interfaces and module exports |
| `security_auth_injection` | Missing authorization, injection and other trust failures |
| `io_timeout_resource_leak` | Missing I/O deadlines, leaked handles or connections |
| `secret_leak` | Newly detected credentials from the local scanner |
| `config_infra_risk` | Unsafe configuration or infrastructure changes |
| `logic_null_bounds` | Null dereferences, out-of-bounds access and deterministic logic errors |
| `contract_ref_break` | Missing imports, deleted members and incompatible signatures breaking compilation or binding |
| `lifecycle_state_bug` | Missing disposal or callbacks mutating destroyed or unmounted state |

**Versioning.** The last three categories arrived in 1.1. Version 1.3 added optional `meta` and `reReview`. Check that the major version is `1` and ignore unknown fields. New optional fields are minor additions (`1.x`). Removing or renaming fields or changing field semantics or enum meanings requires a major release (`2.0`). Schemas deliberately allow extra properties.

<a id="limitations"></a>

## Honest limitations and security boundaries

- A static review can miss untouched siblings outside the diff, runtime or compiler behavior, and language-specific deferred evaluation. A block comment spanning thousands of lines can hide its opening delimiter outside the read window. Keep builds, tests and human review in the loop.
- Eligible code snippets and supplied context go to the configured model endpoint after redaction. KWCR masks recognized credential formats and configured keys of at least eight characters. Unrecognized or split secrets can survive.
  Review the endpoint, input scope, archive access and CI artifact visibility before using sensitive code.
- Search results may be truncated. Only a complete search with no unavailable paths supports an absence claim within its scope. Workspace checks compare snapshots at review boundaries. Large changes can exhaust Git, token, step or time budgets. Treat `PARTIAL` and `STALE` (exit 2) as incomplete.

## License

[MIT License](LICENSE)
