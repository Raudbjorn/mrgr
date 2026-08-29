# H0 rerun — run parameters

> **Historical run receipt:** the six generated 2026-08-29 JSONL files and
> `baselines.json` are not committed here because their complete producer input
> set is not present in this checkout. Use this file with the preserved
> preflight/resume logs as provenance, not as a claim that the run can be
> reproduced from the current tree.

The recorded run executed the redesigned H0 evidence-utility discriminator
after the PR-A/PR-B1/PR-B2/PR-C redesign chain landed at `b87a064`.

## Parameters

- `H0_SUBSAMPLE=30` — 30 triples (15 jq + 15 cli, per-corpus balance from
  Fisher-Yates subsample)
- `H0_REPEATS=3` — 3 repeats per triple/arm, cycled through temperatures
  `[0.0, 0.5, 0.9]` per `_h0_runner.ts:32`
- `H0_SEED=12648430` — 32-bit integer seeding mulberry32 Fisher-Yates
  subsample for reproducibility (`_h0_runner.ts:230-252`)
- `H0_ADJUDICATOR=http://127.0.0.1:8089` (plan default; reaches the pinned
  model after warmup)
- `H0_MODEL_TAG=Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL`
  (model SHA `69cd7578d77dffc0b17e34bad9ef998d08ae0e20ccceef21bad4e7eb3d8c553b`)

## Cost / wall-time

`30 triples × 3 repeats × 3 model arms = 270 LLM calls`. For a future rerun,
set the same `H0_STAMP` and `H0_REPEATS` when invoking `_baselines.ts`; it
derives the exact sampled triple set from the three stamped model-arm files.
Then invoke `_aggregate.ts` with that `H0_STAMP`.

Estimated wall-time: ~13 min plus startup (270 calls × ~3 s). The
Qwen3-Coder-30B-A3B warmup observed at 2026-08-28 ~23:54 UTC took
~21 s of HTTP 503 on `/v1/models` before serving 200.

## Provenance

- Code: `b87a0648c26bbed504a0ed64e9b7ca37b4b8e6d0` (`h0-redesign-merge`).
- The committed preflight and resume logs record the host-local execution.
  Generated run JSONLs, `baselines.json`, and `aggregate.json` are deliberately
  excluded until their full producer input set can be committed together.
