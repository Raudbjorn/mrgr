# M0 closure evidence

Produced by `scripts/capture-evidence.sh` from a clean clone.
This file describes commit `1942085bed08f6c2daeedb83b537c09f006b0327`, which is its own parent.

| Field | Value |
|---|---|
| Commit | `1942085bed08f6c2daeedb83b537c09f006b0327` |
| Tree | `b4f6d6242006d4beec77615553c59c5b7e5553a1` |
| Archive SHA-256 | `274d26150018ec8279e677865b2cc3d6e79477b498c58bf02e1e6f51e4f78b72` |
| node | `v25.1.0` |
| pnpm | `11.3.0` |
| git | `git version 2.55.0` |
| Host | `Linux 7.1.3-273-tkg-bore` |

### pnpm install --frozen-lockfile

```

devDependencies:
+ @types/node 20.19.43
+ tsx 4.23.12
+ typescript 5.9.3
+ vitest 2.1.9

Done in 534ms using pnpm v11.3.0
```

### pnpm -r typecheck

```
$ tsc -p tsconfig.json --noEmit
exit=0
```

### pnpm -r test

```
 ✓ tests/evaluation/types.test.ts (4 tests) 3ms
 ✓ tests/evaluation/report.test.ts (5 tests) 4ms
 ✓ tests/evaluation/classify.test.ts (27 tests) 6ms
 ✓ tests/evaluation/corpus.test.ts (20 tests) 25ms
 ✓ tests/evaluation/localize.test.ts (10 tests) 89ms
 ✓ tests/evaluation/cli.test.ts (4 tests) 215ms
 ✓ tests/evaluation/acquire.test.ts (20 tests) 321ms
 ✓ tests/evaluation/materialize.test.ts (8 tests) 321ms
 ✓ tests/evaluation/git.test.ts (9 tests) 430ms
 ✓ tests/evaluation/replay.test.ts (13 tests) 551ms
 Test Files  10 passed (10)
      Tests  120 passed (120)
```

### pnpm -r build

```
$ tsc -p tsconfig.build.json
dist entrypoint present: yes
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
- Nothing about publishability: the rights attestation in NOTICE is still unrecorded.
- Nothing about other platforms. One host, one Node, one Git, recorded above.
