# Adjudicator-selection backend campaign operator runbook

This runbook materializes and executes a separately dated campaign. It does not
change the frozen corpus, schema, prior campaign records, or production pins.
The checked-in JSON files are fail-closed templates: unresolved `REPLACE_*`
values are deliberately invalid.

## Supported matrix

Rows are ordered by candidate, then backend. Every row remains represented when
the manifest is materialized; unavailable rows move from `pairs` to
`skippedPairs` with a concrete reason.

| Order | Candidate | Quant | SYCL | Vulkan | OpenVINO-stateless |
| ---: | --- | --- | --- | --- | --- |
| 1 | `Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL` | `Q3_K_XL` | preflight | preflight | skip: Q3 is outside the validated OpenVINO Q4_K_M path |
| 2 | `gpt-oss-20b` | `Q4_K_M` | preflight | preflight | skip: MXFP4 tensors are outside the validated OpenVINO path |
| 3 | `bartowski/gemma-4-12B-it` | `Q4_K_M` | preflight | preflight | conditional on operation and server preflights, stateless GPU only |
| 4 | `Qwen/Qwen3-14B-GGUF` | `Q4_K_M` | preflight | preflight | conditional on operation and server preflights, stateless GPU only |

The supported source is exactly
`https://github.com/Raudbjorn/ggml-llama.cpp` at
`ca41ef399ad791c53e17c5bccc92aa5663287bf4`. A checkout with another origin,
commit, dirty file, or untracked file is rejected.

## Isolated paths

Set explicit absolute paths. Keep build and campaign roots outside the source
checkout. The operator never installs a service or writes a system directory.

```bash
REPOSITORY=/home/svnbjrn/rsrch/next-phase
SOURCE=/mnt/mrgr/llama-cpp-sycl-turbo/Raudbjorn-fork
BUILD_ROOT=/mnt/mrgr/adjudicator-selection-builds
CAMPAIGN_ROOT=/mnt/mrgr/adjudicator-selection-runs/REPLACE_WITH_DATE_AND_ID
ONEAPI_ROOT=/opt/intel/oneapi
ICX="$ONEAPI_ROOT/compiler/latest/bin/icx"
ICPX="$ONEAPI_ROOT/compiler/latest/bin/icpx"
PLAN="$REPOSITORY/evidence/h0/adjudicator-selection/campaign-plan.json"
OPERATOR="$REPOSITORY/evidence/h0/_adjudicator_selection_operator.ts"
RUNNER="$REPOSITORY/evidence/h0/_adjudicator_selection_runner.ts"
TSX="$REPOSITORY/node_modules/.bin/tsx"
```

Before any build, inspect the checkout yourself and then let the operator repeat
the checks:

```bash
git -C "$SOURCE" remote get-url origin
git -C "$SOURCE" rev-parse HEAD
git -C "$SOURCE" status --porcelain=v1 --untracked-files=all
"$TSX" "$OPERATOR" validate-plan --plan "$PLAN"
```

Do not make the operator repair or switch the checkout. Prepare a clean checkout
at the pin separately. The production SYCL build is AOT for `acm-g10` and must
name executable oneAPI `icx`/`icpx` paths. The operator binds `ONEAPI_ROOT`,
`CMPLR_ROOT`, `MKLROOT`, `TBBROOT`, `MKL_DIR`, `TBB_DIR`, and the MKL include
path into `CMakeCache.txt`; it does not source a shell script or rely on ambient
GCC.

```bash
test -x "$ICX"
test -x "$ICPX"
"$TSX" "$OPERATOR" build-runtime \
  --plan "$PLAN" \
  --source "$SOURCE" \
  --build-root "$BUILD_ROOT" \
  --backend sycl \
  --icx "$ICX" \
  --icpx "$ICPX" \
  --oneapi-root "$ONEAPI_ROOT" \
  --jobs 12 \
  --attempt-evidence "$CAMPAIGN_ROOT/attempts/runtime-build-sycl.json"
```

Build the non-SYCL backends separately:

```bash
for BACKEND in vulkan openvino; do
  "$TSX" "$OPERATOR" build-runtime \
    --plan "$PLAN" \
    --source "$SOURCE" \
    --build-root "$BUILD_ROOT" \
    --backend "$BACKEND" \
    --jobs 12 \
    --attempt-evidence "$CAMPAIGN_ROOT/attempts/runtime-build-$BACKEND.json"
done
```

The directories are deterministic:

```text
adjudicator-selection-builds/
|-- sycl-release-ca41ef399ad7/
|-- vulkan-release-ca41ef399ad7/
`-- openvino-release-ca41ef399ad7/
```

Each configure enables exactly one backend and builds `llama-server`,
`llama-cli`, `llama-bench`, `llama-tokenize`, and `llama-gguf`. Verify the
generated full-SHA build metadata, Release cache flags, explicit SYCL compilers
and AOT target, executable containment, SHA-256 of all five binaries, server
version, and linked runtime libraries:

```bash
for BACKEND in sycl vulkan openvino; do
  BUILD_DIR="$BUILD_ROOT/${BACKEND}-release-ca41ef399ad7"
  "$TSX" "$OPERATOR" verify-runtime \
    --plan "$PLAN" \
    --source "$SOURCE" \
    --build-dir "$BUILD_DIR" \
    --backend "$BACKEND" \
    --evidence-dir "$CAMPAIGN_ROOT/identity"
done
```

The verification fails on unresolved libraries, missing backend libraries, or
linkage to another campaign backend. The runtime record also binds the source
checkout path, generated `CMakeCache.txt` and `build-metadata.json` paths, and
all five binary paths/hashes. Every later authorization reruns the clean
origin/HEAD check, hashes those artifacts and the model, runs `--version` and
`ldd` again, reparses GGUF metadata, and reruns the exact hashed `llama-gguf`.
Copied claim strings therefore cannot authorize a changed checkout, cache,
binary, linked backend, or model.

## Models and manifest materialization

Materialize the reviewed frozen inputs and both templates atomically beneath
the external campaign root; never edit the checked-in copies. The command
verifies the exact checked-in SHA-256 values and bounded sizes before copying.
It creates `inputs/corpus.json`, `inputs/decision-schema.json`, and the three
frozen triple JSONL sidecars bound by the corpus index. Both manifests resolve
their inputs through `../inputs/...`, contain identical pair
identity/configuration, and differ only by stage:

```bash
"$TSX" "$OPERATOR" materialize-campaign --campaign-root "$CAMPAIGN_ROOT"
```

The command refuses relative/protected destinations, follows no source-file
symlinks, bounds each input and the aggregate triple bytes, uses exclusive
temporary files followed by rename, and leaves unresolved `REPLACE_*` values
fail-closed for operator review. Rename is atomic on the destination
filesystem; this runbook does not claim power-loss durability for the four-file
materialization as a group.

For each present model, obtain its expected SHA-256 from the controlled model
acquisition record, not from the file being checked. Run the bounded verifier
with the `llama-gguf` from that row's isolated backend build:

```bash
"$TSX" "$OPERATOR" verify-model \
  --plan "$PLAN" \
  --candidate gemma-4-12b \
  --model /absolute/path/to/gemma-4-12B-it-Q4_K_M.gguf \
  --gguf-bin "$BUILD_ROOT/sycl-release-ca41ef399ad7/bin/llama-gguf" \
  --expected-sha256 REPLACE_WITH_CONTROLLED_SHA256 \
  --evidence-dir "$CAMPAIGN_ROOT/identity"
```

The verifier hashes a bounded regular file, detects changes during hashing,
parses bounded GGUF metadata and every tensor descriptor, and runs the exact
hashed `llama-gguf` checker from the runtime record. `general.file_type` names
the GGUF quantization family; it does not mean every tensor has that type.
For example, Q4_K_M normally mixes Q4_K weights with F32/F16/Q6_K tensors. The
evidence therefore records a canonical numeric-type-sorted summary containing
the exact descriptor count and per-type counts. The candidate contract requires
Q3_K for the incumbent, MXFP4 for gpt-oss, and Q4_K for Gemma/Qwen, while
allowing the expected mixed precision tensors. Fill both manifests with the
emitted model and
runtime identity digests, absolute paths and SHA-256 values for all five
binaries, exact GGUF path/SHA/metadata including `tensorTypes`, numeric context limits, and one
separately stamped campaign ID. `runtime.build` is the canonical runtime
evidence digest. For every model or backend unavailable at campaign time,
remove the runnable entry and append the same `skippedPairs` entry to both
manifests with its pair ID, model name, backend, and reason. A pair that fails
compatibility remains a runnable compatibility row but becomes an explicit
quality-stage skip. Never silently omit a matrix row.

If no isolated backend produced `llama-gguf`, the inspection-only command can
still preserve a bounded SHA-256 and bounded GGUF header record for skip
adjudication:

```bash
"$TSX" "$OPERATOR" inspect-model \
  --plan "$PLAN" \
  --candidate gemma-4-12b \
  --model /absolute/path/to/local-candidate.gguf \
  --evidence-dir "$CAMPAIGN_ROOT/identity"
```

That record is explicitly marked `bounded-header-without-pinned-runtime-checker`.
It cannot populate a runnable pair or authorize preflight; it can only support
an exact unavailable/mismatched `skippedPairs` reason.

Validate the materialized manifest with a runner dry plan before model loading:

```bash
"$TSX" "$RUNNER" \
  --manifest "$CAMPAIGN_ROOT/compatibility/manifest.json" \
  --pair incumbent-qwen3-coder-30b-a3b-sycl \
  --dry-run
```

## Operation, server, and performance preflight

Run this once for each runnable pair, substituting binaries from the pair's
isolated build. OpenVINO rows must use the OpenVINO build; the operator forces
GPU stateless execution. `intel_gpu_top` is an explicit read-only sampler path,
not an implicit dependency.

```bash
PAIR=gemma-4-12b-openvino-stateless
MODEL=/absolute/path/to/gemma-4-12B-it-Q4_K_M.gguf
BUILD_DIR="$BUILD_ROOT/openvino-release-ca41ef399ad7"
RUNTIME_EVIDENCE="$CAMPAIGN_ROOT/identity/runtime-openvino.json"
MODEL_EVIDENCE="$CAMPAIGN_ROOT/identity/model-gemma-4-12b.json"

"$TSX" "$OPERATOR" preflight \
  --plan "$PLAN" \
  --manifest "$CAMPAIGN_ROOT/compatibility/manifest.json" \
  --pair "$PAIR" \
  --model "$MODEL" \
  --cli-bin "$BUILD_DIR/bin/llama-cli" \
  --server-bin "$BUILD_DIR/bin/llama-server" \
  --bench-bin "$BUILD_DIR/bin/llama-bench" \
  --runtime-evidence "$RUNTIME_EVIDENCE" \
  --model-evidence "$MODEL_EVIDENCE" \
  --gpu-stats-bin /usr/bin/intel_gpu_top \
  --gpu-device drm:/dev/dri/card1 \
  --context-tokens 32768 \
  --evidence-dir "$CAMPAIGN_ROOT/preflight"
```

Run `preflight` separately against the materialized compatibility and quality
manifests. Quality authorization requires its own record, so tokenizer coverage
is proven for all 90 exact distinct quality prompt shapes (30 triples x 3 arms),
not inferred from the 18 compatibility shapes. The operator rehashes the model
and all runtime binaries and rejects a stale/cross-backend identity before any
process starts.

The operator owns and always stops its server and GPU sampler, including on
SIGINT/SIGTERM. A signal atomically aborts the active command: bounded hash and
request loops observe cancellation, every later spawn and evidence mutation is
refused, and final process-group cleanup waits for command quiescence. I/O,
output, startup, and evidence size are bounded. It records:

- operation and health preflight results;
- the exact prompt ID, triple, arm, message digest, input-token count, and a
  schema-valid server decision response for every distinct production prompt,
  plus the maximum production depth;
- one cold and three warm request latencies;
- server `VmRSS` and `VmHWM` after those requests;
- parsed numeric GPU/VRAM and RAM samples;
- parsed numeric `llama-bench` production-depth prompt processing, `pp512`, and
  `tg64` at the measured production depth.

Copy each emitted path into the pair's
`serverConfiguration.preflightEvidenceByStage` before running that stage. Keep
both stage paths in both primary manifests so cross-stage identity remains
stable. Materialize every strict server field: `host`, `port`, `contextTokens`,
`gpuLayers`, `jinja`, `parallelism`, and `requestTimeoutSeconds`. The operator
constructs argv solely from those values and records the canonical command;
run authorization rejects any config/argv mismatch, including cache types.

## Gated campaign sequence

The cache and evidence order is fixed:

```text
q8_0/f16 compatibility
        |
        v
pair hard-gate evidence --pass--> q8_0/f16 full quality
                                      |
                                      v
                              Task 3 winner aggregate
                                      |
                                      v
                           q8_0/turbo4 full quality
                                      |
                                      v
                              completion evidence
                                      |
                                      v
                           q8_0/turbo3 full quality
```

`run-stage` revalidates and rehashes the bound runtime/model records, starts the
exact manifest server itself only after proving its loopback port is
unoccupied, waits for health while the owned child remains alive, and sends one
schema-valid cold request followed by one schema-valid warm request. Only then
does it generate a cryptographically random one-shot capability. Persisted
warmup evidence contains the capability digest, never the capability; the
capability is passed transiently in the spawned runner environment, deleted by
the runner before work, and the evidence file is consumed. Public evidence,
direct calls, and copied/replayed evidence cannot set `timings.warm: true`.
Task 3 rejects an entire compatibility or quality pair if any record is cold.
The operator invokes the runner through explicit absolute paths and cleans up
every owned process group with bounded SIGTERM/SIGKILL escalation.

All source, build, campaign, evidence, and output paths are checked as raw
absolute paths and again immediately before creation/write/rename. The same
shared guard applies when the runner is invoked directly: its records directory,
JSONL file, one-shot warmup file, and lock are rechecked before every open,
append, or unlink, with no-follow and exclusive-create flags where available.
The filesystem root, protected system roots, and paths containing symbolic-link
components are rejected; a path component replaced between lock acquisition and
record append is revalidated and fails closed. A JSONL record is committed only
by its trailing newline. Aggregate and authorization readers reject any
nonempty EOF fragment and every blank or malformed line. Only the runner, while
holding the pair lock, may truncate one uncommitted EOF fragment; it fsyncs the
file and parent directory before reissuing that exact planned call. It never
truncates newline-terminated corruption.
Compatibility requires the exact preflight evidence:

```bash
"$TSX" "$OPERATOR" run-stage \
  --plan "$PLAN" \
  --phase compatibility \
  --manifest "$CAMPAIGN_ROOT/compatibility/manifest.json" \
  --pair "$PAIR" \
  --preflight-evidence "$CAMPAIGN_ROOT/preflight/preflight-compatibility-$PAIR.json" \
  --runner-bin "$TSX" \
  --runner-script "$RUNNER"
```

After all compatibility calls for a pair complete, create the checked gate
record from the validated, complete record set:

```bash
"$TSX" "$OPERATOR" compatibility-gate \
  --manifest "$CAMPAIGN_ROOT/compatibility/manifest.json" \
  --pair "$PAIR" \
  --output "$CAMPAIGN_ROOT/gates/compatibility-$PAIR.json"
```

Only pairs whose gate record reports `passed: true` may remain runnable in
`quality/manifest.json`; keep all campaign conditions and identity fields
identical. Add every compatibility-failed pair to `skippedPairs`
with its gate failure as the reason. Run quality with `--compatibility-gate`
pointing at that pair's record. A failed or absent record is rejected.

```bash
"$TSX" "$OPERATOR" run-stage \
  --plan "$PLAN" \
  --phase quality \
  --manifest "$CAMPAIGN_ROOT/quality/manifest.json" \
  --pair "$PAIR" \
  --preflight-evidence "$CAMPAIGN_ROOT/preflight/preflight-quality-$PAIR.json" \
  --compatibility-gate "$CAMPAIGN_ROOT/gates/compatibility-$PAIR.json" \
  --compatibility-manifest "$CAMPAIGN_ROOT/compatibility/manifest.json" \
  --runner-bin "$TSX" \
  --runner-script "$RUNNER"
```

Run the Task 3 aggregate only after full primary quality. If every one of the
twelve matrix cells is an identical explicit skip in both stage manifests, the
stable aggregator also accepts empty `pairs` arrays solely to emit a no-winner,
zero-measurement report. That aggregation-only exception is bound to the exact
checked-in `campaign-plan.json` path, SHA-256, and ordered twelve-cell matrix;
deletions, substitutions, and subsets fail. The runner still rejects that
manifest for execution. Each manifest also records `artifactStamp: 2026-09-01`
as the campaign/destination label and the stable execution boundary
`2026-09-02` in `Atlantic/Reykjavik`; the artifact stamp is not execution time.
This all-skipped report cannot authorize TurboQuant.

TurboQuant manifests
contain only the selected winner, keep the same pair identity, set stage to
`quality`, and change only the cache value type. `turbo4` requires the aggregate
to prove that exact pair passed compatibility, completed primary quality, and
won selection. `turbo3` additionally requires a completion record emitted from
the full turbo4 record set. Run the earlier `preflight` command again against
each Turbo manifest so operation, server, prompt-depth, performance, and memory
evidence uses that manifest's exact cache type; store those records below the
corresponding Turbo directory and set its quality entry in
`preflightEvidenceByStage` to that emitted absolute path. Turbo authorization
recomputes Task 3 from `--primary-campaign-root` and accepts only the exact
canonical aggregate bytes, including its stable hash, campaign/corpus/schema,
current records, winner, and complete 270-call primary quality. Then run:

```bash
"$TSX" "$OPERATOR" run-stage \
  --plan "$PLAN" \
  --phase turbo4 \
  --manifest "$CAMPAIGN_ROOT/turbo4/manifest.json" \
  --pair "$PAIR" \
  --preflight-evidence "$CAMPAIGN_ROOT/turbo4/preflight/preflight-quality-$PAIR.json" \
  --selection-aggregate "$CAMPAIGN_ROOT/aggregate.json" \
  --primary-campaign-root "$CAMPAIGN_ROOT" \
  --runner-bin "$TSX" \
  --runner-script "$RUNNER"

"$TSX" "$OPERATOR" stage-completion \
  --manifest "$CAMPAIGN_ROOT/turbo4/manifest.json" \
  --pair "$PAIR" \
  --output "$CAMPAIGN_ROOT/gates/turbo4-$PAIR.json"

"$TSX" "$OPERATOR" run-stage \
  --plan "$PLAN" \
  --phase turbo3 \
  --manifest "$CAMPAIGN_ROOT/turbo3/manifest.json" \
  --pair "$PAIR" \
  --preflight-evidence "$CAMPAIGN_ROOT/turbo3/preflight/preflight-quality-$PAIR.json" \
  --selection-aggregate "$CAMPAIGN_ROOT/aggregate.json" \
  --primary-campaign-root "$CAMPAIGN_ROOT" \
  --turbo4-completion "$CAMPAIGN_ROOT/gates/turbo4-$PAIR.json" \
  --turbo4-manifest "$CAMPAIGN_ROOT/turbo4/manifest.json" \
  --runner-bin "$TSX" \
  --runner-script "$RUNNER"
```

`stage-completion` is derived only from the exact current 270 validated,
operator-warmed q8_0/turbo4 records and binds their record-set SHA, campaign
identity, pair workload, cache, and stable hash. A stale, fabricated, or
cross-campaign completion cannot authorize turbo3.

Every error is a structured diagnostic on stderr. Bounded stdout/stderr is
retained for nonzero exits and timeouts after values from secret-like
environment keys (including warmup capabilities, API keys, passwords, secrets,
and tokens) are redacted; `--attempt-evidence` persists that typed build
failure without serializing the warmup capability. Protected roots such as
`/usr`, `/etc`, `/var`, `/proc`, and `/sys` are rejected for source, build,
campaign, evidence, and output paths. Never use `/usr/bin/llama-server`,
`sudo`, systemd, or install/mutate files below `/usr`. Preserve failed and
skipped evidence; absence is not a result.
