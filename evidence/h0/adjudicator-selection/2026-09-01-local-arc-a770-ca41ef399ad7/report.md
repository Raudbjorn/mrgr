# H0 adjudicator-selection campaign: 2026-09-01-local-arc-a770-ca41ef399ad7

Artifact stamp: 2026-09-01 (campaign/destination label only; not execution time).
Execution boundary: 2026-09-02 (Atlantic/Reykjavik).

**Selection outcome: unexecuted.**
Stable aggregate SHA-256: `530b98773005c15018a17a5c30d4dd6a24fc768faefd786e4717e959e7b4c334`.

## Measured and unexecuted evidence

Compatibility is the complete 18-call gate stage. Selection and correctness ranking use only complete 270-call quality records. An unexecuted row is not a measurement and is never extrapolated.

| pair | compatibility | quality |
| --- | --- | --- |

### Explicit matrix skips

Unsupported or unavailable matrix cells remain evidence; they are not missing data.

| pair | model | backend | reason |
| --- | --- | --- | --- |
| gemma-4-12b-openvino-stateless | bartowski/gemma-4-12B-it | openvino-stateless | Unexecuted unavailable model: bounded local inspection identified Gemma4 v2 Merged Fp16, not the exact planned bartowski/gemma-4-12B-it candidate; clean OpenVINO configure also failed on its installed missing ONNX frontend library. |
| gemma-4-12b-sycl | bartowski/gemma-4-12B-it | sycl | Unexecuted unavailable model: bounded local inspection identified Gemma4 v2 Merged Fp16, not the exact planned bartowski/gemma-4-12B-it candidate; the single bounded SYCL resume also timed out at Ninja 259/288 before required executables completed, so the file was not relabelled or executed. |
| gemma-4-12b-vulkan | bartowski/gemma-4-12B-it | vulkan | Unexecuted unavailable model: bounded local inspection identified Gemma4 v2 Merged Fp16, not the exact planned bartowski/gemma-4-12B-it candidate; the Vulkan build also failed, so the file was not relabelled or executed. |
| gpt-oss-20b-openvino-stateless | gpt-oss-20b | openvino-stateless | Unexecuted unsupported control: the pinned OpenVINO GGUF matrix does not validate gpt-oss MoE/MXFP4 expert tensors; native OVMS is out of scope, and the clean OpenVINO configure also failed on its installed missing ONNX frontend library. |
| gpt-oss-20b-sycl | gpt-oss-20b | sycl | Unexecuted: the single bounded clean isolated pinned SYCL resume reached Ninja 259/288 and built libggml-sycl but timed out at 1800000 ms before any of the five required executables completed; no runtime identity, operation/server/performance preflight, or compatibility calls exist. |
| gpt-oss-20b-vulkan | gpt-oss-20b | vulkan | Unexecuted: the clean isolated pinned Vulkan build failed while generating MXFP4/NVFP4 OCP shaders because shaderc optimization reported Invalid capability operand 4229; no runtime identity or later-stage evidence exists. |
| incumbent-qwen3-coder-30b-a3b-openvino-stateless | Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL | openvino-stateless | Unexecuted unsupported control: numeric general.file_type 12 proves only the Q3_K family rather than exact Q3_K_XL; the planned Q3 row is outside the pinned OpenVINO precision matrix and Qwen3-Coder MoE is not validated GPU-stateless, while clean OpenVINO configure also failed on its installed missing ONNX frontend library. |
| incumbent-qwen3-coder-30b-a3b-sycl | Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL | sycl | Unexecuted: bounded GGUF inspection found numeric general.file_type 12, which the pinned fork defines as Q3_K_M and which proves only the Q3_K family, not exact planned Q3_K_XL; independently, the single bounded SYCL resume reached Ninja 259/288 and built libggml-sycl but timed out at 1800000 ms before any of the five required executables completed, so no runtime identity or later-stage calls exist. |
| incumbent-qwen3-coder-30b-a3b-vulkan | Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL | vulkan | Unexecuted: bounded GGUF inspection found numeric general.file_type 12, which proves only the Q3_K family rather than exact Q3_K_XL; independently, the clean isolated pinned Vulkan build failed while generating MXFP4/NVFP4 OCP shaders because shaderc optimization reported Invalid capability operand 4229; no runtime identity or later-stage evidence exists. |
| qwen3-14b-official-openvino-stateless | Qwen/Qwen3-14B-GGUF | openvino-stateless | Unexecuted unavailable model: the exact official Qwen/Qwen3-14B-GGUF Q4_K_M candidate is absent locally and this campaign did not download a multi-GB model; no identity, preflight, or compatibility calls exist. |
| qwen3-14b-official-sycl | Qwen/Qwen3-14B-GGUF | sycl | Unexecuted unavailable model: the exact official Qwen/Qwen3-14B-GGUF Q4_K_M candidate is absent locally and this campaign did not download a multi-GB model; no identity, preflight, or compatibility calls exist. |
| qwen3-14b-official-vulkan | Qwen/Qwen3-14B-GGUF | vulkan | Unexecuted unavailable model: the exact official Qwen/Qwen3-14B-GGUF Q4_K_M candidate is absent locally and this campaign did not download a multi-GB model; no identity, preflight, or compatibility calls exist. |

## Per-arm quality counts

Only measured quality stages appear in this table.

| pair | arm | calls | correct | wrong | halt | failed |
| --- | --- | ---: | ---: | ---: | ---: | ---: |

## Warm latency

Only calls recorded with `timings.warm: true` contribute; cold calls are excluded.

| pair | compatibility n | compatibility p50 ms | compatibility p95 ms | quality n | quality p50 ms | quality p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |

## Paired quality comparisons

No challenger has complete quality evidence, so no paired comparison was executed.

## Selection rationale

Every matrix pair is explicitly unexecuted; no compatibility or quality measurement exists.

No challenger has complete quality evidence, so there is no measured challenger disposition.

## TurboQuant status

q8_0/turbo4 and q8_0/turbo3 are unexecuted because no selected winner exists.

## Historical and downstream boundaries

The 2026-08-31 result remains historical evidence: it recorded no pin change after its own compatibility probe. This campaign does not rewrite, merge, or reinterpret that artifact as current measured evidence.

Whole-H0-artifact research tasks are not the merge-adjudicator selection criterion. This campaign ranks the adjudicator on the frozen merge-adjudication contract; broader research usefulness is a separate question.

Any production pin update and any full H0 rerun are separate work. This aggregation performs neither.
