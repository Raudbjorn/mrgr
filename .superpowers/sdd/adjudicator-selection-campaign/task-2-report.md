# Task 2 report: resumable per-pair campaign runner

## Delivered

- Added pure H0 prompt construction in `evidence/h0/adjudicator-selection/prompts.ts`, preserving the historical three-arm prompt text and dependency ranking without importing the side-effectful historical runner.
- Added `runner.ts` with an explicit, SHA-validated manifest, pinned clean runtime identity, strict loopback-only endpoints by default, deterministic historical stratified selection, 18/270 plans, dry-run, per-pair locks, O_APPEND JSONL records, resume/key validation, bounded response reads, and request deadlines.
- Added `evidence/h0/_adjudicator_selection_runner.ts`, a thin CLI: `--manifest PATH --pair ID [--dry-run] [--allow-non-loopback]`.
- Records include the campaign/pair, model and runtime identity, cache/server configuration, prompt/triple/arm/repeat/temperature/seed, timing/tokens, decision/citations/schema/channel, and typed failure. Manifest server configuration rejects secret-named fields; endpoints reject credentials, queries, and fragments.
- Added nine focused fixture-server tests. Historical evidence files and production pins were not edited.

## TDD evidence

| Cycle | RED evidence | GREEN evidence |
|---|---|---|
| Initial runner contract | `runner.js` did not exist; focused Vitest invocation failed module resolution. | The initial plan tests passed: compatibility has 18 calls and quality dry-run has 270. |
| CLI | `_adjudicator_selection_runner.js` did not exist; focused Vitest invocation failed module resolution. | CLI dry-run returned JSON `{ planned: 18, completed: 0, skipped: 0 }` and created no record. |
| Historical sampling parity | Compatibility IDs were `triple-7, triple-8, triple-2, triple-29, triple-12, triple-20`, not the historical stratified IDs. | After replacing global shuffle with the copied deterministic stratified algorithm, expected IDs were `triple-21, triple-9, triple-23, triple-18, triple-30, triple-16`. |
| Duplicate planned keys | A corpus with repeated `triple_key` returned a plan successfully. | The same input now returns typed startup failure `planned workload has duplicate record key`. |

## Verification

| Command | Result |
|---|---|
| `pnpm --filter @mrgr/core exec vitest run tests/m1a/adjudicator-selection-runner.test.ts` | Pass: 9 tests. |
| `pnpm typecheck` | Pass. |
| `pnpm test` | Final rerun passed: 30 files, 329 tests. The preceding run had one unrelated pre-existing SQLite temporary-fixture open race (`database is locked`) in `tests/db/concurrency.test.ts`; it passed unchanged on rerun. |
| `git diff --check` | Pass. |

The focused suite covers exact deterministic plans, dry-run, request body/schema, content and reasoning response channels, fabricated citations, typed HTTP and timeout records, resume, pair isolation, duplicate planned keys, and manifest rejection for missing/dirty/non-loopback/unknown/invalid-incumbent identities.

## Not claimed

- No live model, isolated binary, backend, or GPU server was started; fixture-server tests prove the HTTP contract, not runtime/model compatibility or latency.
- No real campaign manifest or run data was produced, and no candidate was ranked or selected. Task 3 remains responsible for aggregation and selection.
- O_APPEND plus the process lock provides one-process resumability; it does not make a stale lock from a killed process self-healing.
