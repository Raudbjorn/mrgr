# M0 closure evidence

Produced by `scripts/capture-evidence.sh` from a clean clone.
Supersedes `evidence/m0-closure.md`.
This file describes commit `57607b84db032270b2ec050d4c48b3ba81aa68e1`, which is its own parent.

| Field | Value |
|---|---|
| Commit | `57607b84db032270b2ec050d4c48b3ba81aa68e1` |
| Tree | `178673ab84ece31d07ad4a0615ad8fd4fffb8671` |
| Archive SHA-256 | `36842a1c44b7abc074af5fc98a899e64b4b6d328f44e5fd6310ee9566139c0cd` |
| node | `v25.1.0` |
| pnpm | `11.3.0` |
| git | `git version 2.55.0` |
| Host | `Linux 7.1.3-273-tkg-bore` |

### pnpm install --frozen-lockfile

```

devDependencies:
+ @types/node 22.20.1
+ tsx 4.23.12
+ typescript 5.9.3
+ vitest 3.2.7

Done using pnpm v11.3.0
```

### pnpm -r typecheck

```
$ tsc -p tsconfig.json --noEmit
exit=0
```

### pnpm -r test

```
 Test Files  28 passed (28)
      Tests  299 passed (299)
 ✓ tests/db/blob.test.ts (11 tests)
 ✓ tests/db/cli.test.ts (12 tests)
 ✓ tests/db/concurrency.test.ts (2 tests)
 ✓ tests/db/corpus-store.test.ts (10 tests)
 ✓ tests/db/evidence-store.test.ts (17 tests)
 ✓ tests/db/export.test.ts (12 tests)
 ✓ tests/db/import.test.ts (5 tests)
 ✓ tests/db/ledger-store.test.ts (9 tests)
 ✓ tests/db/llama-cpp-cli.test.ts (6 tests)
 ✓ tests/db/llama-cpp-run-store.test.ts (10 tests)
 ✓ tests/db/open.test.ts (5 tests)
 ✓ tests/db/run-store.test.ts (9 tests)
 ✓ tests/evaluation/acquire.test.ts (20 tests)
 ✓ tests/evaluation/classify.test.ts (27 tests)
 ✓ tests/evaluation/cli.test.ts (4 tests)
 ✓ tests/evaluation/corpus.test.ts (20 tests)
 ✓ tests/evaluation/git.test.ts (9 tests)
 ✓ tests/evaluation/localize.test.ts (10 tests)
 ✓ tests/evaluation/materialize.test.ts (8 tests)
 ✓ tests/evaluation/replay.test.ts (13 tests)
 ✓ tests/evaluation/report.test.ts (5 tests)
 ✓ tests/evaluation/types.test.ts (4 tests)
 ✓ tests/m1a/cli.test.ts (4 tests)
 ✓ tests/m1a/forensic.test.ts (23 tests)
 ✓ tests/m1a/h0-aggregate.test.ts (10 tests)
 ✓ tests/m1a/h0-evidence-scripts.test.ts (10 tests)
 ✓ tests/m1a/h0-load.test.ts (6 tests)
 ✓ tests/m1a/sidecar.test.ts (18 tests)
```

### pnpm -r build

```
$ tsc -p tsconfig.build.json
dist entrypoint present: yes
```

### package files and bins

```
file dist
file bin
file README.md
file LICENSE
file NOTICE
bin mrgr-db ./bin/mrgr-db.mjs
bin mrgr-evidence ./bin/mrgr-evidence.mjs
bin mrgr-h0-load ./bin/mrgr-h0-load.mjs
bin mrgr-wp0 ./bin/mrgr-wp0.mjs
```

### scripts/verify-carried.sh

```
carried modules verified: 24 files unmodified
```

### scripts/verify-carried-selftest.sh

```
verify-carried selftest passed: modification rejected, addition rejected, clean tree accepted
```

### packaged CLI smoke

```
WP0 merge forensics

Usage:
--- structured error path ---
{"kind":"not-found","operation":"read corpus","message":"Corpus file does not exist","details":{"path":"/nonexistent.jsonl","code":"ENOENT"}}
exit=1 (expected 1)
```

## What this does NOT establish

- Nothing about resolution: no mechanism, oracle, ledger or adjudicator exists in this commit.
- Nothing about real-world recall or precision. The suite is fixture-scale; `git.test.ts`
  deliberately builds a fake `git` executable rather than exercising a real one.
- Nothing about registry authorization or publication; this harness does not contact npm.
- Nothing about other platforms. One host, one Node, one Git, recorded above.


### Node 22.5.x observed runtime

- Timestamp: `2026-09-01T18:09:41.363Z`
- `node --version`: `v22.5.0`
- Packed tarball: `mrgr-core-0.1.0.tgz` (built under Node `v25.1.0`)
- `mrgr-wp0 --help`: `exit=1`
- Structured-error path: `exit=1`
- Failure: `ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite`
- Prepack under Node `v22.5.0` also exited `1`: pnpm `11.3.0` requires Node `>=22.13`.

**Gate verdict: FAIL.** The declared Node `>=22.5.0` floor is not supported by
the packed CLI. npm authorization and publication checks are halted.

## Canonical artifact digest

SHA-256 of the bytes before this section: `2e38f3242ca9b01405f8949ec46412175d16f23d2852331e873e4a9d4158b455`
