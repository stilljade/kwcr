---
name: kwcr-review
description: Run the kwcr read-only code review gate after modifying code, before committing or opening a merge request, or whenever the user asks for a code review. Handles exit codes 0/1/2/3, verified versus suspected findings, schemaVersion checks, and bounded re-review loops.
---

# kwcr review gate

Use this skill when code has just been edited, before a commit or merge request, or when the user explicitly requests a code review.

## Recommended commands

- After edits, before committing: `kwcr check --working --json`
- Staged changes only before committing: `kwcr check --staged --json`
- Before opening a merge request: `kwcr check --range <base>..HEAD --json`
- After fixes, run `kwcr check --range <base>..HEAD --previous auto --json`. Use `--previous <file|auto>` for a trusted report or archive discovery. Never combine it with `--baseline`. Check `reReview.resolutions` for open or worsened blockers even when `findings` is empty. Unverified blockers force an incomplete result.
- Schema 1.4 supports optional `meta` and `reReview`. If a retry or interruption leaves `usage.unknownBilling` true, treat `usage.knownCostCny` or `usage.knownCostUsd`, when present, as a single-currency lower bound.

## Required behavior

1. Always pass an explicit review mode and `--json`. Never run bare `kwcr` with no arguments — its interactive mode waits on the terminal and hangs (不要运行不带参数的 kwcr).
2. Set the command timeout to at least 180 seconds; reviews typically take 30–120 seconds.
3. Check that `schemaVersion` starts with major version `1` before using the JSON, and ignore unknown fields.
4. Keep `DEEPSEEK_API_KEY` (or `KWCR_PROVIDER` + `KWCR_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`) in the environment. Never commit it to the repository or print it in logs.
5. Optional flags: `--config FILE` (safe `base` `.kwcr.json` auto-discovery), `--baseline FILE` (never suppresses `secret_leak`), `--diagnostics FILE`, `--sarif` (exclusive with `--json`), `--deep` to bypass fast screening, `--resume` to reuse completed units for the same interrupted review, `--no-shard`, and `--max-steps` / `--max-tokens` / `--max-duration`.
6. After at most 3 re-review rounds for the same fix set, if exit code is still `1`, stop and leave the remaining findings for the user to decide.

## Exit code actions

- `0`: pass — continue.
- `1`: inspect `findings` with `status=verified` at the selected threshold; fix using `triggerAnchor`, `impactAnchor`, and `recommendation`, then re-review.
- `2`: PARTIAL, STALE, or interrupted — not a pass; re-run or hand over to the user.
- `3`: execution failure — report the `message` to the user; do not work around it.

Findings with `status=suspected` are non-blocking leads for human verification; summarize them for the user. If the command exits `2` or `3` with stderr JSON, report its `message` verbatim after redaction.
