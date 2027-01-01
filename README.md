# KWCR · Kuai Wan Code Review

English | [简体中文](README.zh-CN.md)

`kwcr` v1.3.1 · Node.js ≥20.19.0 · Git ≥2.45 · macOS / Linux / Windows · 1 runtime dependency · [MIT](LICENSE)

**Review a Git change and check the evidence.** KWCR verifies the model’s citations against source lines, shows where a regression starts and where it matters, and returns a CI exit code.

![KWCR flags a duplicate charge on checkout retry](docs/assets/kwcr-demo.gif)

[Watch in 1080p](docs/assets/kwcr-demo-1080p.mp4) · The demo and screenshots use synthetic data from the fictional `acme-payments` repository.

[Quick start](#quick-start) · [Benchmarks](#benchmarks) · [Public cases](#public-cases) · [Static checks](#checks) · [CI](#ci) · [Agent integration](#agents) · [JSON contract](#json) · [Limitations](#limitations)

## Quick start

Install Git `>=2.45` (for `--no-lazy-fetch`) and Node.js `>=20.19.0`. In a POSIX shell, stage your changes and supply the key via your secret manager.

```sh
npm install -g @stilljade/kwcr
export DEEPSEEK_API_KEY=YOUR_API_KEY
kwcr check --staged --lang en
```

For a one-off run, use `npx @stilljade/kwcr check --staged --lang en`. The npm package includes `dist/`. `kwcr check` defaults to staged changes. Use `kwcr -h` or `kwcr --help --lang en` for help and `kwcr -v` or `kwcr --version` for the version.

### Interactive review

![Choose a review scope and model in the English interactive menu](docs/assets/kwcr-tui-menu-en.png)

Run `kwcr` or `npx @stilljade/kwcr` in a terminal. Chinese is the default. Press **l** to switch and save the language. `KWCR_LANG=en kwcr` opens in English. A single `--lang en|zh` overrides `KWCR_LANG` and the saved choice.

| Screen | Keys |
| --- | --- |
| Dashboard | Arrows or **Tab** select Branch, Working tree, Staged, Latest commit or Compare. **b** cycles branch bases. **Enter** starts, **Esc** stops, **q** quits. |
| Diff | **Space** previews changes. **↑ ↓** selects files, **Enter** expands or folds a diff. When expanded, **↑ ↓** scrolls and **← →** switches files. **Esc** goes back. |
| Settings | **m** models, **t** thinking effort, **r** repository, **s** settings. `KWCR_NO_ANIMATION=1` skips startup animation. |
| Feedback | Press **f** on the dashboard or in Settings, choose a category and write a message. Contact details are optional. Press **Enter** to submit or **Esc** to cancel. No feedback URL is required. |
| Results | **↑ ↓** selects a finding, **Enter** opens evidence, **Space** opens the full report. Use **PgUp/PgDn**, **Home/End** and **Esc**. **r** retries from the overview, **v** reopens results from the dashboard. |

### Providers

Choose a service that supports tool calls. DeepSeek defaults to `https://api.deepseek.com/v1` with high effort. In **m**, select a model and confirm its effort to save both. **Esc** cancels. Custom providers support `/v1/models` search and manual IDs. Switching preserves both profiles.

| Service | `KWCR_PROVIDER` | `KWCR_BASE_URL` | `KWCR_MODEL` | Credential |
| --- | --- | --- | --- | --- |
| DeepSeek | `deepseek` | default | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| OpenRouter | `openai` | `https://openrouter.ai/api/v1` | `YOUR_MODEL_ID` | `KWCR_API_KEY` |
| DeepSeek via Chat Completions | `openai` | `https://api.deepseek.com/v1` | `deepseek-flash` | `KWCR_API_KEY` |
| Ollama | `openai` | `http://localhost/v1` | `YOUR_MODEL_ID` | Optional on loopback |
| vLLM | `openai` | `http://127.0.0.1/v1` | `YOUR_MODEL_ID` | Optional on loopback |
| Anthropic | `anthropic` | `https://api.anthropic.com/v1` | `claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |

For keyless local use, unset `KWCR_API_KEY` in the shell and config file, then set your server URL and model ID.

```sh
KWCR_PROVIDER=openai KWCR_BASE_URL=http://localhost/v1 KWCR_MODEL=YOUR_MODEL_ID \
  kwcr check --working --lang en
```

- Only `openai` (Chat Completions) and `anthropic` (Messages) allow keyless access, and only on `localhost`, `127.0.0.1` or `[::1]`. Native DeepSeek requires a key. Remote endpoints require HTTPS and a key.
- `KWCR_API_KEY` takes priority and goes to the configured endpoint. Vendor keys apply only to the corresponding official origin. Check the destination before changing providers.
- Environment variables override `~/.kwcr.env` (owner-only `0600` on POSIX) per key. KWCR falls back to `~/.kw-review.env` only if the new file is absent. Keep secrets out of repos, prompts and logs.
- `KWCR_THINKING` accepts `enabled` or `disabled`. DeepSeek also supports `DEEPSEEK_THINKING`, `DEEPSEEK_MODEL`, `DEEPSEEK_BASE_URL` and `DEEPSEEK_REASONING_EFFORT` as fallbacks.
- Anthropic streams responses, replays signed thinking blocks and caches prompt prefixes. If a gateway rejects `max`, KWCR tries `xhigh` when advertised, then `high`, then omits the effort. Unrelated HTTP 400 errors stop immediately.

#### Optional deterministic tiered routing

Under **m → DeepSeek official**, enable recommended tiers to use the primary model at low, high and max effort. Edit **Deep tier** or set `~/.kwcr.env` to switch models by risk.

```dotenv
DEEPSEEK_THINKING=enabled
DEEPSEEK_MODEL=deepseek-flash
DEEPSEEK_REASONING_EFFORT=high
DEEPSEEK_FAST_MODEL=deepseek-flash
DEEPSEEK_FAST_EFFORT=low
DEEPSEEK_DEEP_MODEL=deepseek-v4-pro
DEEPSEEK_DEEP_EFFORT=max
```

Unspecified tier models follow the primary. Native efforts are `low`, `high` and `max`. Fast also accepts `off`. Native DeepSeek maps generic `medium` to `high`. Custom services ignore the DeepSeek tiers. `KWCR_*` takes precedence per setting. Disable a tier to clear it or reset both to return to a single model.

| Tier | Variables | When selected |
| --- | --- | --- |
| `fast` | `KWCR_FAST_MODEL`, `KWCR_FAST_EFFORT` (`off` / `low` / `medium` / `high` / `max`) | Lane 1 screening, Lane 2 light shards and pure Tier 2 small diffs (tests, docs, localization) |
| `standard` | `KWCR_MODEL`, `KWCR_REASONING_EFFORT` (`low` / `medium` / `high` / `max`) | Regular Tier 1 source shards and standard small reviews |
| `deep` | `KWCR_DEEP_MODEL`, `KWCR_DEEP_EFFORT` (`low` / `medium` / `high` / `max`) | Tier 0 SQL/migrations/auth/billing/config, high-risk shared-state edits, dangling deletions, P0 re-reviews or `--deep` |

[Routing](src/review/routing.ts) keeps the same model through exploration, submission and repair. A screening blocker upgrades its shard. Light shards disable thinking. Tier changes invalidate checkpoints.

`--explain` writes `[route]` with the tier, reason, model, effort and thinking state to stderr. `--trace FILE` creates a redacted JSONL timeline outside the worktree and Git directories.

<a id="checks"></a>

## Optional static checks (oracle)

```sh
kwcr check --working --checks --explain
kwcr check --staged --checks --diagnostics lint.log --json
```

**Off by default.** Use `--checks` only with trusted tools and a trusted checkout. KWCR launches local executables directly, without a shell. They read the current worktree, which may differ from staged files or a historical revision.

| Eligible change | Local command |
| --- | --- |
| TypeScript with root `tsconfig.json` | `tsc --noEmit --pretty false`, preferring `node_modules/.bin/tsc` over PATH |
| Python or stub | `ruff check --output-format=concise --no-fix --` with up to 50 files |
| Go with root `go.mod` | `go vet` on up to 20 distinct package directories |

Only existing, checked, safe paths surviving `exclude` select tools. Project and package checks can inspect other files. KWCR removes diagnostic lines referencing excluded paths, including in supplied logs.
Checks run in parallel with **15 seconds and 64 KiB of combined output per tool**. Missing binaries are skipped. `[oracle]` reports tool status, elapsed milliseconds, retained lines and total bytes in explain and trace output. The JSON report stays at 1.4.

Above 20 lines, KWCR prefers changed-path hits and keeps bounded cross-file diagnostics if none match. It merges these with `--diagnostics FILE` (up to 2 MiB), redacts and prioritizes changed paths within 32 KiB. Diagnostics guide review. Only verified findings can block a completed review.

## Why KWCR

![From a read-only Git diff to a verified report and CI exit code](docs/assets/kwcr-workflow-en.svg)

The model has five tools, `get_diff`, `read_file`, `search_code`, `list_files` and `submit_review`. Git runs without optional locks, hooks, external diff or text conversion. Working comparisons happen in memory.

[Deterministic context slicing](src/review/slicer.ts) preloads changed scopes and one-hop callers within a byte budget. Each slice has a citable `R*` evidence ID. The [verifier](src/review/verify.ts) checks the trigger and impact lines, change linkage and cited evidence. Weak evidence leaves a `suspected` lead.

The [classifier](src/repo/diff.ts) skips generated files and lockfiles. A new generated header alone cannot hide an existing source file. Local scanning flags recognized new credentials and private keys as unsuppressible P0 `secret_leak` findings, including vendor keys in tests.

### How V2 handles large changes

Above 18 review files or 100,000 initial diff bytes, the [planner](src/review/shard.ts) groups changes by risk and module, pages large files and schedules up to eight concurrent shards. `--no-shard` requests one loop.

| Lane | What happens |
| --- | --- |
| 0 · Local checks | Scan for secrets and check references to eligible deleted symbols at any size. Above 25 files, KWCR can clear eligible tests, docs and verified unreferenced deletions locally. |
| 1 · Fast screening | Above 40 active, ordinary source files, [screen eligible changes](src/review/triage.ts) in batches of up to 25. Separate clean files from `blocker` and `minor` suspects. Missing or malformed decisions do not clear files. |
| 2 · Light review | Review lower-risk diffs in a single submission without exploration tools. Above 100 active, ordinary source files, `minor` suspects can take this route. Invalid submissions can require repairs. |
| 3 · Deep review | Explore high-risk edits and suspected blockers over multiple turns. Follow direct references, read sibling methods and verify the evidence before reporting. |

`--deep` bypasses fast screening. For the same interrupted change, repeat the original command with `--resume`. The saved `plan-v2` fixes screening decisions, shard boundaries and page offsets. KWCR reuses matching completed units and removes the checkpoint on completion. Changes to inputs, language, model or depth can invalidate reuse.

```sh
kwcr check --range main..HEAD --deep --resume
```

Checkpoints default to `~/.kwcr/checkpoints`. An unsafe default falls back to memory. An explicit unsafe `KWCR_CHECKPOINT_DIR` fails when opened. `--no-save` skips implicit checkpoints unless resuming or using that variable.

### Policy, budgets and reports

![P0 blocker with trigger and impact anchors, a fix and review cost](docs/assets/kwcr-report-en.png)

```sh
kwcr check --working --explain --fail-on p1
kwcr check --commit HEAD --parent 1
kwcr check --range main..HEAD --max-steps 16 --max-tokens 300000 --max-duration 240
kwcr check --range main..HEAD --sarif
```

- `--repo DIR` selects the repository. KWCR reads **base** `.kwcr.json` (64 KiB) for `exclude` globs, `rules`, `ignoreIds` and `failOn`. Proposed policy edits are ignored. Invalid base policy exits 3. Use `--config FILE` for a trusted replacement (32 KiB). Exclusions filter the diff and diagnostics. Context searches can reach beyond the diff.
- `--context FILE` supplies trusted background (128 KiB). `--baseline FILE` accepts `{ "ignoreIds": [] }` or a report to suppress matching non-secret findings at equal or lower severity. `--fail-on p0` (default) or `--fail-on p1` overrides policy.
- `--max-steps` sets exploration turns (1–200, default 32), plus closing and up to three repairs. `--max-duration` sets a shared review limit (10–86,400 seconds, unset by default). DeepSeek and Anthropic streams have a 180-second idle watchdog.
- `--max-tokens` sets one budget across screening and shards (minimum 20,000). Defaults are 600K per standard loop and 800K per heavy shard. With valid cache counts, the budget charges misses, 10% of hits rounded up and output tokens. Billing is separate.
- Choose `--json` or `--sarif` (SARIF 2.1.0). Reports omit provider reasoning. KWCR keeps 200 runs per repository under `~/.kwcr/reports` with `report.md`, `report.json` and latest copies. `--out DIR` overrides `KWCR_REPORT_DIR`. Use `--no-save` alone to skip archiving.

DeepSeek (`deepseek-flash`) identified a P1 in [spring-projects/spring-boot · `95df1894b5`](https://github.com/spring-projects/spring-boot/commit/95df1894b5). V2 exited **0** at the default `--fail-on p0` threshold. This abbreviated example shows how `--fail-on p1` would block the same change.

```console
$ kwcr check --commit 95df1894b5 --fail-on p1 --lang en --no-save
✗ Block · Review complete (COMPLETE, exit code 1: Verified blockers at the threshold)

Verified P0/P1 findings: 1
  [P1] getOptions adds an empty query option to standalone MongoDB URIs (Introduced)
    Trigger anchor  PropertiesMongoConnectionDetails.java:111 (head)
    Impact anchor  PropertiesMongoConnectionDetails.java:73-77 (head)
    Impact  The URI ends in ? or starts its query with ?&authSource=.
    Regression  The previous code omitted the replica set option when unset.
    Recommendation  Add the option only when replicaSetName has text.
```

`COMPLETE` means the review finished. **Only exit 0 passes.**

## Benchmarks

**V2 · v1.0.0** · native DeepSeek `deepseek-flash` · `thinking=enabled` · `effort=high` · `K=3`. Three runs per suite on local fixtures with isolated answer keys. Each pair shows **mean / worst** across the three runs. Counts and billed costs cover all three runs.

| Suite | Complete | Cases passed | Pass rate | Precision | Recall | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Holdout 36 | 108/108 (100%) | 96/108 | 88.9% / 88.9% | 84.1% / 82.8% | 94.9% / 92.3% | ¥4.96 |
| Dev 24 | 72/72 (100%) | 62/72 | 86.1% / 83.3% | 82.5% / 77.8% | 87.5% / 87.5% | ¥1.44 |
| Re-review 10 | 30/30 (100%) | 28/30 | 93.3% / 90.0% | 83.3% / 75.0% | 83.3% / 75.0% | ¥0.70 |

186 of 210 completed reviews passed the grader (88.6%, ¥7.10 total). Seven of 36 clean or protected Holdout runs had a false positive. Re-review resolved 27/27 prior findings correctly, with no false clearances in six checks. These results cover native DeepSeek only.

From source, run the 47 offline [invariants](tests/redblue-invariants.test.ts) (R01–R21) and dry-run fixtures without a key. `npm run check:budget` verifies `zod` is the only runtime dependency. `eval/` is excluded from the npm package.

```sh
pnpm install --frozen-lockfile
pnpm run build
npm run test:invariants
pnpm exec tsx src/cli.ts eval --suite all --dry-run
pnpm exec tsx src/cli.ts eval --suite rereview --dry-run
```

For billed runs, replace `--dry-run` with `--runs 3`. `--suite all` covers `dev` and `holdout`. Use `--suite rereview` separately, or `--suite dev --cases case-01,case-02` to select IDs.

<a id="public-cases"></a>

## Reproducible open-source case studies

In full clones, run `kwcr check --commit SHA --lang en` on each pair. v1.0.0 found all six target regressions. One fix still drew a P1. The 12 completed runs cost ¥4.82 and left the Git index unchanged.

| Repository | Introducing | Fix | Regression |
| --- | --- | --- | --- |
| [SWR](https://github.com/vercel/swr) | `d2e2f2c0c0` | `a33fba7330` | Suspense skipped initial revalidation |
| [Spring Boot](https://github.com/spring-projects/spring-boot) | `95df1894b5` | `cb299ff1cf` | Empty MongoDB URI option |
| [FastAPI](https://github.com/fastapi/fastapi) | `fc07dde880` | `e9e8f83c8d` | Separate semaphores for a single dependency. The fix drew a P1 for deferred annotations. |
| [Gin](https://github.com/gin-gonic/gin) | `d8f2d588d7` | `8312354643` | Missing `ReadHeaderTimeout` in `RunUnix` |
| [axum](https://github.com/tokio-rs/axum) | `40d061fdac` | `47399621c4` | Invalid ranges accepted |
| [Vue](https://github.com/vuejs/core) | `ff60b933ae` | `e5f55aeaa4` | Undefined JSX key overwrote spread key |

<a id="ci"></a>

## CI integration

The templates pin `@stilljade/kwcr@1.0.0` and run `--previous auto` from a temporary directory. Use CI secrets for credentials. Keep `--checks` disabled on untrusted code. Reports and caches may contain source snippets.

- [GitHub Actions](templates/github-action-kwcr.yml) uses `pull_request`, full history and `git merge-base "$BASE_SHA" "$HEAD_SHA"`. It uploads nonempty SARIF via `github/codeql-action/upload-sarif@v4` on exits 0–2 and enforces the exit code. Never expose secrets to untrusted code under `pull_request_target`.
- [GitLab CI](templates/gitlab-ci-kwcr.yml) reviews from the merge request diff base and collects `kwcr-report.json` even on failure. Its temporary archive does not persist between jobs.

## GitLab and GitHub reviews

Press **s**, then **p** in the terminal to set the host, token and webhook secret, select projects and toggle preview mode. Settings use the owner-only `~/.kwcr.env` file (0600). Environment values take precedence. Use a dedicated service account and a different webhook secret for each platform.

| Setting | GitLab | GitHub |
| --- | --- | --- |
| HTTPS origin | `KWCR_GITLAB_HOST` (default `gitlab.com`) | `KWCR_GITHUB_HOST` (default `github.com`, or Enterprise host) |
| Access token | `KWCR_GITLAB_TOKEN` | `KWCR_GITHUB_TOKEN` |
| Shared secret | `KWCR_GITLAB_WEBHOOK_SECRET` | `KWCR_GITHUB_WEBHOOK_SECRET` |
| Allowlist (JSON arrays) | `KWCR_GITLAB_ALLOWED_PROJECTS`, `KWCR_GITLAB_ALLOWED_GROUPS` | `KWCR_GITHUB_ALLOWED_REPOS` |
| Preview (default `true`) | `KWCR_GITLAB_DRY_RUN` | `KWCR_GITHUB_DRY_RUN` |

Both allowlists start empty. Listing projects does not enable reviews. A GitLab `group:team` entry includes subgroups. Remove the group entry to revoke inherited access. Each webhook command changes one allowed target. Use the matching HTTPS callback path behind your reverse proxy.

```sh
kwcr platform projects --provider gitlab --json
kwcr platform allow team/service --provider gitlab
kwcr platform review --provider gitlab --project team/service --mr 42 --dry-run
kwcr platform webhook install --provider gitlab --target team/service --url https://review.example.org/webhook/gitlab
kwcr platform allow owner/repo --provider github
kwcr platform webhook install --provider github --target owner/repo --url https://review.example.org/webhook/github
kwcr serve --dry-run --reconcile
```

Use `webhook remove` with the same target and URL before `platform disallow`. Preview runs the model and may incur costs. To post reviews, set the platform’s preview setting to `false` and omit `--dry-run`. Restart the daemon after changes. A completed SHA stays deduplicated even after preview. Use `platform review` to request a manual run.

The daemon binds to `127.0.0.1` on port `8787` unless you pass `--host` or `--port`. Keep `GET /health` private. Run one daemon per state directory. Bare mirrors and queue data in `~/.kwcr/serve` contain private repository data. The daemon restores pending jobs on startup. `--reconcile` also scans open requests on allowed projects. Set `KWCR_SERVE` to a JSON object such as `{"concurrency":3,"maxDailyReviews":50,"skipDraft":true,"maxRetries":3,"retryDelayMs":1000,"failureThreshold":5,"cooldownMs":300000}`. The daily quota resets at midnight UTC and defaults to unlimited (`0`).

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

`--previous auto` searches all retained runs in range mode. `--previous FILE` accepts a trusted 1.2, 1.3 or 1.4 report up to 16 MiB. Invalid explicit input exits 3. Never combine `--previous` with `--baseline`.

Incremental reuse requires a complete prior review with no gaps or suppressions, matching repo, base and policy, and a strict ancestor head. Otherwise KWCR runs a full review. Large changes can carry over identical blobs and modes outside the delta, prior anchors and relevant references.

**Inspect `reReview.resolutions` even when `findings` is empty.** KWCR rechecks up to 200 verified P0/P1s. Overflow stays `unverified`. At threshold, `still_open` or `worsened` blocks (1), and `unverified` prevents completion (2).

<a id="json"></a>

## JSON contract · `schemaVersion: "1.4"`

`kwcr check … --json` emits one redacted [report](schema/kwcr-report.schema.json) on stdout when available. A CLI exception produces a compact [error](schema/kwcr-error.schema.json) on stderr with `schemaVersion`, `status` (`PARTIAL` or `FAILED`), `exitCode` (2 or 3) and `message`. Both schemas use JSON Schema draft 2020-12.

Read `summary`, `limitations` and `coverage` alongside the verdict. Each finding includes `triggerAnchor`, `impactAnchor`, `evidenceIds`, a guard check and a recommendation. Optional `meta`, `reReview`, `shards` and `suppressedCount` describe scope and reuse.

`usage` tracks tokens and estimated costs. With `unknownBilling`, `knownCostCny` or `knownCostUsd` can give a lower bound. Set `DEEPSEEK_PRICES` to JSON keyed by model with `hit`, `miss`, `output` per million tokens and optional `currency` (`CNY` or `USD`).

<a id="limitations"></a>

## What KWCR does NOT do

KWCR does not edit code, create commits, run builds by default or replace tests, human review and repository-wide secret scanning. A `verified` finding can still be wrong. Truncated searches cannot prove absence. Treat `PARTIAL` and `STALE` as incomplete.

Redacted snippets, background and diagnostics go to the configured endpoint. Unrecognized or split secrets can survive. Review inputs, destinations and archive access before handling sensitive code.

## License

[MIT License](LICENSE)
