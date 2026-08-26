# mrgr

**An agent-first toolkit for resolving merge conflicts across whole forks.**

Deterministic localization in. Bounded agent adjudication in the middle. Deterministic verification out. Halting is a success mode.

---

## What this is, and what it is not

**mrgr does:** localize conflicts deterministically across an entire fork; assemble the evidence that decides a conflict, *including evidence outside the hunk*; run pluggable merge mechanisms with resolved-line accounting; verify against declared gates, baseline-normalized, under union semantics where both sides are declared; audit what a merge **deleted**, not only what it flagged; record every decision, halt and deferred contradiction as a replayable record.

**mrgr does not:** resolve conflicts by itself, claim semantic correctness, infer developer intent, measure historical conflict incidence, replace a merge queue, or auto-merge anything.

> **The agent adjudicates. mrgr constrains and records.**

## Why an agent, and why a harness around it

Merge tools are pure functions of two files. That is a hard ceiling. For a *balanced structural* conflict — both sides comparable in scope and coherence — the information that decides it does not appear in either file. It is in the commit messages, the linked issues, the test suite, and the full base-to-tip diff on both branches. Merge-Bench measures the ceiling: frontier LLMs resolve **under 60%** of real conflicts correctly when handed the conflict alone. AgenticFlict measures why it now matters: a **27.67%** conflict rate across 142,652 agent-authored pull requests in 59,412 repositories.

An agent can go and get the deciding information. What an agent cannot do unaided is stay honest about it. On real long-diverged forks:

- **Structured merge tops out near half, and drops as the fork ages.** On a 3,382-path fork, `git ort` auto-merged 39.95% and Mergiraf 52.07%. Of the 1,621 residue paths, **774 (47.7%) are in classes no content merger can touch** — Mergiraf cleared 0 of 494 modify/delete, 0 of 14 file-location, 0 of 5 rename/delete.
- **Published structured-merge accuracy does not transfer to forks.** 80–84% on ordinary branch merges; **20–39%** on these, worst where the fork is oldest.
- **A green oracle can be actively misleading.** One N-way composition silently resurrected four deleted test monoliths — **949,331 bytes, zero conflict markers**. It compiled, linted and passed. The only defence that worked was auditing what the merge *deleted*, independently of what it reported.
- **A conflict count is not a completeness signal.** 62% of sampled conflicted files carried fork-only content merged cleanly *outside* every conflict region.

mrgr turns each of those into a tool contract an agent cannot skip: counts come from a tool and never from `wc -l`; the resurrection audit is a required gate; deferring a contradiction requires a pinning test that a mutation run actually kills; halt is always available, always cheap, and always reported in its own column.

## Status

Pre-alpha. `@mrgr/core` is extracted and green; everything else is being built in order.

| Package | State |
|---|---|
| `@mrgr/core` — evidence, survey, merge-base, entities | **M0 done**: 12 modules carried, 120 tests passing, Apache-2.0, published surface |
| `@mrgr/mechanisms` — `git_text` \| `gnu_diff3` \| `mergiraf` | planned |
| `@mrgr/oracle` — gate vector, baseline, union-pass | planned |
| `@mrgr/ledger` — decision \| halt \| debt \| resurrection | planned |
| `@mrgr/agent` — MCP server, tool schemas | planned |

## Try the evidence layer

```bash
pnpm install && pnpm -r build
node packages/core/bin/mrgr-wp0.mjs scan-local /path/to/repo --out corpus.jsonl
node packages/core/bin/mrgr-wp0.mjs report corpus.jsonl
node packages/core/bin/mrgr-wp0.mjs materialize corpus.jsonl --out evidence.jsonl
```

`report` states its denominators and says `historical conflict incidence: not measured`, because replaying history under a modern Git is not the same as observing it. That kind of line is the house style, not an omission.

## Scope of the evidence behind the method

The method mrgr encodes was validated on **one TypeScript/Electron codebase, n = 1**, five forks, one agent family, across four rounds. That study's own limits travel with this tool and are not softened here:

- A preregistered sequential-vs-N-way topology contrast returned a **null**: *"N-way reduces deterministic repeated work on this subject; no replicated behavioural superiority was detected."*
- The resurrection-visibility result is **exploratory** — it was not preregistered.
- Auto-merge never reached the study's own ≥80% target in any round.
- No p-values, no confidence intervals, no population inference exists anywhere in the corpus.
- **Cross-language generalization is untouched.** No Rust three-way conflict has ever been resolved by this pipeline.

**mrgr generalizes the harness. It does not generalize the result.**

Two approaches were tried and refuted, and are deliberately not built here: facade synthesis as a default unit (62 generated, 11 survived; on its best domain, 0 of 6 survived) and the `union` merge driver (88–96% of what it concatenated was resurrected base code; 21 of 24 audited files corrupt, 6 of those corruptions invisible to `tsc`).

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

`git`, `mergiraf` (GPL-3.0-or-later) and `diff3` are invoked as **external processes** over a documented file-and-exit-code contract. They are not linked, not vendored, and not distributed with this project.
