# Agent integration with kwcr

Use `kwcr` as a read-only code review gate before committing or opening a merge request.

## When to run

- After editing code, before committing: `kwcr check --working --json`
- Before committing when only staged changes should be reviewed: `kwcr check --staged --json`
- Before opening a merge request: `kwcr check --range <base>..HEAD --json`
- After fixes, run `kwcr check --range <base>..HEAD --previous auto --json`. Use `--previous <file|auto>` for a trusted report or archive discovery. Never combine it with `--baseline`. Check `reReview.resolutions` for open or worsened blockers even when `findings` is empty. Unverified blockers force an incomplete result.
- Schema 1.4 supports optional `meta` and `reReview`. If a retry or interruption leaves `usage.unknownBilling` true, treat `usage.knownCostCny` or `usage.knownCostUsd`, when present, as a single-currency lower bound.

## Rules for agents

1. Always invoke `kwcr check` with an explicit mode and `--json`. Never run bare `kwcr` without arguments — the interactive mode waits for terminal input and will hang (不要运行不带参数的 kwcr).
2. Set command timeout to at least 180 seconds; a single review usually takes 30–120 seconds.
3. Before parsing the JSON, check that the major version of `schemaVersion` is `1`. Ignore unknown fields for forward compatibility.
4. Provide `DEEPSEEK_API_KEY` (or `KWCR_PROVIDER` + `KWCR_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`) through the environment. Never write the key into the repository, prompts, or logs.
5. Optional flags include `--config FILE` (defaults to `base` `.kwcr.json`), `--baseline FILE` (cannot suppress `secret_leak`), `--diagnostics FILE`, `--sarif`, `--deep` to bypass fast screening, `--resume` to reuse completed units for the same interrupted review, `--no-shard`, and `--max-steps` / `--max-tokens` / `--max-duration`.
6. If the same fix round still exits with `1` after at most 3 re-reviews, stop and hand the remaining findings to the user instead of looping forever.

## Exit code decision table

| Exit | Meaning | Agent action |
| --- | --- | --- |
| `0` | Complete, no verified blocker | Continue |
| `1` | Complete, verified finding at threshold | Read `findings` items with `status=verified` that meet the threshold; fix using `triggerAnchor` / `impactAnchor` / `recommendation`, then re-run |
| `2` | Partial, stale, or interrupted — not a pass | Treat as failed, re-run or hand over to the user |
| `3` | Configuration, Git, or unrecoverable execution failure | Report `message` to the user; do not bypass or invent a workaround |

Additional guidance:

- Findings with `status=suspected` are leads for human verification. They do not block, but tell the user about them.
- When exit code is `2` or `3`, if the output is the failure JSON on stderr, report its `message` to the user.
- Do not commit, push, or approve a change on the basis of a `2` result.
