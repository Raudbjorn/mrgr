# Unblock — corrected plan for M1a P1/P2 closure

**Supersedes** the execution sections (§ Deliverables A–C, Tasks 1–3) of
`.docs/research-next-phase.md`. The frame, source inventory, and disqualification
analysis of that document stand. Its Task 1 design does not.

**Date:** 2026-08-28 · **Branch:** `next-step` · **HEAD:** `085ad4f`

---

## 1. Verdict on the four reported blockers

Three of the four were real readings of the **wrong input set**. One is real and small.

| # | Reported blocker | Status | Basis |
| --- | --- | --- | --- |
| 1 | `RunConfig = {model, parameters}` contradicted by `{arm, modelName, modelSha, config}` | **Moot** | The real `RunConfig` is a field-for-field match to `evidence/h0/runs/*.jsonl`. The mismatch was in the plan's citation, not in the data. |
| 2 | `decision: "loaded"` rejected by the `run_result` CHECK | **Moot** | `"loaded"` was only ever needed because Task 1 invented a synthetic run to represent a *load*. Real run data exists with real decisions, all inside the CHECK set. |
| 3 | `RunStore.list()` / `resultsFor()` do not exist | **Trivial** | `listResults(runId)` exists. `run-store.ts` is not carried; add an additive `list(): DbResult<RunConfigRow[]>` or write the test against `listResults`. Decision below. |
| 4 | Evidence-bundle FK chain has no parents for materialized triples | **Dead** | The FK parents are on disk in the same directory. `evidence/h0/scan-*.jsonl` (3,285 schema-v2 corpus records) carry `repository`, `merge`, `baselineId`, `conflictPaths`, `conflictRegions`. Import the corpus first and every parent exists. |

**Failure mode, so the next reader does not re-derive it.** The blocker report was
scoped to `triples-*.jsonl` because Deliverable A named them as the sole input. It
never looked at `scan-*.jsonl` sitting beside them. The triples are a *derived slice*
of the scan records, not an independent artifact. Nothing had to be invented; the
data had to be read.

### 1.1 Provenance defect in the source plan (fix this or it regenerates)

`.docs/research-next-phase.md:247` states:

> `RunConfig` (`packages/core/src/db/run-store.ts:8-13`) is `{model: string, parameters: Record<string, unknown>}`

`packages/core/src/db/run-store.ts:8-13` says:

```ts
export interface RunConfig {
	arm: string;
	modelName: string | null;
	modelSha: string | null;
	config: unknown; // JSON-serializable
}
```

The same line claims `RunResultRecord` (`:15-30`) is `{run_id, ordinal, decision,
haltReason, schemaValid, payload}`. It is not; there is no `ordinal` and no
`payload`. **Source S25 (`§ source inventory`, line 471) is false as cited.**
Correct that row and line 247, or the next agent regenerates the identical phantom
blockers from the identical citation.

---

## 2. Receipts — the "blocked" pipeline, run end to end

Every command below was executed on this checkout at `085ad4f`, with `$DB` and the
sidecar paths pointing at a session scratchpad rather than `/tmp`; the block is
written with `/tmp` so it is runnable as-is, and the substitution is the only
difference. Scratchpad paths are session-scoped, so regeneration commands are given
and nothing below depends on those files surviving.

```bash
pnpm -r build
DB=/tmp/mrgr-h0.db; rm -f "$DB"
node packages/core/bin/mrgr-db.mjs init --db "$DB"
node packages/core/bin/mrgr-db.mjs import --db "$DB" --corpus evidence/h0/scan-jq-diff3.jsonl
node packages/core/bin/mrgr-db.mjs import --db "$DB" --corpus evidence/h0/scan-cli-diff3.jsonl
node packages/core/bin/mrgr-evidence.mjs evidence/h0/scan-jq-diff3.jsonl  --out /tmp/ev-jq.jsonl
node packages/core/bin/mrgr-evidence.mjs evidence/h0/scan-cli-diff3.jsonl --out /tmp/ev-cli.jsonl
node packages/core/bin/mrgr-db.mjs import --db "$DB" --evidence /tmp/ev-jq.jsonl
node packages/core/bin/mrgr-db.mjs import --db "$DB" --evidence /tmp/ev-cli.jsonl
node packages/core/bin/mrgr-db.mjs verify --db "$DB"; echo "VERIFY_EXIT=$?"
```

Observed:

```
import: imported=89   skippedDuplicate=0 failed=0
import: imported=3196 skippedDuplicate=0 failed=0
evidence records: ok=447 failed=2 skipped=0
evidence records: ok=531 failed=9 skipped=0
import: imported=449  skippedDuplicate=0 failed=0
import: imported=540  skippedDuplicate=0 failed=0
verify ok
meta=3 repository=2 baseline=1 corpus_record=3285 merge_base=3287
conflict_path=354 conflict_region=989 evidence_bundle=989 evidence_dep=20212
blob=3091 ledger=0 run=0 run_result=0
VERIFY_EXIT=0
```

`VERIFY_EXIT` was measured with `verify` as the last command in the pipeline
(`… >/dev/null 2>&1; echo $?`). An earlier transcription of this receipt read `$?`
after a `| tail -20` and was therefore reporting `tail`'s status, not `verify`'s;
that is corrected here. The status above is `verify`'s own.

`corpus → mrgr-db → evidence bundle → verify` — the plan's own executive verdict —
**already runs today**, with real preimages and real dependency graphs, using only
shipped CLIs. `verify` includes `PRAGMA foreign_key_check`; it passed.

### 2.1 Denominators (stated, not implied)

| Set | n | Composition |
| --- | --- | --- |
| `conflict_region` | 989 | 898 `exact` + 80 `ambiguous` + 11 `unsupported-structural` |
| `evidence_bundle` | 989 | 978 `ok` + 11 `failed` (the 11 `unsupported-structural`) |
| Committed triples | 898 | `triples-jq` 377 + `triples-cli` 521 |
| `ok` bundles with **no** committed triple | 80 | all `localization_status='ambiguous'`, `resolution_class='ambiguous'` — `triple_key` is `NULL` by schema CHECK, so no triple can exist for them |

**The identity:** the 898 committed triples are exactly the `conflict_region` rows
with `localization_status = 'exact'`. Join on
`(repository_id, merge_sha, baseline_id, path, ordinal)`: **898/898 matched, 898/898
`triple_key` byte-equal.** Zero unmatched in either direction.

`ok` bundles by resolution class: `novel` 395, `ours` 338, `theirs` 94, `deleted` 43,
`base` 28 (= 898), plus 80 `ambiguous`.

### 2.2 One recorded delta: trailing newline (rule verified on all 2,694 sections)

Hunk text from the producer and hunk text in the committed triples differ by at most
one character. Checked over **every** section of **every** matched region — 898
regions x 3 sections = 2,694 comparisons, not a sample:

| Relation | n | Condition |
| --- | --- | --- |
| `triple[sec] == producer[sec] + "\n"` | 2,540 | producer section non-empty |
| `triple[sec] == producer[sec]` | 146 | producer section is `""` (base 83, theirs 33, ours 30) |
| `triple[sec] is null` | 8 | producer section is `""`, always `base` |
| anything else | **0** | — |

**The rule, stated exactly:** a non-empty producer section appears in the triple with
exactly one trailing `\n` appended; an empty producer section appears as `""` or as
`null`. No other difference occurs anywhere in the corpus — no CRLF, no leading
whitespace change, no re-joined section.

```
db  tail: 'ser.y jv_utf8_tables.h lexer.l'
tri tail: 'er.y jv_utf8_tables.h lexer.l\n'
```

Tier 2 asserts that rule as written above. It does not `.strip()` and call the result
equal.

**Secondary observation:** the empty-`base` case is represented two ways by the H0
triple builder — `""` 83 times and `null` 8 times — for what is the same producer
output. That is a builder inconsistency, not a producer one, and it lands on `base`
only, which is where `docs/findings/F2` (add/add conflicts emit an empty base section)
already points. Not repaired here; recorded.

### 2.3 `runs/*.jsonl` maps onto `run` / `run_result` without adaptation

135 rows (3 arms × 45 triples × 3 runs), one shape:

| JSONL field | Destination |
| --- | --- |
| `arm` | `RunConfig.arm` |
| `model.name` / `model.sha` | `RunConfig.modelName` / `modelSha` |
| `triple_id` | `RunResultRecord.tripleId` |
| `run` | `runIndex` (observed 1, 2, 3 — all ≥ 1) |
| `decision` | `decision` (observed `compose` 61, `keep_ours` 28, `keep_theirs` 46 — all inside the CHECK set) |
| `halt_reason` | `haltReason` (0 halts; 0 halt-without-reason) |
| `reason_text`, `input_tokens`, `output_tokens`, `duration_ms`, `schema_valid` | same-named fields |

**The one real schema gap:** `evidence_ids_quoted` and `fabricated_ids` have no
column, and `RunResultRecord` has no `payload`. Do **not** add a column and do **not**
bump the schema — that is outside the capability ceiling. Record the absence (§3,
Task 3).

**A finding while confirming this:** the 23 rows with non-empty
`evidence_ids_quoted` and the 23 rows with `fabricated_ids = true` are the **same 23
rows** (set equality confirmed). Every row that quoted an evidence ID fabricated it.
That belongs in the debt record, not dropped with the fields.

---

## 3. Corrected task list

### Task 1 — H0 smoke, split into a portable tier and a host-local tier

The mirrors `/home/svnbjrn/rsrch/semantic-merge/local/{jq,cli-cli}` are **outside this
checkout**. §2 proves the git-dependent path works *on this host*; it does not make it
runnable on a fresh clone, another host, or CI. The original plan's preference for
reading on-disk triples was groping at this. Split accordingly.

**Tier 1 — portable, no git, no invention.** `packages/core/src/m1a/h0-smoke.ts`
+ `bin/mrgr-h0-smoke.mjs`.

- Import `evidence/h0/scan-{jq,cli}-diff3.jsonl` via `importCorpusJsonl`.
- Assert the set of `conflict_region` rows with `localization_status='exact'` equals
  the set of committed triple keys — both directions, 898/898, plus `triple_key`
  byte-equality.
- Assert the **`conflict_region` composition** of §2.1 exactly: 989 total = 898
  `exact` + 80 `ambiguous` + 11 `unsupported-structural`. Tier 1 imports the corpus
  only, so `evidence_bundle`'s 978 ok / 11 failed split is **not** visible to it and
  is asserted in tier 2, not here.
- `mrgr-db verify` exits 0 — measured as `verify`'s own status, not a pipeline's.
- This alone satisfies *materialization propagation* and *focused schema snapshot*:
  no git, no preimage problem, no `evidence_bundle` synthesis.

**Tier 2 — host-local, git-dependent, skips loudly.**

- Preflight: for each distinct `repository.id`, `git cat-file -t <merge_sha>` on one
  record. On failure, **record a skip with its reason** (`mirror-unavailable`, the
  path, the git error) and exit 0 with the skip printed. Never silently pass.
- On success: produce bundles through the producer, then assert (a) the
  `evidence_bundle` split 989 = 978 `ok` + 11 `failed`, and (b) hunk equality against
  the committed triples under the **exact rule of §2.2** over all 2,694 sections —
  non-empty producer section plus one `\n`, empty producer section as `""` or `null`,
  zero exceptions permitted.
- Record provenance: mirror absolute paths + `git --version`.
- This keeps Deliverable A alive under the source plan's STOP condition (5).

**Not done:** no corpus-record synthesis, no fabricated preimages, no
`decision: "loaded"`, no schema bump.

### Task 2 — `--db` flag on `mrgr-evidence`

Unchanged from the source plan, and now the **only genuinely-undone code item**. It is
load-bearing for tier 2: it removes the sidecar hop shown in §2.

- `--db PATH`, mutually exclusive with `--out`; branch to `EvidenceStore.append`,
  resume via `EvidenceStore.resumeKeys()`.
- **B1 oracle:** `/tmp/ev-jq.jsonl` and `/tmp/ev-cli.jsonl` from §2 are the reference
  for "`--db` produces the same rows as sidecar→import". They are regenerated by the
  two `mrgr-evidence … --out` lines in §2; the test regenerates rather than depending
  on a surviving file. Expected: `ok=447 failed=2` (jq), `ok=531 failed=9` (cli).
- B2: `--db` + `--out` together → exit 2. B3: `--db` at a nonexistent dir → exit 2.
- `m1a/cli.ts` is not in `scripts/carried.sha256`; in scope.

### Task 3 — H0 runs into `run` / `run_result`

- `packages/core/src/m1a/h0-aggregate.ts`: one `createRun` per arm (3 runs), one
  `appendResult` per row (135 results), direct field mapping per §2.3. No adaptation
  layer, no payload.
- **Ledger `debt` record**, one per load, naming what the schema cannot hold:
  `evidence_ids_quoted` and `fabricated_ids` dropped; 23 rows carried each; the two
  sets are identical. Absence recorded, not silent.
- **Blocker 3 decision:** add `RunStore.list(): DbResult<RunConfigRow[]>` — additive,
  `run-store.ts` is not carried, and the smoke needs to assert "one run row per arm"
  without knowing the three derived ids in advance. Test A2 from the source plan then
  reads `list()`, and `parameters.triples === 3` becomes `arm` set equality.

---

## 4. What this plan does not claim

- **No H0 verdict.** The runner's five reviewed defects are not repaired. Persisting
  135 decisions makes them queryable; it does not make them correct.
- **Tier 2 proves reproduction on this host only.** `/home/svnbjrn/rsrch/semantic-merge/local/*`
  is outside the checkout and is not under this repo's manifest. A green tier 2 on
  another machine is not established by anything here.
- **The 80 ambiguous bundles have no triple oracle.** They round-trip and verify; they
  are not checked against any independent artifact, because none exists.
- **`verify` is `integrity_check` + `foreign_key_check` + version + blob digests.** It
  is not a semantic check that the bundles describe the merges they claim to.
- **The trailing-newline delta is characterized, not explained.** The rule holds over
  all 2,694 sections, but which side is right was not determined, and neither was why
  the builder writes empty `base` as `""` 83 times and `null` 8 times.
- **New state:** a `mrgr-h0-smoke` bin and its DB output. No new runtime dependency.
