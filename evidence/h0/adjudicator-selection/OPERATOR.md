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
at the pin separately, then invoke one release build per backend:

```bash
for BACKEND in sycl vulkan openvino; do
  "$TSX" "$OPERATOR" build-runtime \
    --plan "$PLAN" \
    --source "$SOURCE" \
    --build-root "$BUILD_ROOT" \
    --backend "$BACKEND" \
    --jobs 12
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
generated full-SHA build metadata, Release cache flags, executable containment,
server version, and linked runtime libraries:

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
linkage to another campaign backend.

## Models and manifest materialization

Copy the template; never edit it in place:

```bash
install -d -m 700 "$CAMPAIGN_ROOT/compatibility"
cp "$REPOSITORY/evidence/h0/adjudicator-selection/manifest.compatibility.template.json" \
  "$CAMPAIGN_ROOT/compatibility/manifest.json"
chmod 600 "$CAMPAIGN_ROOT/compatibility/manifest.json"
```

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
parses bounded GGUF header metadata, and runs the isolated GGUF structure
checker. Fill the manifest with the emitted model and runtime evidence,
absolute binary/model paths, numeric context limits, and a separately stamped
campaign ID. For every model or backend unavailable at campaign time, remove
the runnable entry and append a `skippedPairs` entry containing its pair ID,
model name, backend, and reason. Never silently omit a matrix row.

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

"$TSX" "$OPERATOR" preflight \
  --plan "$PLAN" \
  --manifest "$CAMPAIGN_ROOT/compatibility/manifest.json" \
  --pair "$PAIR" \
  --model "$MODEL" \
  --cli-bin "$BUILD_DIR/bin/llama-cli" \
  --server-bin "$BUILD_DIR/bin/llama-server" \
  --bench-bin "$BUILD_DIR/bin/llama-bench" \
  --gpu-stats-bin /usr/bin/intel_gpu_top \
  --gpu-device drm:/dev/dri/card1 \
  --context-tokens 32768 \
  --evidence-dir "$CAMPAIGN_ROOT/preflight"
```

The operator owns and always stops its server and GPU sampler. I/O and startup
are time-bounded. It records:

- operation and health preflight results;
- input-token counts from the actual server for every distinct production
  prompt, and the maximum production depth;
- one cold and three warm request latencies;
- server `VmRSS` and `VmHWM` after those requests;
- raw bounded JSON GPU/VRAM samples;
- `llama-bench` production-depth prompt processing, `pp512`, and `tg64` at the
  measured production depth.

Copy the emitted preflight path into the pair's `serverConfiguration` before
running the stage.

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

`run-stage` starts the exact manifest server itself, waits for health, invokes
the runner through explicit absolute paths, and cleans up the process tree.
Compatibility requires the exact preflight evidence:

```bash
"$TSX" "$OPERATOR" run-stage \
  --plan "$PLAN" \
  --phase compatibility \
  --manifest "$CAMPAIGN_ROOT/compatibility/manifest.json" \
  --pair "$PAIR" \
  --preflight-evidence "$CAMPAIGN_ROOT/preflight/preflight-$PAIR.json" \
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

Only pairs whose gate record reports `passed: true` may be copied unchanged
into `quality/manifest.json`; set its stage to `quality` and keep all campaign
conditions identical. Add every compatibility-failed pair to `skippedPairs`
with its gate failure as the reason. Run quality with `--compatibility-gate`
pointing at that pair's record. A failed or absent record is rejected.

```bash
"$TSX" "$OPERATOR" run-stage \
  --plan "$PLAN" \
  --phase quality \
  --manifest "$CAMPAIGN_ROOT/quality/manifest.json" \
  --pair "$PAIR" \
  --preflight-evidence "$CAMPAIGN_ROOT/preflight/preflight-$PAIR.json" \
  --compatibility-gate "$CAMPAIGN_ROOT/gates/compatibility-$PAIR.json" \
  --runner-bin "$TSX" \
  --runner-script "$RUNNER"
```

Run the Task 3 aggregate only after full primary quality. TurboQuant manifests
contain only the selected winner, keep the same pair identity, set stage to
`quality`, and change only the cache value type. `turbo4` requires the aggregate
to prove that exact pair passed compatibility, completed primary quality, and
won selection. `turbo3` additionally requires a completion record emitted from
the full turbo4 record set. Run the earlier `preflight` command again against
each Turbo manifest so operation, server, prompt-depth, performance, and memory
evidence uses that manifest's exact cache type; store those records below the
corresponding Turbo directory and set each manifest's `preflightEvidence` to
that emitted absolute path. Then run:

```bash
"$TSX" "$OPERATOR" run-stage \
  --plan "$PLAN" \
  --phase turbo4 \
  --manifest "$CAMPAIGN_ROOT/turbo4/manifest.json" \
  --pair "$PAIR" \
  --preflight-evidence "$CAMPAIGN_ROOT/turbo4/preflight/preflight-$PAIR.json" \
  --selection-aggregate "$CAMPAIGN_ROOT/aggregate.json" \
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
  --preflight-evidence "$CAMPAIGN_ROOT/turbo3/preflight/preflight-$PAIR.json" \
  --selection-aggregate "$CAMPAIGN_ROOT/aggregate.json" \
  --turbo4-completion "$CAMPAIGN_ROOT/gates/turbo4-$PAIR.json" \
  --runner-bin "$TSX" \
  --runner-script "$RUNNER"
```

Every error is a structured diagnostic on stderr. Preserve failed and skipped
evidence; absence is not a result.
