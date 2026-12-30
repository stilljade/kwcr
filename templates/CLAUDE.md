# kwcr review gate for Claude Code

Before finalizing a code change, use `kwcr` to review the diff and act on its exit code.

## Commands

- After edits, before committing: `kwcr check --working --json`
- Staged-only check before commit: `kwcr check --staged --json`
- Before opening a merge request: `kwcr check --range <base>..HEAD --json`
- After fixes, run `kwcr check --range <base>..HEAD --previous auto --json`. Use `--previous <file|auto>` for a trusted report or archive discovery. Never combine it with `--baseline`. Check `reReview.resolutions` for open or worsened blockers even when `findings` is empty. Unverified blockers force an incomplete result.
- Schema 1.4 supports optional `meta` and `reReview`. If a retry or interruption leaves `usage.unknownBilling` true, treat `usage.knownCostCny` or `usage.knownCostUsd`, when present, as a single-currency lower bound.

## Operating rules

- Always call `kwcr check` with an explicit mode plus `--json`. Do not run bare `kwcr` without arguments; interactive mode hangs waiting for a TTY (不要运行不带参数的 kwcr).
- Allow at least 180 seconds for the command; typical reviews take 30–120 seconds.
- Verify `schemaVersion` has major version `1` before reading the JSON, and ignore unknown fields.
- Pass `DEEPSEEK_API_KEY` (or `KWCR_PROVIDER` with `KWCR_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`) via the environment only. Do not write it into the repo or logs.
- Optional flags: `--config FILE` (`base` `.kwcr.json` is auto-loaded safely), `--baseline FILE`, `--diagnostics FILE`, `--sarif` (mutually exclusive with `--json`), `--deep` to bypass fast screening, `--resume` to reuse completed units for the same interrupted review, `--no-shard`, and `--max-steps` / `--max-tokens` / `--max-duration`.
- Cap re-review loops at 3 fix rounds; if exit code `1` persists, stop and present the remaining findings to the user.

## Exit codes

- `0`: continue.
- `1`: read `findings` where `status=verified` and severity meets the threshold; apply fixes guided by `triggerAnchor`, `impactAnchor`, and `recommendation`, then re-run.
- `2` (PARTIAL / STALE / interrupted): never treat as a pass; re-run or escalate to the user.
- `3` (execution failure): report the `message` to the user and do not bypass the failure.

Treat `status=suspected` findings as non-blocking leads and mention them to the user. On failure, stderr may contain a JSON object with `schemaVersion`, `status`, `exitCode`, and `message`; surface `message` to the user.
