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

## Fix round 1: resume identity and transport hardening

### Delivered

- Every call record now carries `identityDigest`: SHA-256 over canonical campaign stage/configuration, corpus and schema paths/digests, pair endpoint/model/runtime/cache/server configuration, and the exact triple/arm/repeat/temperature/seed conditions. Resume rebuilds the expected digest per planned call and rejects any mismatch before skipping.
- Existing JSONL rows now require the complete exact record shape, valid key and typed response fields, matching whitelisted identity fields, valid decision schema state, nonnegative timing/token values, and the expected digest. In particular, an altered model SHA cannot be silently skipped.
- The raw manifest is recursively scanned for secret-like keys before typed parsing. The persisted manifest/pair identity is rebuilt field-by-field, so unknown top-level, pair, model, runtime, and cache fields never reach records.
- Corpus triples now require a lowercase 40- or 64-hex `merge_sha`.
- HTTP bodies, including non-2xx bodies, are consumed under the same abort deadline and 1 MiB cap. An endless error body is cancelled and recorded as a typed timeout.
- Locks now record PID plus `/proc/<pid>/stat` start ticks. A lock is removed only after the owner is proven absent or PID-recycled; a matching live PID/start identity is refused. Invalid or changing lock metadata is never stolen.
- The runner uses `CAMPAIGN_ARMS` from the campaign contract. Tests assert all 270 exact planned conditions and literal byte-for-byte model messages for every arm.

### RED/GREEN evidence

| Cycle | RED | GREEN |
|---|---|---|
| Resume identity | After a completed compatibility run, changing the selected pair SHA returned success and skipped all rows. | The same run now returns typed startup failure `record identity digest does not match current call`; the fixture server remains at 18 calls. |
| Stale lock | A JSON lock for non-existent PID `999999999` blocked the run. | The stale lock is recovered and all 18 calls complete. |
| Endless 503 body | The runner immediately wrote HTTP failures without consuming the body; the assertion requiring timeout rows failed. | All 18 calls now abort while consuming the error body and record `timeout`, with no unhandled rejections. |

### Fix-round verification

| Command | Result |
|---|---|
| `pnpm typecheck` | Pass. |
| `pnpm --filter @mrgr/core exec vitest run tests/m1a/adjudicator-selection-runner.test.ts` | Pass: 16 tests. |
| `pnpm test` | Pass: 30 files, 336 tests. |
| `git diff --check` | Pass. |

### Not claimed for fix round 1

- The PID/start-tick lock protocol is Linux `/proc` based; no cross-platform advisory-lock implementation was added because Node 22 exposes no built-in `flock` API and no native dependency was introduced.
- Fixture servers prove request cancellation and JSONL behavior only; no isolated runtime, model, or backend was started.

## Fix round 2: coherent resume states and fail-closed `/proc`

### Delivered

- Resume validation now uses an exhaustive `FailureKind` map, accepts only the runner-emittable failure subset, requires nonempty failure messages, and permits `details` only for the exact fabricated-citation shape `{ fabricated: string[] }`.
- Existing rows must now describe a coherent state before they can be skipped: a non-failure requires a schema-valid decision, reason, matching citations, and an answer channel; fabricated citation failures retain that valid decision/channel and verify the exact fabricated identifier list; every other emitted failure has no decision, no citations, and no schema-valid claim (with content-schema failure as the one channel-bearing failure case).
- PID inspection is now explicitly `absent`, `present(start ticks)`, or `unknown`. Lock recovery removes a lock only for proven absence or a different start tick (PID reuse); permission, transient-read, and parse uncertainty refuse the lock and leave it in place.
- Added an injectable process-identity reader for deterministic lock tests. Fixture-server resume tests cover content/reasoning success, HTTP, timeout, transport, both schema failure shapes, ambiguous reasoning, response-shape, and fabricated-citation records.

### RED/GREEN evidence

| Cycle | RED | GREEN |
|---|---|---|
| Unknown failure and contradictory row | New resumed-row regressions exposed that the prior validator accepted arbitrary failure kind/details and a schema-valid row with `decision: null`. | Resume rejects the unknown kind before skip and rejects `schemaValid: true` without a decision; all runner-emitted state combinations resume successfully. |
| `/proc` uncertainty | With a fixture identity reader returning `unknown` for an existing lock owner, the prior lock code treated it like absence and recovered the lock; the focused suite failed (expected refusal, received success). | The same test returns `campaign lock owner identity is unknown; refusing to steal it`, verifies that the original lock remains, and explicit absent/PID-reuse fixtures both recover successfully. |

### Fix-round verification

| Command | Result |
|---|---|
| `pnpm --filter @mrgr/core exec vitest run tests/m1a/adjudicator-selection-runner.test.ts` | Pass: 21 tests. |
| `pnpm typecheck` | Pass. |
| `pnpm test` | Pass: 30 files, 341 tests. |
| `git diff --check` | Pass. |

### Not claimed for fix round 2

- The Linux `/proc` implementation has not been exercised on a host where `/proc` access is denied; that condition is covered through the injected identity reader and is deliberately fail-closed.
- No live model, runtime, GPU backend, or real campaign corpus was used. The fixture servers validate runner transport, persisted-record, and lock semantics only.

## Fix round 3: prompt-exposure integrity on resume

### Delivered

- Resume validation now derives the exact planned call's `exposedIds` and rejects a `failure: null` success if any citation parsed from its decision reason was not exposed by that prompt.
- Fabricated-citation resume validation uses that same unexposed citation list and requires it to be nonempty and exactly equal to `failure.details.fabricated`; parsed-reason citations must still match the persisted citation list.
- Added regressions for a forged schema-valid success with `[source:not-exposed]` and for altered fabricated-citation details. The pre-existing legitimate fabricated-citation fixture continues to resume successfully.

### RED/GREEN evidence

| Cycle | RED | GREEN |
|---|---|---|
| Forged exposed-citation success | The new regression changed a successful row's decision reason and citations to `[source:not-exposed]`; focused Vitest failed because resume returned success. | Resume now returns typed startup failure `existing record success cites identifiers not exposed to its planned prompt`; mismatched fabricated details also reject while legitimate fabricated records resume. |

### Fix-round verification

| Command | Result |
|---|---|
| `pnpm --filter @mrgr/core exec vitest run tests/m1a/adjudicator-selection-runner.test.ts` | Pass: 23 tests. |
| `pnpm typecheck` | Pass. |
| `pnpm test` | Pass: 30 files, 343 tests. |
| `git diff --check` | Pass. |

### Not claimed for fix round 3

- Exposure checks validate the frozen planned prompt construction and its recorded citations; no live model or isolated runtime was started.
