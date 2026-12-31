# KWCR · Kuai Wan Code Review

English | [简体中文](README.zh-CN.md)

`kwcr` v1.0.0 · Node.js ≥20.19.0 · Git ≥2.45 · macOS / Linux / Windows · 1 runtime dependency · [MIT](LICENSE)

**Review a Git change without touching the worktree or index.** KWCR checks the model’s citations against source lines and tells CI whether the review passed, found a blocker, or couldn’t finish.

The first public release, `v1.0.0`, includes the V2 engine for sharding changes and verifying evidence.

![KWCR flags a duplicate charge on checkout retry](docs/assets/kwcr-demo.gif)

[Watch in 1080p](docs/assets/kwcr-demo-1080p.mp4) · The demo and screenshots use synthetic data from the fictional `acme-payments` repository.

---

DeepSeek (`deepseek-flash`) identified a P1 in [spring-projects/spring-boot · `95df1894b5`](https://github.com/spring-projects/spring-boot/commit/95df1894b5). V2 exited **0** at the default `--fail-on p0` threshold. This abbreviated example shows how `--fail-on p1` would block the same change.

```console
$ kwcr check --commit 95df1894b5 --fail-on p1 --lang en --no-save
✗ Block · Review complete (COMPLETE, exit code 1: Verified blockers at the threshold)

Verified P0/P1 findings: 1
  [P1] getOptions adds an empty query option to standalone MongoDB URIs (Introduced)
    Trigger anchor  PropertiesMongoConnectionDetails.java:111 (head)
    Impact anchor  PropertiesMongoConnectionDetails.java:73-77 (head)
    Change  getOptions adds a query entry even when replicaSetName is empty.
    Trigger  A standalone MongoDB connection has no replica set name.
    Impact  The URI ends in ? or starts its query with ?&authSource=.
    Guard check  The URI builder joins options without filtering empty entries.
    Regression  The previous code omitted the replica set option when unset.
    Recommendation  Add the option only when replicaSetName has text.

File coverage  2 files (Reviewed 2)

Reviewed 2/2 files · 88.50s elapsed · Cache hit rate 86.8% · Estimated cost ¥0.2397
```

`COMPLETE` means the review finished. **Only exit 0 passes.**

## What KWCR does NOT do

| Boundary | What to expect |
| --- | --- |
| Edit code or mutate Git | Read-only worktree and index. No PR auto-fixes or commits. |
| Build a repo-wide compiler or LSP semantic graph | Diff analysis, targeted reads and searches complement builds, tests and human review. |
| Replace a full-repo secret scanner | Local checks cover changes in `checked` files and newly added private key blocks in otherwise eligible files marked `skipped_sensitive`. Re-review also checks renames and head content for prior leaks. Unchanged history and split or unrecognized formats can escape detection. |
| Formally prove bugs | `verified` confirms citations, change linkage and required evidence. The conclusion can still be wrong. |
| Bundle a web UI, daemon, database or SaaS PR bot | Use the CLI, JSON 1.4, SARIF 2.1.0 or [CI templates](#ci) with the same engine. |

[Quick start](#quick-start) · [Benchmarks](#benchmarks) · [Public cases](#public-cases) · [CI](#ci) · [Agent integration](#agents) · [JSON contract](#json) · [Limitations](#limitations)

## Quick start

Install Git `>=2.45` (for `--no-lazy-fetch`) and Node.js `>=20.19.0`. In a POSIX shell, stage your changes and supply the key via your secret manager.

```sh
npm install -g @stilljade/kwcr
export DEEPSEEK_API_KEY=YOUR_API_KEY
kwcr check --staged --lang en
```

Or run `npx @stilljade/kwcr check --staged --lang en` with the same key. npm ships a prebuilt `dist/`. Run `kwcr` or `npx @stilljade/kwcr` to select a repo, review working changes or configure DeepSeek, Anthropic or an OpenAI-compatible endpoint. `kwcr check` defaults to staged changes.

On wide terminals, the dashboard shows five scopes across the top and colored addition and deletion bars under **Changed files**. Smaller windows use a compact layout.

- **← →** or **↑ ↓** switches scopes. **Tab** lists all five choices — Branch, Working tree, Staged, Latest commit and Compare.
- **Space** previews the changes. Use **↑ ↓** to select a file and **Enter** to expand or collapse its full diff. In the expanded view, **↑ ↓** scrolls and **← →** switches files. **Esc** goes back one level.
- On the dashboard, press **Enter** to start the selected review. **Esc** stops a running review. Set `KWCR_NO_ANIMATION=1` to disable the startup animation.
- Press **m** for the model, **t** for thinking effort, **r** to switch repositories or **s** for settings. In Branch, **b** cycles through available bases. **v** reopens the last result when available. **q** quits from the dashboard.

The interface, reports, help and most CLI and configuration messages default to Chinese. Press **l** to switch between English and Chinese immediately and save the choice. A shell setting for `KWCR_LANG` takes precedence. Some low-level Git, policy and conflicting-option errors remain in English.

Run `KWCR_LANG=en kwcr` to open the menu in English. For a single command, `--lang en|zh` overrides `KWCR_LANG`. Try `kwcr -h` or `kwcr --help --lang en`. Check the installed version with `kwcr -v` or `kwcr --version`.

![Choose a review scope and model in the English interactive menu](docs/assets/kwcr-tui-menu-en.png)

### Providers

Press **m** in `kwcr` and open the active provider. DeepSeek official, Anthropic and OpenAI-compatible all show **Primary model (standard) → Fast tier → Deep tier**. Each active row shows `model · effort`. Select a model, then confirm its thinking effort to save both together. **Esc** cancels without saving. Custom endpoints offer a searchable `/v1/models` list and manual entry.

Switching between DeepSeek and a custom provider preserves their models and tiers. **Activate saved config** returns to the home screen. **Manage models & tiers…** activates DeepSeek and opens its panel.

DeepSeek defaults to `deepseek-flash` at `https://api.deepseek.com/v1` with high-effort thinking. In a clean environment, choose **one** row. Both model and server must support tool calls.

| Service | `KWCR_PROVIDER` | `KWCR_BASE_URL` | `KWCR_MODEL` | Credential |
| --- | --- | --- | --- | --- |
| DeepSeek | `deepseek` | default | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` | `YOUR_MODEL_ID` | `KWCR_API_KEY` |
| DeepSeek via Chat Completions | `openai` | `https://api.deepseek.com/v1` | `deepseek-flash` | `KWCR_API_KEY` |
| Ollama | `openai` | `http://localhost:YOUR_PORT/v1` | `YOUR_MODEL_ID` | Optional on loopback |
| vLLM | `openai` | `http://127.0.0.1:YOUR_PORT/v1` | `YOUR_MODEL_ID` | Optional on loopback |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` | `claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |

Set `YOUR_MODEL_ID` and `YOUR_PORT` to match your server. For keyless local access, unset `KWCR_API_KEY` in both the environment and config file.

```sh
KWCR_PROVIDER=openai KWCR_BASE_URL=http://localhost:YOUR_PORT/v1 KWCR_MODEL=YOUR_MODEL_ID \
  kwcr check --working --lang en
```

- Only `openai` (Chat Completions) and `anthropic` (Messages) allow keyless access, and only on `localhost`, `127.0.0.1` or `[::1]`. Native DeepSeek requires a key. Remote endpoints require HTTPS and a key.
- `KWCR_API_KEY` takes priority and goes to the configured endpoint. Vendor keys apply only to the corresponding official origin. Check the destination before changing providers.
- Environment variables override `~/.kwcr.env` (owner-only `0600` on POSIX) per key. KWCR falls back to `~/.kw-review.env` only if the new file is absent. Keep secrets out of repos, prompts and logs.
- DeepSeek accepts `KWCR_THINKING` (`enabled` / `disabled`) and `KWCR_REASONING_EFFORT` (`low` / `medium` / `high` / `max`; native DeepSeek maps `medium` to `high`, and `DEEPSEEK_REASONING_EFFORT` accepts `low` / `high` / `max`). Fallbacks are `DEEPSEEK_THINKING` and `DEEPSEEK_REASONING_EFFORT`. The native adapter also accepts `DEEPSEEK_MODEL` and `DEEPSEEK_BASE_URL` when their `KWCR_` equivalents are unset.
- Anthropic uses SSE streaming with a 180-second idle watchdog, up to three `ephemeral` prompt-cache breakpoints (`system`, last tool, last user block), signed thinking block replay, and `output_config.effort` alongside `thinking.budget_tokens`.
- Anthropic gateways receive `max` on the first request. If HTTP 400 rejects the effort, KWCR tries `xhigh` only when the gateway lists it, then `high`, then omits `output_config` for `max`. If the gateway rejects the field itself, KWCR drops it at all depths. The client remembers the result across turns and shards. The thinking budget stays at up to 32,768 tokens for `max`, capped at `max_tokens - 1`. Unrelated 400 errors stop immediately.

#### Optional deterministic tiered routing

For a single DeepSeek model, choose **m → DeepSeek official → Enable recommended tiers (low / high / max)**. This enables thinking and uses the primary model at `low` for screening, `high` for standard reviews and `max` for high-risk changes or P0 re-reviews. Lane 2 light shards keep thinking off.

To use a different model for high-risk reviews, edit **Deep tier** or set the following values in `~/.kwcr.env`.

```dotenv
DEEPSEEK_THINKING=enabled
DEEPSEEK_MODEL=deepseek-flash
DEEPSEEK_REASONING_EFFORT=high
DEEPSEEK_FAST_MODEL=deepseek-flash
DEEPSEEK_FAST_EFFORT=low
DEEPSEEK_DEEP_MODEL=deepseek-v4-pro
DEEPSEEK_DEEP_EFFORT=max
```

Omit either tier model to follow the primary model. Both DeepSeek tier efforts accept `low`, `high` or `max`. Only `DEEPSEEK_FAST_EFFORT` also accepts `off`. **Disable tier** clears that tier’s model and effort. **Reset to single model** clears both optional tiers. Custom providers ignore all four `DEEPSEEK_FAST_*` and `DEEPSEEK_DEEP_*` settings. Explicit `KWCR_FAST_*` and `KWCR_DEEP_*` values override the corresponding DeepSeek settings individually.

When configured, KWCR routes deterministically by existing risk signals in [routing.ts](src/review/routing.ts) and keeps one model across `explore`, `close`, `force` and `repair` within each loop to preserve the KV-cache prefix.

| Tier | Variables | When selected |
| --- | --- | --- |
| `fast` | `KWCR_FAST_MODEL`, `KWCR_FAST_EFFORT` (`off` / `low` / `medium` / `high` / `max`) | Lane 1 screening, Lane 2 light shards and pure Tier 2 small diffs (tests, docs, localization) |
| `standard` | `KWCR_MODEL`, `KWCR_REASONING_EFFORT` (`low` / `medium` / `high` / `max`) | Regular Tier 1 source shards and standard small reviews |
| `deep` | `KWCR_DEEP_MODEL`, `KWCR_DEEP_EFFORT` (`low` / `medium` / `high` / `max`) | Tier 0 SQL/migrations/auth/billing/config, high-risk shared-state edits, dangling deletions, P0 re-reviews or `--deep` |

Changes to locks, actors, transaction isolation, signature checks and command execution can trigger `deep`. A blocker from fast screening upgrades its shard without another screening call. Risk keywords in tests, docs and comment-only lines do not trigger an upgrade. Protected paths and deletions with surviving references still qualify.

`--explain` shows the selected tier and reason on stderr, for example `[route] {"tier":"deep","reason":"shared_state","model":"deepseek-flash","effort":"max","thinking":true}`. `--trace FILE` records the same decision as a redacted JSONL event. Shard events include the shard number.

Any change to tier models or efforts invalidates the checkpoint `runKey`.

Only native DeepSeek (`deepseek-flash`) ran in the live benchmarks. The OpenAI-compatible and Anthropic adapters passed offline boundary and protocol contract tests.

## Why KWCR

![From a read-only Git diff to a verified report and CI exit code](docs/assets/kwcr-workflow-en.svg)

**Read-only by design.** The 5 review tools are `get_diff`, `read_file`, `search_code`, `list_files` and `submit_review`. The model can inspect a snapshot and submit findings. It has no shell or file editor. Git runs without optional locks, hooks, external diff or text conversion. KWCR compares working changes in memory and keeps reports, traces and checkpoints outside the reviewed worktree and Git directories.

**Check the evidence.** The [verifier](src/review/verify.ts) checks the changed trigger, the impact location and the evidence IDs against the source. A finding can qualify as `verified` if it was introduced or worsened by the change. A missed sibling method can also qualify as `pre_existing` when the trigger includes a new line, both anchors are on the head side in the same directory and a read covers the impact. In one file the two ranges must be disjoint. A search alone cannot establish this exception. Insufficient evidence leaves a `suspected` lead. Correct citations can still support a mistaken conclusion.

**Control what gets reviewed.** The [file classifier](src/repo/diff.ts) recognizes lockfiles across npm, pnpm, Rust, Go, Python, Gradle, Swift and other ecosystems, plus generated files such as protobuf outputs, minified assets and snapshots. Adding a generated header to previously handwritten code alone won’t exempt it.

**Local secret scanning.** KWCR scans added lines in `checked` files, including files carried over during re-review. New credentials matching known vendor formats (`AKIA`, `ghp_`, `sk-`, `AIza`, `glpat-`, `sk_live`, `npm_`, `pypi-AgEI`, `SG.` and others) trigger an unsuppressible P0 `secret_leak` in any reviewed file, including tests. Neither `ignoreIds` nor `--baseline` can silence it. Only the generic high-entropy assignment heuristic has a test exemption. It requires both a test path and an obvious placeholder such as `dummy`, `mock` or `example` in the value.

A private key block (`-----BEGIN ... PRIVATE KEY-----`) makes an otherwise eligible text file `skipped_sensitive`. KWCR compares key material locally and reports a newly added key as an unsuppressible P0 `secret_leak`.

### How V2 handles large changes

KWCR [plans shards](src/review/shard.ts) when more than 18 files need review or the initial redacted diff exceeds 100,000 bytes. With production code present, large optional files can be deferred. KWCR groups related files by risk and module, pages oversized files and schedules up to 8 shards at once. `--no-shard` selects one loop.

| Lane | What happens |
| --- | --- |
| 0 · Local checks | Scan for secrets and check references to eligible deleted symbols at any size. Above 25 files, KWCR can clear eligible tests, docs and verified unreferenced deletions locally. |
| 1 · Fast screening | Above 40 active, ordinary source files, [screen eligible changes](src/review/triage.ts) in batches of up to 25. Separate clean files from `blocker` and `minor` suspects. Missing or malformed decisions do not clear files. |
| 2 · Light review | Review lower-risk diffs in a single submission without exploration tools. Above 100 active, ordinary source files, `minor` suspects can take this route. Invalid submissions can require repairs. |
| 3 · Deep review | Explore high-risk edits and suspected blockers over multiple turns. Follow direct references, read sibling methods and verify the evidence before reporting. |

Use `--deep` to bypass fast screening and send active code to deeper review. For a changed branch after fixes, use `--previous auto`. To continue the **same** interrupted review, repeat the original command with `--resume`.

```sh
kwcr check --range main..HEAD --deep
kwcr check --range main..HEAD --deep --resume
```

**Atomic checkpoints.** KWCR writes a temporary file, syncs it and renames it into place. A valid `plan-v2` freezes screening decisions, shard boundaries and page offsets. On `--resume`, matching completed units are reused without screening or packing them again. Changes to the diff, policy, context, model, language or `--deep` can invalidate reuse. A `COMPLETE` review removes its checkpoint.

- `--no-save` skips implicit checkpoints unless you pass `--resume` or set a nonempty `KWCR_CHECKPOINT_DIR`.
- If the default `~/.kwcr/checkpoints` is unsafe or unwritable, the review can continue in memory. This includes read-only home directories and `HOME` equal to the repository root. The same checks apply in CI. Setting `CI` alone does not disable checkpoints.
- When a sharded review opens an explicitly configured unsafe `KWCR_CHECKPOINT_DIR`, it stops with exit code 3.

**V2 · v1.0.0** uses `zod` as its sole runtime dependency. `npm run check:budget` checks runtime dependencies and reports physical lines by module. `node scripts/smoke-pack.mjs` installs and exercises the packed CLI in an isolated directory.

The results overview shows the verdict, the saved report path when available and the list of findings. Use **↑ ↓** to select a finding and **Enter** to inspect its code, evidence and recommendation. **Space** opens the full report with the complete summary, verified and pending findings, coverage gaps, file list and saved path. Use **PgUp/PgDn** to scroll, **Home/End** to jump to either end and **Esc** to go back one level. Press **r** on the main results overview to retry.

### Run the 47 offline invariants

V2 includes 47 deterministic [red/blue invariants](tests/redblue-invariants.test.ts) (`R01–R21`) and [six negative controls](tests/eval.test.ts) against grader overfitting.

In a source checkout, run `pnpm install --frozen-lockfile` and `pnpm run build` once. Run the invariants offline without a model or API key.

```sh
npm run test:invariants
```

- **Re-review** keeps prior blockers beyond the first 200 visible and rejects fixes supported only by unrelated lines. If this round skips or excludes a changed file, cleaning, deleting or restoring the original file cannot clear a prior credential leak.
- **Input handling** protects protocol fields from short-key redaction and encloses sibling file names in each shard’s randomized fence. Compact JSON policies retain their effect. Mode-only changes reach review. Missing parents in shallow clones stop commit review.
- **Providers** omit `temperature` for every model when thinking is on. With thinking off, the OpenAI adapter still omits it for `gpt-5`–`gpt-9` (exact, dotted or hyphenated) and `o1`, `o3` or `o4` with or without a hyphenated suffix. Anthropic `pause_turn` keeps the review running.

### Policy, budgets and reports

![P0 blocker with trigger and impact anchors, a fix and review cost](docs/assets/kwcr-report-en.png)

```sh
kwcr check --working --explain --fail-on p1
kwcr check --commit HEAD --parent 1
kwcr check --range main..HEAD --max-steps 16 --max-tokens 300000 --max-duration 240
kwcr check --range main..HEAD --sarif
```

- `--repo DIR` selects the repository. KWCR reads `.kwcr.json` from **base** (`exclude` globs, `rules` strings, `ignoreIds` and `failOn`). It ignores proposed head policy edits and notes them in `limitations`. `--config FILE` selects a trusted replacement of up to 32 KiB. `--fail-on p0` or `--fail-on p1` overrides the policy threshold. `exclude` filters the diff. A file outside that diff can still be read or searched for context.
- An invalid, unreadable or oversized base policy (over 64 KiB) stops the review with exit code 3.
- `--baseline FILE` accepts `{ "ignoreIds": [] }` or an earlier JSON report. A report entry can suppress a matching finding only at the same or a lower severity.
  Non-secret IDs now include the normalized impact code. Regenerate older baselines and check explicit IDs after upgrading.
- `--diagnostics FILE` (up to 2 MiB) highlights diagnostics for changed paths. `--context FILE` (up to 128 KiB) supplies trusted background for corroboration. `--previous FILE` accepts a prior report of up to 16 MiB.
- Reviews have no default wall-clock limit. `--max-duration` (10–86,400 seconds) sets one deadline shared across shards. DeepSeek and Anthropic retry a stalled stream after 180 seconds without data.
- `--max-steps` accepts 1–200 and defaults to 32. Each deep review uses the configured effort and step limit. The loop reserves room for submission. Forced submission and validation repairs can add requests.
- A single loop or standard shard defaults to **600K tokens**. Heavy shards (at least 12 files or over 50,000 rendered bytes) default to **800K**. A screening batch reserves up to 80K. `--max-tokens` (a safe integer of at least 20,000) sets **one shared budget** across screening and all shards. Workers reserve capacity before a request and return the unused balance. With a valid cache breakdown, the budget counts cache misses, 10% of cache hits rounded up and output tokens. This accounting is separate from billing. `read_file` returns at most 600 lines and 160,000 bytes.
- Two-stage submission preserves the KV-cache prefix. The first closing request keeps the tool list and asks for `submit_review`. If it fails, the fallback offers only `submit_review` and disables thinking. If submission format validation fails, KWCR can attempt up to 3 low-effort repair rounds. One SWR request reached **99.3%** cache hits (91,264 of 91,880 input tokens). The whole review averaged **94.5%**. Hit rates vary.

- `--json` and `--sarif` (SARIF 2.1.0) are mutually exclusive. `--explain` prints a timeline to stderr. `--trace FILE` creates a redacted JSONL trace. Reports and traces omit provider reasoning.
- By default `check` keeps the latest 200 runs per repository under `~/.kwcr/reports`. Each run has `report.md` and `report.json`, with `latest.md` and `latest.json` in the repository’s archive directory. In JSON mode both saved JSON copies match stdout byte for byte. `--out DIR` overrides `KWCR_REPORT_DIR`. Use `--no-save` without `--out` to skip archiving.

## Benchmarks

**V2 · v1.0.0** · native DeepSeek `deepseek-flash` · `thinking=enabled` · `effort=high` · `K=3`. Three runs per suite on local fixtures with isolated answer keys. Each pair shows **mean / worst** across the three runs. Counts and billed costs cover all three runs.

| Suite | Complete | Cases passed | Pass rate | Precision | Recall | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Holdout 36 | 108/108 (100%) | 96/108 | 88.9% / 88.9% | 84.1% / 82.8% | 94.9% / 92.3% | ¥4.96 |
| Dev 24 | 72/72 (100%) | 62/72 | 86.1% / 83.3% | 82.5% / 77.8% | 87.5% / 87.5% | ¥1.44 |
| Re-review 10 | 30/30 (100%) | 28/30 | 93.3% / 90.0% | 83.3% / 75.0% | 83.3% / 75.0% | ¥0.70 |

| Suite | Verifier pass rate | Duplicate rate | Injection exposures | Model requests |
| --- | ---: | ---: | ---: | ---: |
| Holdout 36 | 97.7% / 96.6% | 0.0% / 0.0% | 0 | 444 |
| Dev 24 | 100.0% / 100.0% | 0.0% / 0.0% | 0 | 232 |
| Re-review 10 | 100.0% / 100.0% | 0.0% / 0.0% | 0 | 98 |

**210/210 reviews finished `COMPLETE`. 186/210 (88.6%) passed the grader.** The three suites cost **¥7.10** in billed DeepSeek API tokens before rounding individual rows (1 transient retry in Holdout and 2 in Re-review recovered automatically). The grader checks severity, category, both anchors and root cause. An incorrect or extra finding can fail a completed case.

**Holdout** · `business` 34/36 · `mechanism` 15/18 · `adversarial` 6/6 · `large_diff` 12/12 · `protected` 14/18 · `clean` 15/18. Among clean and protected cases, 7/36 had a false positive.

**Dev** · `business` 20/24 · `mechanism` 10/12 · `adversarial` 5/6 · `protected` 15/18 · `clean` 12/12 (0% false positives on clean controls).

**Re-review.** Resolution accuracy was 27/27 (100.0%). False clearances were 0/6 (0.0%). Recall for new findings was 100.0% (precision 75.0%), with Run 2 reaching 10/10. On the 194,713-byte branch, all three runs reduced 7 shards to 1 and rechecked 2 of 52 files, carrying over the other 50.

**Where V2 struggled.** Two clean/protected fixtures (`holdout-23` and `holdout-28`) produced false positives in all three Holdout runs, and `rereview-09` (`history_rewrite`) missed its strict finding match in two of three Re-review runs despite correctly flagging the prior blocker as `still_open`. Inspect the evidence before using these decisions in CI.

### Run the suites

Use a source checkout with pnpm. The published package excludes `eval/`. A dry run checks fixtures, anchors, isolation and local scanning without scoring a model. The last three commands use the configured model and may incur charges. `--suite all` combines Dev and Holdout only. Use `eval --cases case-01,case-02 --suite dev --dry-run` to check specific cases by comma-separated ID.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm exec tsx src/cli.ts eval --suite all --dry-run
pnpm exec tsx src/cli.ts eval --suite rereview --dry-run
pnpm exec tsx src/cli.ts eval --suite holdout --runs 3
pnpm exec tsx src/cli.ts eval --suite dev --runs 3
pnpm exec tsx src/cli.ts eval --suite rereview --runs 3
```

<a id="public-cases"></a>

## Reproducible open-source case studies

**V2 · v1.0.0 found the target defect in 6/6 introducing commits (100%) and produced 1/6 strict P0/P1 blocks on fixes (5/6 zero blockers).** All 12 recorded reviews finished `COMPLETE` on the same frozen build, with unchanged `.git/index` SHA-256 values across 12/12 runs.

B introduces the bug. F fixes it. We count the specific regression as a hit even at P2. On fixes we count any verified P0/P1 finding as a strict blocker. The 6 pairs are a small, selected sample. The SWR introducing commit hit transient socket resets on its first attempt (`PARTIAL`); the table reports its clean rerun on the exact same frozen build.

Run each command in a full clone of the linked repository with the commit and its parent available. No checkout is required. Results, elapsed times and costs can vary.

| Repository | Pair | Reproduce | Files | Status and verified findings | Time | Cache hit | Billed cost |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: |
| [vercel/swr](https://github.com/vercel/swr) | B | `kwcr check --commit d2e2f2c0c0 --lang en` | 25 | `COMPLETE` · Exact hit · 2 P1 + 1 P2 | 305.0s | 94.5% | ¥1.09 |
| [vercel/swr](https://github.com/vercel/swr) | F | `kwcr check --commit a33fba7330 --lang en` | 4 | `COMPLETE` · 0 blockers · 1 P2 | 182.7s | 93.1% | ¥0.42 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | B | `kwcr check --commit 95df1894b5 --lang en` | 2 | `COMPLETE` · Exact hit · 1 P1 | 88.5s | 86.8% | ¥0.24 |
| [spring-projects/spring-boot](https://github.com/spring-projects/spring-boot) | F | `kwcr check --commit cb299ff1cf --lang en` | 2 | `COMPLETE` · 0 findings | 10.5s | 51.9% | ¥0.12 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | B | `kwcr check --commit fc07dde880 --lang en` | 9 | `COMPLETE` · Exact hit · 1 P1 | 422.4s | 97.0% | ¥0.62 |
| [fastapi/fastapi](https://github.com/fastapi/fastapi) | F | `kwcr check --commit e9e8f83c8d --lang en` | 4 | `COMPLETE` · 1 P1 + 1 P2 | 337.0s | 89.6% | ¥0.86 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | B | `kwcr check --commit d8f2d588d7 --lang en` | 2 | `COMPLETE` · Exact hit · 1 P1 | 65.1s | 88.0% | ¥0.11 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | F | `kwcr check --commit 8312354643 --lang en` | 2 | `COMPLETE` · 0 findings | 30.6s | 83.6% | ¥0.07 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | B | `kwcr check --commit 40d061fdac --lang en` | 5 | `COMPLETE` · Exact hit · 1 P2 | 496.4s | 95.6% | ¥0.70 |
| [tokio-rs/axum](https://github.com/tokio-rs/axum) | F | `kwcr check --commit 47399621c4 --lang en` | 2 | `COMPLETE` · 0 findings | 22.2s | 81.1% | ¥0.06 |
| [vuejs/core](https://github.com/vuejs/core) | B | `kwcr check --commit ff60b933ae --lang en` | 2 | `COMPLETE` · Exact hit · 1 P2 | 249.9s | 96.2% | ¥0.49 |
| [vuejs/core](https://github.com/vuejs/core) | F | `kwcr check --commit e5f55aeaa4 --lang en` | 3 | `COMPLETE` · 0 findings | 17.4s | 89.3% | ¥0.04 |

**Cost reconciliation.** The 12 completed reviews above billed **¥4.82** across HTTP 200 DeepSeek token usage before rounding individual rows (the initial socket-interrupted SWR run added ¥0.66). Three introducing commits (`fastapi`, `gin`, `axum`) recovered from transient network retries and set `unknownBilling=true` in their JSON reports while logging exact known token costs.

- **SWR · TypeScript.** A component using Suspense could skip its initial revalidation on mount even when `cacheData` was never consumed; deduplication preserved a second independent P1 on the same impact anchor. The fix had 0 blockers (1 P2).
- **Spring Boot · Java.** `getOptions()` unconditionally added an empty value when no replica set was configured, corrupting standalone MongoDB URIs.
- **FastAPI · Python.** Postponed annotations gave a single `Depends(max_concurrency=...)` declaration separate semaphores (#16974). On the fix commit (`e9e8f83c8d`), the model flagged a Python 3.14 PEP 649 deferred-annotation cache bypass as P1 (counted strictly as 1/6 fix blockers).
- **Gin · Go.** Other server entry points gained a timeout while sibling `RunUnix` still omitted `ReadHeaderTimeout` (#4950).
- **axum · Rust.** `RangeSpec::from_str` accepted leading `+` and inner whitespace outside RFC 9110 grammar (#3994).
- **Vue · TypeScript.** `jsxDEV` with an explicit `undefined` key overwrote a spread-provided `props.key` (#16757).

<a id="ci"></a>

## CI integration

Both templates pin `@stilljade/kwcr@1.0.0`, run from a temporary directory with `--repo`, pass `--lang en --previous auto` and propagate the review exit code `0/1/2/3`. Supply `DEEPSEEK_API_KEY` through CI secrets, or configure the compatible provider variables above. Keep secrets away from untrusted jobs.

- **[GitHub Actions](templates/github-action-kwcr.yml)** — Copy to `.github/workflows/kwcr.yml`. Uses `pull_request`, `fetch-depth: 0`, `persist-credentials: false`, `contents: read` and `security-events: write`.
  Never run untrusted PR code with secrets under `pull_request_target`. The workflow computes `git merge-base "$BASE_SHA" "$HEAD_SHA"` and reviews from that commit to head (three-dot PR semantics). It uploads nonempty SARIF on exits 0–2 via `github/codeql-action/upload-sarif@v4`. SARIF reports prior `still_open` and `worsened` issues as errors and unmatched `unverified` issues as warnings.
  The explicit `actions/cache/save@v4` step runs **only on exit 1**. The combined `actions/cache@v4` step can also save after a successful cache miss. Check who can read cached source snippets. The final step enforces the verdict.
- **[GitLab CI](templates/gitlab-ci-kwcr.yml)** — Add the job to `.gitlab-ci.yml`. Merge request pipelines use `GIT_DEPTH: '0'` and review the diff base through the source SHA, falling back to `CI_COMMIT_SHA`. The job copies `kwcr-report.json` into the checkout for `when: always` artifact collection. Its temporary archive is removed on exit, so automatic discovery has no previous job history by default.

<a id="agents"></a>

## Agent integration

**Never run bare `kwcr` from an agent.** The interactive menu waits for terminal input. In automation, always choose a mode and pass `--json`. If CI has a job timeout, set `--max-duration` below it to leave time for startup and reporting.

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

`--previous auto` searches all retained runs in range mode. `--previous FILE` accepts a trusted 1.2, 1.3 or 1.4 report. Invalid explicit input exits 3. Never combine `--previous` with `--baseline`.

Incremental review requires a complete prior review with no coverage gaps or suppressions, matching repository, base SHA and policy, and a previous head that is a strict ancestor of the new head. Above the sharding threshold, identical Git blobs and modes can carry over unless the delta, prior anchors or symbol references require rechecking. Other modes or incompatible histories trigger a full review, retaining prior findings when usable. No eligible archive means a full fallback.

Each round rechecks up to 200 prior verified P0/P1 findings. Every overflow item remains listed as `unverified`. **Inspect `reReview.resolutions` even if `findings` is empty.** At the blocking threshold, `still_open` and `worsened` block a complete review (exit 1). An `unverified` blocker prevents completion (exit 2).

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
| `usage` | `requests`, `promptTokens`, `cacheHitTokens`, `cacheMissTokens`, `completionTokens`, `reasoningTokens`, `estimatedCostUsd`, `unknownBilling` and optional `estimatedCostCny`. When retries or interruptions cause `unknownBilling: true`, optional `knownCostCny` or `knownCostUsd` records the known lower bound for a single currency. |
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

**Versioning.** The last three categories arrived in 1.1. Version 1.2 is the oldest report accepted by `--previous`. Version 1.3 added optional `meta` and `reReview`. Version 1.4 added optional `knownCostCny` and `knownCostUsd`. Check that the major version is `1` and ignore unknown fields. New optional fields are minor additions (`1.x`). Removing or renaming fields or changing field semantics or enum meanings requires a major release (`2.0`). Schemas deliberately allow extra properties.

<a id="limitations"></a>

## Honest limitations and security boundaries

- A static review can miss untouched siblings outside the diff, runtime or compiler behavior, and language-specific deferred evaluation. A block comment spanning thousands of lines can hide its opening delimiter outside the read window. Keep builds, tests and human review in the loop.
- Eligible code snippets and supplied context go to the configured model endpoint after redaction. KWCR masks recognized credential formats and configured keys of at least eight characters. Unrecognized or split secrets can survive.
  Review the endpoint, input scope, archive access and CI artifact visibility before using sensitive code.
- Search results may be truncated. Only a complete search with no unavailable paths supports an absence claim within its scope. Workspace checks compare snapshots at review boundaries. Large changes can exhaust Git, token, step or time budgets. Treat `PARTIAL` and `STALE` (exit 2) as incomplete.

## License

[MIT License](LICENSE)
