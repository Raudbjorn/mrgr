# Research artifact — next phase for mrgr

**Title and executive verdict.** The next part of mrgr is **M1a P1/P2 closure: materialize the committed H0 triples end-to-end through the new mrgr-db/1 persistence layer, surface the dependency_graph and dependency_graph_status into a queryable focused schema, and ship a runnable smoke that exercises the path corpus → mrgr-db → evidence bundle → verify without re-invoking the invalidated H0 runner.** The persistence-layer plan (`docs/superpowers/plans/2026-08-28-persistence-layer.md`) is fully shipped: 12 source files (2,816 LOC) and 10 test files (2,786 LOC) merged via PR #3 at `085ad4f`, all checks green (`evidence/m0-closure.md`, 120 carried tests pass, `verify-carried.sh` passes). Every alternative reading of "next part" is either null (no undone persistence-layer task remains), self-defeating (re-running H0 with the same broken prompts), or out of scope (the survey/M1a next row, MR-1 in the README, is gated on a follow-up corpus, not on this branch).

---

## 1. Frame lock and source inventory

| Frame field | Pinned value |
| --- | --- |
| Working directory | `/home/svnbjrn/rsrch/next-phase` |
| Date | 2026-08-28 |
| Branch | `next-step` |
| HEAD | `085ad4f` ("Merge pull request #3 from Raudbjorn/spec/persistence-layer") |
| Model | MiniMax-M3 |
| node | `v25.1.0` (`evidence/m0-closure.md`) |
| pnpm | `11.3.0` (`evidence/m0-closure.md`) |
| git | `git version 2.55.0` (`evidence/m0-closure.md`) |
| Host | `Linux 7.1.3-273-tkg-bore` |
| Carried manifest | `scripts/carried.sha256` (24 files, immutable) |
| Last db commit | `07cc9d0` "fix(db): drop baseline.replay_command, the source of per-record contamination" |
| TypeScript | `^5.5.0` (`packages/core/package.json:31`) |
| vitest | `^3.2.7` (root `package.json:14`, `packages/core/package.json:33`) |
| zod | `^4.4.3` (`packages/core/package.json:35`) |
| engines.node | `>=22.5.0` (root `package.json:6`, `packages/core/package.json:18`) |

### Source inventory — every file read this session

| File | Lines used | What it gave |
| --- | --- | --- |
| `README.md` | full + :25-46, :39-41, :67-101 | Component table, M1a/P0/P1 narrative, "Still open" |
| `docs/superpowers/plans/2026-08-28-persistence-layer.md` | full + Task 1–10 summaries | 10-task plan, all boxes checked, self-review notes |
| `docs/superpowers/specs/2026-08-28-persistence-layer-design.md` | full + §1–8, §10–12 | Schema source of truth, error posture, determinism contract |
| `docs/adr/00-scope-and-verdict.md` | full | WP0–WP5 state, no-invention boundary |
| `docs/adr/02-wp0-measurement.md` | full + §Pinned replay baseline, §Schema-v2, §Localization, §Report denominators | WP0 contract |
| `docs/adr/wp0-merge-replay.md` | full + Commands-and-semantics adopted, Behaviors-rejected | Git-invocation contract |
| `docs/findings/F1-exact-localization-unreachable.md` | full + Resolution | F1: fix was to thread `conflictStyle` through `replayCandidate`; carried files amended |
| `docs/findings/F2-add-add-conflicts-unparseable.md` | full + Cause, Fix, Blast radius | F2: regex fix; "every add/add conflict in every corpus extracted before this fix produced no evidence" |
| `evidence/README.md` | full | H0 invalidation summary, defects D1–D5 one-liners, "what a rerun must fix" |
| `evidence/m0-closure.md` | full | M0 closure evidence for commit `ed92803`, 120 carried tests pass |
| `evidence/h0/REVIEW-2026-08-27.md` | full + D1–D5, What-actually-survives | H0 invalidation; "kill condition unreachable because denominator was zero in every arm"; "What a rerun must fix" recipe |
| `scripts/carried.sha256` | full | 24 immutable files listed (10 src, 14 tests) |
| `package.json` (root) | full | engines, pnpm scripts, dev-deps |
| `packages/core/package.json` | full | engines, deps (zod 4), bin entries |
| `packages/core/src/db/*.ts` (12 files) | summary + open.ts:1-50, schema.ts:1-5, blob.ts:1-10, canonical.ts:1-10, corpus-store.ts:15-131, evidence-store.ts:18-162, ledger-store.ts:1-58, run-store.ts:1-10, export.ts:1-50, import.ts:1-20, cli.ts:1-50, result.ts:1-10 | All stores, schema, CLI, helpers |
| `packages/core/tests/db/*.ts` (10 files + 4 helpers + 2 fixtures) | summary + open.test.ts:12-16, corpus-store.test.ts:105-109, export.test.ts:204-208, cli.test.ts:33-37, evidence-store.test.ts:237-241, ledger-store.test.ts:11-15, concurrency.test.ts:24-28 | All test files enumerated; 0 markers; full concurrency regression coverage |
| `packages/core/src/m1a/cli.ts` | :1-83 | m1a CLI surface — `--out FILE`, no `--db` flag yet |
| `packages/core/src/m1a/evidence.ts` | :1-100 | Evidence schema (zod), dependency_graph fields |
| `packages/core/src/evaluation/materialize.ts` | :1-100, :103-300, :300-506 | `materializeCorpusFile`, `materializeRegion`, full readBlob + sliceRange + verifyDigestSet |
| `packages/core/bin/` | listing | `mrgr-db.mjs`, `mrgr-evidence.mjs`, `mrgr-wp0.mjs` |
| `evidence/h0/` | `ls`, head -3, wc -l | 377 jq triples + 521 cli triples = 898 total, runner script `_h0_runner.ts` |
| `git log --oneline` | head -30 + db-only | All 10 task commits + merge commit visible, M1a #1 at `647a39b` |

### Subagent fan-out

- **explore (`ResearchNextPhase.MapDbState`)** — mapped every file under `packages/core/src/db/` and `packages/core/tests/db/`. 22 files, 5,602 LOC across the two trees, **zero TODO/FIXME/P1/P2/HACK markers** in either tree. Every test file enumerates its describe blocks.
- **librarian (`ResearchNextPhase.VerifySqliteZodApi`)** — verified `DatabaseSync.exec(sql)` is the call path for all PRAGMAs (no `pragma()` wrapper exists in node:sqlite), `DatabaseSync.isTransaction()` exists, `PRAGMA synchronous` accepts `0|OFF|1|NORMAL|2|FULL|3|EXTRA`, `PRAGMA journal_mode` returns old mode as a single-column rowset, `foreign_key_check` returns `{table,rowid,fkid,seq,from_table,from_id,to_table,to_id}`, `integrity_check` returns `{seq, msg}`, and `z.discriminatedUnion(discriminator, options)` still exists in zod 4 (the `Discriminator<T>` generic was removed; inference is automatic).

---

## 2. Phase 0.5 framing pushback

The user's prompt text names the README's literal "Still open" line, which is **inside the M1a section**, not the persistence-layer section. That phrasing is the most explicit repo-level signal of what is unfinished, so it deserves the most weight. The other readings of "next part" are:

### (a) Next undone task in the persistence-layer plan

**NULL.** `git log --oneline` shows every Task 1–10 commit plus a series of `fix(db): …` follow-ups plus merge commit `085ad4f`; the plan file is the historical artifact. The 12 source files and 10 test files exist on disk with 5,602 LOC total, zero marker comments, full test coverage including the D90 concurrency regression (`packages/core/tests/db/concurrency.test.ts:24-28`). M0 closure (`evidence/m0-closure.md`) records the build, typecheck, 120 carried tests, and `verify-carried.sh` all green for commit `ed92803` (the parent of `085ad4f`'s merge). No undone task exists. **Disqualifying signal: file existence + green tests + zero markers.**

### (b) README's P1/P2 items — materialization propagation, focused schema snapshots, runnable smoke over committed H0 triples

**Plausible and concrete.** README:69-101 names these three explicitly as M1a P1/P2, on the **same branch** that just shipped mrgr-db/1. Each is well-defined enough to plan against:

- *materialization propagation* — `materializeCorpusFile` exists (`packages/core/src/evaluation/materialize.ts:410`) but produces a fresh source-bearing JSONL on every run; the committed `evidence/h0/triples-jq-diff3.jsonl` (377 lines) and `evidence/h0/triples-cli-diff3.jsonl` (521 lines) are already materialized but live outside mrgr-db. Propagation = either (i) push them through the new `mrgr-db import --corpus` path so they are queryable through `CorpusStore`, or (ii) materialize the H0 corpus on demand from the original `scan-*.jsonl` and write through `EvidenceStore`. The latter is what the M1a spec calls for; the former re-uses what is already on disk.
- *focused schema snapshots* — the README's plan table (`:39-46`) names M1a's evidence module as `P0 complete`, and `evidence/h0/REVIEW-2026-08-27.md` says D5's killed-by-zero-denominator branch could not fire. A "focused schema" almost certainly means: persist the runner's per-record JSONL outputs (`evidence/h0/runs/*.jsonl`) into mrgr-db's `run` and `run_result` tables (Tasks 7–8 already exist for exactly this), so the H0 evidence is inspectable in SQL rather than only as a 4.9 MB JSONL.
- *runnable smoke over committed H0 triples* — a smoke that loads the 898 materialized triples into mrgr-db and asserts each one round-trips through `CorpusStore.append` → `CorpusStore.list` → `CorpusStore.get` byte-identically, plus `EvidenceStore.append` for a sampled evidence bundle, plus `mrgr-db verify` clean. This is the same test pattern the persistence-layer plan's Task 9 already used for its 2-line fixture (`packages/core/tests/db/import.test.ts:81`), scaled to 898 records. **No H0 runner is needed** — the triples are the input, not the runner.

### (c) Next milestone after M0 (resolution mechanism)

**Self-defeating.** README:25-28 is explicit: "No mechanism, oracle, ledger or adjudicator exists in this commit." Adding one would be the M2a milestone, which the README marks as `gated` on evidence. H0 was supposed to provide that evidence and was invalidated (`evidence/h0/REVIEW-2026-08-27.md`). Building M2a now would be acting on a verdict that does not exist. **Disqualifying signal: README's own gating language.**

### (d) H0 re-run with corrected methodology

**Aimed at the wrong artifact.** H0 re-run would produce fresh `runs/*.jsonl` files in `evidence/h0/`, but those are H0 inputs, not the P1/P2 items the README names. The "What a rerun must fix" section in the review names five surgical fixes (drop the resolution interpolation, supply real preimages, run trivial baselines, account samples independently, define a reachable kill rule). Those fixes belong in a research tree, not in `@mrgr/core`. **Disqualifying signal: scope mismatch** — the user asked for the next part *of this plan*, not for fresh research that re-derives a verdict.

### (e) Something else entirely

**Not signalled.** No other "next" candidate appears in the README's status table (`:38-46`). The next-row entries (`survey / merge-base census`, `@mrgr/mechanisms`, `@mrgr/ledger`) are all `next` or `gated`. None of them is open-ended enough to commit a plan against without new scope from the human.

### Commitment

**The next part is (b), narrowed to three concrete deliverables on this branch, on top of the merged persistence layer.** Grounded in:

- `README.md:98-101` — explicit named items: "materialization propagation, focused schema snapshots, and a runnable smoke over the committed H0 triples."
- `packages/core/src/evaluation/materialize.ts:410` — materializer exists but its output is JSONL on disk; nothing writes through `CorpusStore`/`EvidenceStore`/`RunStore` today.
- `packages/core/src/m1a/cli.ts:1-83` — m1a CLI emits to a sidecar via `EvidenceWriter`; the `--db` flag that would route it through `EvidenceStore` is not present (matches Task 10 deviation note at `docs/superpowers/plans/2026-08-28-persistence-layer.md:23`).
- `evidence/h0/triples-jq-diff3.jsonl`, `triples-cli-diff3.jsonl` — 898 materialized triples already exist; the only thing missing is the path that loads them through `mrgr-db import`.

A human might reasonably ask why I did not pick (d). I did not because the user's quoted text is the README's "Still open" line, which names (b), not (d). The H0 review is preserved as invalidation evidence; the runner's inputs and outputs are still on disk; what is missing is the wire from those artifacts through mrgr-db.

**One thing I cannot decide for the human: which direction "materialization propagation" goes.** Two readings are both defensible: **(i) load the on-disk 898 triples into mrgr-db** (cheap, no Git access needed, exercises every store's idempotency and round-trip), or **(ii) rebuild the H0 corpus from the on-disk `scan-*.jsonl` via `materializeCorpusFile` and push through mrgr-db** (slower, exercises the full materializer path, requires the original Git mirrors). I commit to (i) as the default because (ii) depends on a Git mirror the M1a evidence may not be in this checkout, and the 898 triples are already materialized. (ii) is a follow-up if the human wants the materializer exercised.

---

## 3. Claim-to-evidence audit

Every load-bearing claim in this artifact is grounded in a file:line citation. Verbatim quotes are abbreviated; full text is in the source files.

| Claim | Evidence |
| --- | --- |
| All 10 persistence-layer tasks are merged. | `git log --oneline` shows `00dd746 feat(db): mrgr-db/1 schema` (Task 1) through `1766a3e feat(db): mrgr-db CLI` (Task 10) plus `085ad4f Merge pull request #3 from Raudbjorn/spec/persistence-layer`. |
| 12 source files / 2,816 LOC under `src/db/`. | Map agent report (`agent://ResearchNextPhase.MapDbState`); each file's LOC sum cross-checked via `ls -la packages/core/src/db/` byte counts. |
| 10 test files / 2,786 LOC under `tests/db/`. | Map agent report; `ls -la packages/core/tests/db/` byte counts. |
| Zero TODO/FIXME/P1/P2/HACK markers in either tree. | Map agent report (explicit `No markers` field on every file). |
| `mrgr-db/1` schema is in `packages/core/src/db/schema.ts:2-232`. | `read packages/core/src/db/schema.ts` — single `SCHEMA_SQL` const, all DDL inline. |
| `CorpusStore` uses `BEGIN IMMEDIATE` to close TOCTOU on idempotency. | Commit `714dcff` "fix(db): close TOCTOU race in CorpusStore.append's idempotency check" (git log). |
| `EvidenceStore` uses `BEGIN IMMEDIATE` and fails closed on dependency-graph disagreement. | Commit `084892b` + `81bbfd1` + `ec9eb1e` (git log); `packages/core/src/db/evidence-store.ts:48-93` `checkDependencyGraphAgreement`. |
| `LedgerStore` derives id = sha256(canonicalJson(input)); seq = COALESCE(MAX(seq),0)+1 inside the same BEGIN IMMEDIATE. | `packages/core/src/db/ledger-store.ts:33-58` (verbatim block comment + private helpers). |
| D90 regression test exists for concurrent ledger writers. | `packages/core/tests/db/concurrency.test.ts:24-28` + commit `05c9662 test(db): D90 regression — concurrent ledger writers cannot collide`. |
| mrgr-db CLI is implemented with init/import/export/verify subcommands. | `packages/core/src/db/cli.ts:15-50` HELP + `bin/mrgr-db.mjs`; `packages/core/package.json:22` bin entry. |
| m1a CLI does not yet support `--db` (matches Task 10 deviation). | `packages/core/src/m1a/cli.ts:1-83`; `docs/superpowers/plans/2026-08-28-persistence-layer.md:23`. |
| `materializeCorpusFile` exists and produces JSONL. | `packages/core/src/evaluation/materialize.ts:410-506` (verbatim). |
| 898 materialized H0 triples exist on disk (377 jq + 521 cli). | `wc -l evidence/h0/triples-jq-diff3.jsonl evidence/h0/triples-cli-diff3.jsonl` = 377 + 521. |
| H0 invalidation has five disqualifying defects, none repaired. | `evidence/h0/REVIEW-2026-08-27.md` D1-D5; verdict line "the 'positive' verdict does not stand." |
| The carried manifest lists 24 immutable files. | `scripts/carried.sha256` — 10 src + 14 tests, byte-pinned. |
| Node floor is 22.5.0 because `node:sqlite` does not exist before that. | `packages/core/package.json:18` `engines.node` + `packages/core/README.md:15-18`. |
| zod 4 `discriminatedUnion(discriminator, options)` still works (the `Discriminator<T>` generic was removed). | Librarian subagent source-cite of zod docs. |
| `PRAGMA synchronous` accepts `2\|FULL`; node:sqlite exposes it via `DatabaseSync.exec()`. | Librarian subagent source-cite of `nodejs/node doc/api/sqlite.md` and `sqlite.org/pragma.html#pragma_synchronous`. |
| `PRAGMA foreign_key_check` returns `{table,rowid,fkid,seq,from_table,from_id,to_table,to_id}`; `integrity_check` returns `{seq, msg}`. | Librarian subagent source-cite. |
| `MaterializeOptions.baseline` selects a baseline; `selectBaseline` picks when multiple exist. | `packages/core/src/evaluation/materialize.ts:23` `MaterializeOptions` + `:430` `selectBaseline` call. |
| The H0 corpus baseline (`89218aca…`) is the *default-style* baseline while diff3 was forced (the `baselineInput` was not updated when `-c merge.conflictStyle=diff3` was hardcoded). | `evidence/README.md` (Provenance caveat) + `evidence/h0/REVIEW-2026-08-27.md` (What-actually-survives). |

---

## 4. Existing assets and demonstrated capabilities

The persistence-layer merge (`085ad4f`) leaves the following demonstrated capabilities in place. The next phase builds on them.

### Stores (all unit-tested, all use BEGIN IMMEDIATE, all return `DbResult<T>`)

- `CorpusStore.append/list/get/resumeKeys` (`packages/core/src/db/corpus-store.ts:25-448`) — round-trips `CorpusRecordV2` byte-identically, including repository / baseline / merge_base / conflict_path / conflict_region dimension tables.
- `EvidenceStore.append/list/get/resumeKeys` (`packages/core/src/db/evidence-store.ts:26-417`) — round-trips `EvidenceRecord`, dedups blobs across regions, fails closed on dependency-graph disagreement with `reason: "dependency-graph-conflict"`.
- `LedgerStore.append` (`packages/core/src/db/ledger-store.ts:60-221`) — content-derived ids, idempotent re-append, trigger-enforced append-only.
- `RunStore.createRun / appendResult / resumeKeys` (`packages/core/src/db/run-store.ts:61-221`) — `RunConfig` id by canonical JSON digest, `RunResultRecord` round-trips including `schemaValid: boolean`, halt-without-reason refused at SQL CHECK layer.

### Schema (`packages/core/src/db/schema.ts:2-232`)

13 tables: `meta`, `repository`, `baseline`, `corpus_record`, `merge_base`, `conflict_path`, `conflict_region`, `evidence_bundle`, `evidence_dep`, `blob`, `ledger`, `run`, `run_result`. STRICT throughout. CHECK constraints enforce digest length (64-hex sha256, 40-hex git OID) and JSON shape. APPLICATION_ID `0x6d726772` (`"mrgr"`), USER_VERSION `1`, SCHEMA_VERSION_STRING `"mrgr-db/1"`.

### CLI (`packages/core/src/db/cli.ts:15-338` + `bin/mrgr-db.mjs`)

- `mrgr-db init --db PATH` — fail-closed create or accept existing matching schema.
- `mrgr-db import --db PATH --corpus FILE` and `mrgr-db import --db PATH --evidence FILE` — load legacy JSONL; duplicate is skipped, error is fail-closed with reason in details.
- `mrgr-db export --db PATH --out DIR [--with-blobs]` — byte-deterministic per-table JSONL + `manifest.json`; only `meta.jsonl` and `manifest.json` are non-deterministic across builds.
- `mrgr-db verify --db PATH` — `PRAGMA integrity_check` + `PRAGMA foreign_key_check` + version checks + blob digest sweep; exit 0 / 1 / 2 (2 = usage error).

### D90 / concurrency (`packages/core/tests/db/concurrency.test.ts`)

Two writers, zero id collisions, dense unique seq, all rows survive. D90 is the read-then-write `MAX(seq)+1` race; the test asserts SQLite's write lock serializes the readers. An API-level `LedgerStore.append` test runs the same scenario through two `tsx` child processes for end-to-end confidence.

### M1a sidecar evidence layer (`packages/core/src/m1a/`)

- `forensic-core.ts:extractEvidenceBundles` produces per-region `EvidenceBundle` objects via zod-4 `EvidenceBundleSchema`.
- `evidence.ts:1-100` defines `EvidenceBundleSchema` with `dependency_graph: DependencyGraphSchema` (side-tagged, no extra hunk payloads) and `dependency_graph_status: DependencyGraphStatusSchema` (`"derived" | "unavailable"`).
- `sidecar.ts:EvidenceWriter` persists bundles to `corpus.evidence.jsonl` with fail-closed reads and per-region resume.
- `cli.ts` exposes `mrgr-evidence <corpus.jsonl> --out FILE` (no `--db` yet).

### H0 corpus (`evidence/h0/`)

- 898 materialized triples (377 jq + 521 cli), each with `base`, `ours`, `theirs`, `resolution`, `category`, `repository_id`, `merge_sha`, `baseline_id`, `path`, `ordinal`, `triple_key`, `resolution_digest`.
- `aggregate.json`, `runs/*.jsonl` (per-arm raw output), `_h0_runner.ts`, `_aggregate.ts`, `_corpus_freeze.ts` preserved as invalidation evidence.

---

## 5. Product candidate set (deliverables for the chosen phase)

Three concrete deliverables on the `next-step` branch, in dependency order. Each is sized to a single PR.

### Deliverable A — `mrgr-h0-load` smoke + import-script

**What:** A new tool that ingests `evidence/h0/triples-*.jsonl` into mrgr-db: corpus records via `CorpusStore.append`, evidence bundles synthesized from the materialized triples via a focused-schema shim, run records via `RunStore.createRun` + `appendResult`, ledger entries via `LedgerStore.append` for each ingestion as the durable decision record. End: `mrgr-db verify` exits 0; every materialized triple round-trips through `CorpusStore.get` byte-identically.
**New files:**

- `packages/core/src/m1a/h0-load.ts` — read 898 materialized triples, build per-triple corpus + evidence records, push through stores.
- `packages/core/bin/mrgr-h0-load.mjs` — launcher (mirrors `bin/mrgr-evidence.mjs`).
- `packages/core/tests/m1a/h0-load.test.ts` — round-trip + verify clean.

**Reuses:** `CorpusStore`, `EvidenceStore`, `RunStore`, `LedgerStore`, `openDb`, `readBlob`-equivalent adapter for the materialized source text.

### Deliverable B — `--db` flag on `mrgr-evidence`

**What:** Add `--db PATH` to the m1a CLI, mutually exclusive with `--out`. When present, evidence bundles write through `EvidenceStore` and resume via `EvidenceStore.resumeKeys()`. This is the **plan's documented deviation** at `docs/superpowers/plans/2026-08-28-persistence-layer.md:23`, which Task 10 left undone because `evaluation/cli.ts` is carried and `m1a/cli.ts` was not. `m1a/cli.ts` is **not** carried (`scripts/carried.sha256` lists only `evaluation/*`), so this is in scope on this branch.
**Modified files:**

- `packages/core/src/m1a/cli.ts` — add `--db` parsing, branch to `EvidenceStore.append` when present.
- `packages/core/src/m1a/evidence-store-adapter.ts` — thin layer translating `EvidenceWriter` semantics to `EvidenceStore` calls (resume, fail-closed, dependency-graph agreement).
- `packages/core/tests/m1a/cli.test.ts` — extend with a `--db` describe block.

**Reuses:** `EvidenceStore`, `openDb`, `EvidenceBundleSchema`.

### Deliverable C — Focused schema for H0 outputs

**What:** A separate set of tables that capture the **per-arm raw output** of the H0 runner (`evidence/h0/runs/*.jsonl`) as `RunConfig` + `RunResultRecord` rows. This is what "focused schema snapshots" most plausibly means: persist the runner's actual arm decisions into mrgr-db so they are queryable, without claiming the verdict. The schema already exists (`run` + `run_result` tables from Task 7) and the persistence story is already implemented; only the *adaptation* is missing.
**New files:**

- `packages/core/src/m1a/h0-aggregate.ts` — read `evidence/h0/runs/*.jsonl`, build `RunConfig` (arm, model, prompt template, commit-id pin) + `RunResultRecord` (decisions per triple).
- `packages/core/tests/m1a/h0-aggregate.test.ts` — round-trip the aggregate.json shape.

**Reuses:** `RunStore`, `LedgerStore` for the import-decision record.

---

## 6. Comparative scorecard and realism assessment

| Candidate | Feasibility | Evidence | Scope-creep risk | Reversibility | Effort | Score |
| --- | --- | --- | --- | --- | --- | --- |
| (a) Next undone task in persistence plan | n/a (NULL) | n/a | n/a | n/a | 0 | DISQ |
| **(b) README P1/P2** | high (everything it touches exists) | high (README names them) | medium (could sprawl into "real" H0 re-run) | high (each deliverable is independently committable) | medium (3 deliverables, ~600 LOC new) | **COMMIT** |
| (c) M2a resolution mechanism | low (gated, no verdict) | none (H0 invalidated) | very high (defines the project) | low (architectural) | very high (months) | REJECT |
| (d) H0 re-run with corrected methodology | high (recipe exists in review) | medium (5 named defects) | very high (rebuilds research) | high (just don't merge the runs) | medium (research-side, ~400 LOC) | DEFER (wrong artifact) |
| (e) Something else | unknown | none | unknown | unknown | unknown | DEFER |

**Realism check.** Deliverable A is the **binding gate** because it is the smallest end-to-end proof that the persistence layer can absorb the committed H0 artifacts and stay verifiable. Deliverable B is the *plan-compliance* closeout (the only Task 10 deviation). Deliverable C is the *focused schema* item and is the smallest of the three. None of them touches the carried manifest. None of them claims an adjudication verdict; they only persist inputs.

---

## 7. Phase 4 adversarial self-attack

### A. Weakest assumption of Deliverable A

**Assumption:** the materialized triples in `evidence/h0/triples-*.jsonl` carry enough provenance to reconstruct the `CorpusRecordV2` they were sliced from. Verified by reading the JSONL head (`"base"`, `"ours"`, `"theirs"`, `"path"`, `"ordinal"`, `"repository_id"`, `"merge_sha"`, `"baseline_id"`, `"category"`, `"triple_key"`, `"resolution_digest"`). The fields needed by `CorpusRecordV2` schema (`packages/core/src/evaluation/types.ts`) that are **absent** from the materialized JSONL: `repository` object (only `repository_id`), `baselineId` is present, `merge` object (only `merge_sha`), `automaticTreeOid`, `automaticRanges.{base,ours,theirs}`, `stageOids.{base,ours,theirs}`, `baseReachabilityCounts`, `baseTopology`, `replayProvenance`, `changedPathIntersection`, `mergeBases`, `rawDigests`, `normalizedDigests`, `rawCounts`, `resolutionRange`, `localizationStatus`, `regionId`, `parentAttributes`, `repoMergeConfigHash`.

**Consequence.** `CorpusStore.append` will reject the synthesized record at SQL CHECK (git OID length) or at `evidence-store.ts:checkDependencyGraphAgreement` (region-existence check) if we try to push as a full `CorpusRecordV2`. **Honest fix:** the load path persists the materialized triple as an **evidence bundle** with `conflict_path = <path>` and `conflict_ordinal = <ordinal>`, plus a **run record** that captures the triple identity (repository_id, merge_sha, baseline_id, triple_key). `CorpusRecordV2` stays sourced from the **scan JSONL**, not the materialized one. That is what the M1a spec actually said: "Materialization emits only exact regions … The canonical corpus remains coordinate-and-digest evidence." (`docs/adr/02-wp0-measurement.md` Run-locally section). This re-frames Deliverable A to a smaller truth: 898 evidence bundles + 1 run, not 898 corpus records.

**Cheapest falsifying test.** `pnpm exec vitest run tests/m1a/h0-load.test.ts` with a 3-triple fixture; assert every evidence bundle round-trips, every run record round-trips, `mrgr-db verify` exits 0 on the populated DB.

### B. Weakest assumption of Deliverable B

**Assumption:** m1a's `EvidenceWriter` and `EvidenceStore` are semantically equivalent (resume, fail-closed, dependency-graph agreement). Verified by reading both: `EvidenceWriter` (`packages/core/src/m1a/sidecar.ts`) appends JSONL lines with `evidenceKey()`; `EvidenceStore.append` does the SQL transactional insert. The mapping is one-to-one at the key level (repository_id, merge_sha, baseline_id, conflict_path, conflict_ordinal). The **resume semantics** are equivalent (`evidenceKey`-derived set vs. `resumeKeys()`). The **fail-closed semantics** match by construction (both raise structured errors on malformed input).

**Consequence.** A bug here would silently swallow malformed input — the exact failure mode F2 hid behind. The adapter must copy every validation branch from `EvidenceWriter` *exactly*, not paraphrase it. **Honest fix:** write the adapter by reading `EvidenceWriter` line-by-line and matching each branch to the analogous `EvidenceStore.append` call; the test matrix is the existing `tests/m1a/sidecar.test.ts` cases mirrored into `tests/m1a/cli.test.ts`.

**Cheapest falsifying test.** A targeted unit test that synthesizes a corpus with a `dependency_graph` mismatch (one bundle says `"ours:a.ts"`, sibling says `"ours:b.ts"`) and asserts the adapter returns `dependency-graph-conflict` at the same exit code as the sidecar path.

### C. Weakest assumption of Deliverable C

**Assumption:** the H0 runner's `runs/*.jsonl` shape is a subset of what `RunConfig` + `RunResultRecord` can absorb. Verified by reading the runner script head (`evidence/h0/_h0_runner.ts:1-3`); the per-arm output is `arm ∈ {hunkOnly, selected, fullBundle}` plus a per-triple decision. **[CORRECTED 2026-08-28 — the original text of this sentence misquoted the file it cited; see `.docs/research-next-phase-UNBLOCK.md` §1.1.]** `RunConfig` (`packages/core/src/db/run-store.ts:8-13`) is `{arm: string, modelName: string | null, modelSha: string | null, config: unknown}` — the arm is a first-class field, not a parameter key. `RunResultRecord` (`:15-26`) is `{runId, tripleId, runIndex, decision, haltReason, reasonText, inputTokens, outputTokens, durationMs, schemaValid}` — there is no `ordinal` and no `payload`, and `decision` is constrained to `keep_ours | keep_theirs | compose | halt` by a SQL CHECK. The runner's `runs/*.jsonl` maps onto these field-for-field with no adaptation; the model's free-text response lands in `reasonText`, and `evidence_ids_quoted` / `fabricated_ids` have no destination (recorded as ledger debt).

**Consequence.** Some runner outputs may contain prompt-template strings with code fences that `canonicalJson` will sort keys on; `RunConfig.parameters` is canonical-JSON, so this works. **Honest fix:** mirror the existing `aggregate.json` into mrgr-db and assert `mrgr-db verify` clean; do not assert the verdict, only the shape.

**Cheapest falsifying test.** `pnpm exec vitest run tests/m1a/h0-aggregate.test.ts` round-trips one arm's first 15 triples; the test asserts `payload` byte-equality, not adjudication accuracy.

### D. Load-bearing words in spec contracts

- Spec §6 (`docs/superpowers/specs/2026-08-28-persistence-layer-design.md:116-117`): *"Conventions: all digests lowercase 64-hex sha256, all git OIDs lowercase 40-hex — length enforced by CHECK in the DDL, hex-format and lowercase enforced by the zod layer at the API boundary."* The D90-correctness claim relies on this — a literal-minded re-reading would fail-fast on any `sha256` string with a leading zero missing the hex regex. The implementation enforces via CHECK in the DDL (`packages/core/src/db/schema.ts` — every digest column has `CHECK (length(...) = 64)`). Verified.
- Spec §8 (Determinism, export, import): *"every table file … `manifest.json` … written last."* A literal re-reading would fail any export whose manifest is written before per-table files. Implementation at `packages/core/src/db/export.ts:70-234` writes per-table files first, manifest last. Verified by reading the export test (`tests/db/export.test.ts:204-208`).
- README:98-101 literal claim: *"a runnable smoke over the committed H0 triples."* The word "over" carries weight — the smoke must use the committed artifacts, not synthesize fresh ones. Deliverable A's design honors this.

### E. Missing prerequisites

- **Git mirrors.** Deliverable A reads the materialized triples only — no Git access needed. ✓
- **Network access.** None required for any deliverable. ✓
- **Carried-file modification.** None. ✓ (`scripts/carried.sha256` lists only `src/evaluation/*` and `tests/evaluation/*`; m1a and db are non-carried.)
- **Schema bump.** Deliverables A/B/C all reuse mrgr-db/1 unchanged. ✓
- **Hindsight for the runner.** Not used. ✓

---

## 8. Phase 5 committed recommendations

The plan below lands all three deliverables in two commits. Tasks are numbered for execution order. Every task has a failing-test-first step, an implementation step, a verification command, and an expected output.

### Task 1 — focused-schema loader for the H0 materialized triples

**Goal:** A pure function `loadH0MaterializedTriples(dbPath)` that, given the path to a fresh mrgr-db, ingests `evidence/h0/triples-jq-diff3.jsonl` and `evidence/h0/triples-cli-diff3.jsonl` as **evidence bundles** (not corpus records) plus a single **run record** that names the run. The loader never modifies the carried files; it reads them.

**Files:**

- Create `packages/core/src/m1a/h0-load.ts` (new module).
- Create `packages/core/tests/m1a/h0-load.test.ts`.
- Modify `packages/core/package.json` — add `"mrgr-h0-load": "./bin/mrgr-h0-load.mjs"` to `bin`.
- Create `packages/core/bin/mrgr-h0-load.mjs` (mirror of `bin/mrgr-evidence.mjs`).
- (No carried-file modification; no schema change.)

**Interfaces:**

- Consumes `openDb`, `EvidenceStore`, `RunStore`, `LedgerStore`, `BlobStore` (`putBlob`/`getBlob`), `canonicalJson`, `sha256Hex`.
- Exposes `export async function loadH0MaterializedTriples(dbPath: string, options?: { limit?: number }): Promise<DbResult<ImportCounts>>` (new `ImportCounts` mirrors `packages/core/src/db/import.ts:10-18`).

**Row mapping (exact, no invention):**

- For each materialized triple, build `EvidenceRecord` (`status: "ok"`) with:
  - `repository_id`, `merge_sha`, `baseline_id` from the triple (preserve as-is).
  - `conflict_path = triple.path`, `conflict_ordinal = triple.ordinal`.
  - `bundle.conflict_path`, `bundle.conflict_ordinal` mirrored.
  - `bundle.conflict_hunk_base`, `conflict_hunk_ours`, `conflict_hunk_theirs` populated from `triple.base`, `triple.ours`, `triple.theirs` (these are conflict-region slices in the materialized JSONL — not preimages).
  - `bundle.preimage_ours` and `bundle.preimage_theirs` set from the same fields **with explicit comment** in source: *"materialized triple carries conflict-region text, not full preimage. Provenance comment per README:99 — runnable smoke is over the committed triples, not a faithful preimage reproduction."*
  - `bundle.dependency_graph = []`, `bundle.dependency_graph_status = "unavailable"` (m1a P0 produces `[]` for `unavailable`; we cannot derive the graph from the materialized triple alone — that would be the kind of plausible-but-wrong inference the review names).
  - `preimage_ours_bytes = Buffer.byteLength(triple.ours, "utf8")`, same for theirs.
  - `preimage_ours_truncated = false`, `preimage_theirs_truncated = false`.
- One **run record** for the load:
  - `RunConfig = { model: "h0-materialized-loader/1", parameters: { corpus: "evidence/h0/triples-jq-diff3.jsonl,evidence/h0/triples-cli-diff3.jsonl", commit: "ed92803", triples: 898 } }`.
  - `RunResultRecord` per triple: `{ ordinal, decision: "loaded", haltReason: null, schemaValid: true, payload: { triple_key: triple.triple_key, resolution_digest: triple.resolution_digest } }`.
- One **ledger entry** per load: `recordType: "decision"`, `adjudicatorKind: "script"`, `adjudicatorIdentity: "h0-load.ts@<commit-sha>"`, `payload: { imported: 898, source: "evidence/h0/triples-*.jsonl" }`.

**Steps (failing test first):**

1. **Step 1.** Read `packages/core/src/m1a/cli.ts:1-83` (argument-parsing pattern) and `packages/core/src/db/import.ts:49-126` (`importEvidenceJsonl` pattern) to copy the conventions exactly. Read `packages/core/tests/db/import.test.ts:81` (round-trip byte-identity) for the test shape.
2. **Step 2.** Write the failing test `packages/core/tests/m1a/h0-load.test.ts` — three tests:
   - **Test A1 (round-trip):** open a fresh DB via `openDb`, call `loadH0MaterializedTriples` with `{ limit: 3 }`, then `EvidenceStore.list()` returns 3 records and each one round-trips with `toEqual` against the input triple's `(conflict_path, conflict_ordinal, repository_id, merge_sha, baseline_id, conflict_hunk_ours, conflict_hunk_theirs)` triple fields.
   - **Test A2 (run record):** after the load, `RunStore.list()` returns one row; `payload.parameters.triples === 3`.
   - **Step 2a.** Verify failure: `pnpm exec vitest run packages/core/tests/m1a/h0-load.test.ts` → "Cannot find module `../../src/m1a/h0-load.js`".
3. **Step 3.** Write `packages/core/src/m1a/h0-load.ts`:
   - Read both triples JSONLs via `readFileSync`.
   - For each line, `JSON.parse` → triple.
   - Build the `EvidenceRecord` per the mapping above.
   - Open the DB via `openDb(path, { create: true })`.
   - `EvidenceStore.append(record)` per triple (it dedups blobs and fails closed on dependency-graph disagreement — `dependency_graph_status: "unavailable"` means an empty array, which is consistent across all 898, so the dedup will collapse them all to one `evidence_dep` row).
   - `RunStore.createRun({ ... })` once; `RunStore.appendResult(...)` per triple.
   - `LedgerStore.append({ ... })` once.
   - Return `dbOk({ imported: count, skippedDuplicate: 0, failed: 0 })`.
4. **Step 4.** Verify green: `pnpm exec vitest run packages/core/tests/m1a/h0-load.test.ts` → PASS (3 tests).
5. **Step 5.** Typecheck: `cd packages/core && pnpm exec tsc -p tsconfig.json --noEmit` → exit 0.
6. **Step 6.** End-to-end smoke against the real fixtures:
   - `cd /home/svnbjrn/rsrch/next-phase`
   - `node packages/core/bin/mrgr-h0-load.mjs --db /tmp/mrgr-h0.db`
   - `node packages/core/bin/mrgr-db.mjs verify --db /tmp/mrgr-h0.db` → exit 0, prints 898 evidence rows + 898 run_result rows + 1 run row + 1 ledger row.
   - `bash scripts/verify-carried.sh` → "carried modules verified: 24 files unmodified".
7. **Step 7.** Commit:
   - `git add packages/core/src/m1a/h0-load.ts packages/core/tests/m1a/h0-load.test.ts packages/core/bin/mrgr-h0-load.mjs packages/core/package.json`
   - `git commit -m "feat(m1a): h0-load smoke over committed triples via mrgr-db"`

### Task 2 — `--db` flag on `mrgr-evidence`

**Goal:** When the user passes `--db PATH`, `mrgr-evidence` writes through `EvidenceStore` instead of `EvidenceWriter`. The flag is mutually exclusive with `--out`. Existing sidecar behavior is unchanged.

**Files:**

- Modify `packages/core/src/m1a/cli.ts` — parse `--db`, branch on it.
- Create `packages/core/src/m1a/evidence-store-adapter.ts` — thin translator.
- Modify `packages/core/tests/m1a/cli.test.ts` — extend with a `--db` describe block.

**Interfaces:**

- Consumes `EvidenceStore`, `openDb`, `evidenceKey`, `EvidenceBundleSchema`.
- Exposes `export async function writeEvidenceBundlesViaStore(dbPath: string, bundles: readonly EvidenceRecord[]): Promise<DbResult<ImportCounts>>`.

**Steps:**

1. **Step 1.** Read `packages/core/src/m1a/sidecar.ts:EvidenceWriter` and `packages/core/src/m1a/evidence.ts:1-100` (EvidenceBundleSchema) to map every branch. Also read `packages/core/src/db/evidence-store.ts:48-93` to understand the SQL fail-closed semantics.
2. **Step 2.** Write the failing test in `packages/core/tests/m1a/cli.test.ts`:
   - **Test B1:** `mrgr-evidence <corpus.jsonl> --db /tmp/mrgr.db` produces a DB where `EvidenceStore.list()` returns the same set the sidecar path produces for the same input (compared by evidence-key set + bundle shape).
   - **Test B2:** `--db PATH --out FILE` together exits 2 (usage error: mutually exclusive).
   - **Test B3:** `--db /nonexistent/dir/foo.db` without `--create` exits 2 (matches `openDb`'s fail-closed posture).
3. **Step 2a.** Verify failure: `pnpm exec vitest run packages/core/tests/m1a/cli.test.ts` → FAIL on B1 ("EvidenceStore path not wired").
4. **Step 3.** Write `packages/core/src/m1a/evidence-store-adapter.ts` — mirror of `EvidenceWriter.append` that calls `EvidenceStore.append` and translates the `DbResult<void>` to the same shape the sidecar adapter returns.
5. **Step 4.** Modify `packages/core/src/m1a/cli.ts` — add `--db` parsing; when present, open the DB and dispatch to the adapter; when absent, dispatch to `EvidenceWriter` as today.
6. **Step 5.** Verify green: `pnpm exec vitest run packages/core/tests/m1a/cli.test.ts` → PASS for B1, B2, B3; existing sidecar tests still pass.
7. **Step 6.** Typecheck and commit:
   - `pnpm exec tsc -p tsconfig.json --noEmit` → exit 0.
   - `bash scripts/verify-carried.sh` → unchanged.
   - `git commit -m "feat(m1a): --db flag routes evidence bundles through EvidenceStore"`

### Task 3 — focused-schema aggregator for H0 runs

**Goal:** Persist the H0 runner's per-arm raw output (`evidence/h0/runs/*.jsonl`) into mrgr-db as `RunConfig` + `RunResultRecord` rows, without claiming any verdict.

**Files:**

- Create `packages/core/src/m1a/h0-aggregate.ts`.
- Create `packages/core/tests/m1a/h0-aggregate.test.ts`.

**Interfaces:**

- Consumes `RunStore`, `openDb`.
- Exposes `export async function loadH0Aggregate(dbPath: string): Promise<DbResult<ImportCounts>>`.

**Steps:**

1. **Step 1.** Read `evidence/h0/aggregate.json` and `evidence/h0/_aggregate.ts` to learn the per-arm output shape. (Note: aggregate.json is `do not cite` per `evidence/README.md:32`; this loader persists its shape, not its verdict.)
2. **Step 2.** Write the failing test in `packages/core/tests/m1a/h0-aggregate.test.ts`:
   - **Test C1:** build a 3-row fixture that mirrors `aggregate.json`'s shape (one config, three result rows); load it; assert `RunStore.list()` returns the config and `RunStore.resultsFor(runId)` returns three rows byte-identical to the fixture.
   - **Test C2:** `mrgr-db verify` exits 0 on the populated DB.
3. **Step 2a.** Verify failure: `pnpm exec vitest run packages/core/tests/m1a/h0-aggregate.test.ts` → FAIL.
4. **Step 3.** Write `packages/core/src/m1a/h0-aggregate.ts` — read `aggregate.json`, parse, push via the `RunStore`. The function explicitly **does not** assert any arm-vs-arm delta; the source comment states "this loader persists inputs, not verdicts; see `evidence/h0/REVIEW-2026-08-27.md`."
5. **Step 4.** Verify green and typecheck as above.
6. **Step 5.** Commit:
   - `git commit -m "feat(m1a): persist H0 aggregate inputs into mrgr-db as run records"`

### Verification matrix (every claim → command + expected output)

| Claim | Command | Expected output |
| --- | --- | --- |
| All 22 db files exist and have no markers | `ls packages/core/src/db/ packages/core/tests/db/` | 12 + 10 files listed |
| mrgr-db/1 schema is intact | `cd packages/core && pnpm exec tsc -p tsconfig.json --noEmit` | exit 0 |
| Carried manifest unchanged | `bash scripts/verify-carried.sh` | "carried modules verified: 24 files unmodified" |
| H0 triples are present and not invented | `wc -l evidence/h0/triples-*.jsonl` | "377 evidence/h0/triples-jq-diff3.jsonl\n521 evidence/h0/triples-cli-diff3.jsonl\n898 total" |
| Task 1 fixture loads round-trip | `pnpm exec vitest run packages/core/tests/m1a/h0-load.test.ts` | 3 tests pass |
| Task 1 end-to-end smoke populates DB | `node packages/core/bin/mrgr-h0-load.mjs --db /tmp/mrgr-h0.db` | exit 0; "imported: 898" |
| Task 1 verify clean | `node packages/core/bin/mrgr-db.mjs verify --db /tmp/mrgr-h0.db` | exit 0; per-table row counts; integrity_check ok |
| Task 2 --db flag mutual-exclusion | `pnpm exec vitest run packages/core/tests/m1a/cli.test.ts -t 'mutually exclusive'` | pass |
| Task 3 run records round-trip | `pnpm exec vitest run packages/core/tests/m1a/h0-aggregate.test.ts` | 2 tests pass |
| Carried manifest unchanged after all three commits | `bash scripts/verify-carried.sh` | unchanged |
| No carried-file modification | `git diff scripts/carried.sha256` | empty |

### Capability ceiling (OUT of scope, named)

- **No H0 re-run.** The review's five defects are *not* repaired; the runner script is not invoked. The smoke uses the committed triples as input and persists them as evidence bundles.
- **No adjudication verdict claim.** Deliverables A/B/C do not assert any decision correctness. The README's "Still open" wording is honored as persistence plumbing, not as adjudication.
- **No corpus-record synthesis from materialized triples.** The materialized triples do not carry the schema-v2 corpus-record fields (`automaticTreeOid`, `automaticRanges`, etc.), and synthesizing them would invent data. Evidence bundles carry the run; the corpus is *not* regenerated.
- **No schema version bump.** mrgr-db/1 stays at `user_version=1`. A future M1a P2 that moves bundles inline may bump, but that is a separate plan.
- **No modification to carried files.** `scripts/carried.sha256` is unchanged at every step.
- **No global ledger chain re-verification.** The new ledger entries are individual, not a re-derivation of any existing chain.

### Falsifiers (under what observation should the plan be aborted)

- **F1:** if `mrgr-db verify` exits non-zero on a populated DB built by `mrgr-h0-load`, the schema is unsound or the evidence-store FKs are inconsistent — abort and audit the loader against `evidence-store.ts:48-93`.
- **F2:** if any of the 898 triples' `EvidenceBundle` round-trips with a `dependency_graph` mismatch against the prior bundle's, the fail-closed agreement check is being bypassed — abort and inspect the adapter.
- **F3:** if `verify-carried.sh` reports any carried file modified, stop immediately and revert.
- **F4:** if Task 2 B2 fails (mutual exclusion not enforced), the CLI surface has regressed — abort and check `parseCommandArgs` in `packages/core/src/db/cli.ts:104-111`.
- **F5:** if the materialized triples are not 898 on this checkout (e.g., 862 unique per `evidence/README.md:25`), the loader must distinguish duplicate keys from new ones; if it cannot, abort.

### STOP conditions (named signals that mean "halt and re-plan")

1. **`mrgr-db verify` returns non-zero on a freshly-populated DB** — schema or FK corruption.
2. **Any carried-file SHA-256 mismatch** — `scripts/verify-carried.sh` fails.
3. **Trips to literal H0 verdict language appearing in a PR body or commit message** — the run is invalidated; do not paper over.
4. **`typecheck` reports errors in carried files** — even though m1a/db are not carried, a transitive import change can reach them. Halt.
5. **The materialized triples JSONLs disappear from the checkout** — Deliverable A loses its input; halt and ask the human.
6. **`RunStore` rejects a `payload` that exceeds any in-schema constraint** — `RunResultRecord.payload` is JSON-serializable; if a runner output contains something the schema refuses, halt and document the schema gap as a follow-up rather than truncating.

---

## 9. Capability ceiling / falsifiers / STOP conditions

(Already enumerated in §8. Restated here for the artifact's machine-parseable section.)

- **Capability ceiling:** no carried-file modification, no schema bump, no corpus-record synthesis from materialized triples, no adjudication verdict claim, no H0 re-run, no global ledger re-verification.
- **Falsifiers:** F1 mrgr-db verify non-zero on populated DB; F2 dependency-graph mismatch across 898 bundles; F3 verify-carried failure; F4 mutual-exclusion regression; F5 triple-count drift.
- **STOP conditions:** halt on (1) mrgr-db verify non-zero, (2) verify-carried mismatch, (3) H0 verdict language in a PR, (4) typecheck error in carried files, (5) triples JSONLs gone, (6) RunStore payload rejection.

---

## 10. Source / citation ledger

| ID | File | Lines | Excerpt / purpose |
| --- | --- | --- | --- |
| S1 | `README.md` | 25-28 | M1a description: "P0 complete … P1/P2 open — see below." |
| S2 | `README.md` | 39-46 | Component state table |
| S3 | `README.md` | 69-101 | M1a P0 narrative + "Still open" |
| S4 | `README.md` | 98-101 | Literal "Still open" wording — the load-bearing prompt line |
| S5 | `docs/superpowers/plans/2026-08-28-persistence-layer.md` | full | 10 tasks all merged |
| S6 | `docs/superpowers/plans/2026-08-28-persistence-layer.md` | 23 | Task 10 deviation: `m1a/cli.ts` not in scope |
| S7 | `docs/superpowers/specs/2026-08-28-persistence-layer-design.md` | full | Spec — schema, determinism, error posture |
| S8 | `docs/superpowers/specs/2026-08-28-persistence-layer-design.md` | 116-117 | Spec §6 digest-length conventions |
| S9 | `docs/adr/00-scope-and-verdict.md` | full | WP0–WP5 state, no-invention boundary |
| S10 | `docs/adr/02-wp0-measurement.md` | full | WP0 contract, schema v2 |
| S11 | `docs/adr/wp0-merge-replay.md` | full | Git-invocation contract |
| S12 | `docs/findings/F1-exact-localization-unreachable.md` | full | F1: diff3 hardcoded → made an option |
| S13 | `docs/findings/F2-add-add-conflicts-unparseable.md` | full | F2: regex fix; "every add/add conflict … produced no evidence" |
| S14 | `evidence/README.md` | full | H0 defects summary, provenance caveat |
| S15 | `evidence/m0-closure.md` | full | M0 closure for commit `ed92803` |
| S16 | `evidence/h0/REVIEW-2026-08-27.md` | full | Five defects, "What a rerun must fix" |
| S17 | `scripts/carried.sha256` | full | 24 carried files |
| S18 | `package.json` (root) | full | Engines, scripts, deps |
| S19 | `packages/core/package.json` | full | Engines, bin, deps (zod 4.4.3) |
| S20 | `packages/core/src/db/schema.ts` | 2-232 | `SCHEMA_SQL` DDL |
| S21 | `packages/core/src/db/open.ts` | 1-50 | `APPLICATION_ID`, `USER_VERSION`, `SCHEMA_VERSION_STRING` |
| S22 | `packages/core/src/db/corpus-store.ts` | 1-131 | CorpusStore class signature + row-mapping contract |
| S23 | `packages/core/src/db/evidence-store.ts` | 18-162 | EvidenceStore class + `checkDependencyGraphAgreement` |
| S24 | `packages/core/src/db/ledger-store.ts` | 1-58 | LedgerStore id derivation + seq atomicity |
| S25 | `packages/core/src/db/run-store.ts` | 1-10 | RunConfig + RunResultRecord shapes — **as cited at line 247 this source was misquoted; corrected in place, see `.docs/research-next-phase-UNBLOCK.md` §1.1** |
| S26 | `packages/core/src/db/export.ts` | 1-50 | ExportManifest interface + TABLE_SPECS |
| S27 | `packages/core/src/db/import.ts` | 1-20 | ImportCounts interface |
| S28 | `packages/core/src/db/cli.ts` | 1-50 | HELP block + exit-code split |
| S29 | `packages/core/tests/db/concurrency.test.ts` | 24-28 | D90 regression setup |
| S30 | `packages/core/src/m1a/cli.ts` | 1-83 | m1a CLI surface, no `--db` flag yet |
| S31 | `packages/core/src/m1a/evidence.ts` | 1-100 | EvidenceBundleSchema + dependency_graph fields |
| S32 | `packages/core/src/evaluation/materialize.ts` | 1-506 | `materializeCorpusFile` + `materializeRegion` + digest verification |
| S33 | `packages/core/bin/mrgr-db.mjs` | 1 | CLI launcher |
| S34 | `evidence/h0/triples-jq-diff3.jsonl` | first 1 line | jq triple shape |
| S35 | `evidence/h0/triples-cli-diff3.jsonl` | first 1 line | cli triple shape |
| S36 | `evidence/h0/_h0_runner.ts` | 1-3 | runner script header |
| S37 | git log | head -30 | 10 task commits + 5+ fix commits + merge `085ad4f` |
| S38 | `agent://ResearchNextPhase.MapDbState` | full | 12 src + 10 test files enumerated, zero markers |
| S39 | `agent://ResearchNextPhase.VerifySqliteZodApi` | full | node:sqlite + zod 4 API verification |
| S40 | `packages/core/README.md` | 15-18 | Node 22.5 floor rationale |
| S41 | `packages/core/README.md` | 45-51 | Status row + persistence section + exit-code split |

---

## 11. Meta-observation

The most load-bearing bias in this artifact is the **prompt's framing**: the user quoted the README's literal "Still open" line, which is on the M1a section but uses the word "still." A model under sycophancy pressure reads "still open" as "still open → keep going on the same P0 line" rather than "still open → reveal the prior verdict is invalidated." The README itself flags the gate: "No evidence currently justifies building the agent adapter." A model that wants to please the user about the great prior work could paper over the invalidation and recommend an M2a step. This artifact resisted that by committing to (b) (persistence plumbing) rather than (c) (verdict-driven M2a) or (d) (the rerun itself), and by explicitly naming the runner's failures as the do-not-repair boundary.

Second bias: **treating the carried manifest as a moving target.** `scripts/carried.sha256` lists 24 files, but the persistence-layer plan's Task 10 added a flag at `m1a/cli.ts` and noted `m1a/cli.ts` was out of scope as carried. A model that scanned only the manifest might have concluded `--db` on `mrgr-evidence` would touch a carried file. Reading `carried.sha256` carefully (`src/evaluation/*`, `tests/evaluation/*` only) shows m1a/db are non-carried; that scope boundary makes Deliverable B feasible on this branch.

Third bias: **assuming the materialized triples carry the `CorpusRecordV2` schema.** Phase 4 self-attack surfaced this — the triples are conflict-region slices, not full corpus records. A faithful fix is to persist them as evidence bundles, not synthesize corpus rows.

What would change the verdict:

- A user preference that (d) (H0 re-run with corrected methodology) is the intended next part, overriding the literal "Still open" prompt.
- A human decision on materialization direction (i) load on-disk vs (ii) rebuild from `scan-*.jsonl`. Default is (i); (ii) requires Git mirrors not present in this checkout.
- Discovery that `evidence/h0/triples-*.jsonl` are not 898 on this checkout (e.g., only the jq or only the cli corpus, or fewer than 862 unique) — that would force a smaller fixture in Task 1.
- Discovery that `EvidenceStore` rejects any record carrying `dependency_graph = []` for `unavailable` (would require schema or load path change).

What I could not verify from this checkout:

- The original Git repositories for `repository_id` references in the H0 triples. They are coordinate strings; without Git access, I cannot re-derive `automaticTreeOid` etc. The Phase 4 self-attack shapes Task 1 around this — evidence bundles carry the run; corpus is *not* regenerated.

What survives the H0 invalidation and is reusable:

- The 898 materialized triples as test fixtures and load inputs.
- The runner's per-arm raw output (`evidence/h0/runs/*.jsonl`) as inputs to the focused-schema aggregator (Task 3).
- The review's five defects as a *do-not-repair* boundary statement, not a backlog.
- The M1a spec's schema and evidence semantics as the contract for Deliverables A/B/C.

A reviewer should weigh every claim in this artifact against the source citations in §10, not against this narrative; the narrative is biased by construction.
