import { spawn } from "node:child_process";
import { copyFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as operatorModule from "../../../../evidence/h0/adjudicator-selection/operator.js";

import {
	buildRuntimeCommands,
	evaluateWorkflowGate,
	loadOperatorPlan,
	planPairPreflight,
	readGgufMetadata,
	runBoundedCommand,
	terminateOwnedProcessGroups,
	validateModelEvidence,
	validateManifestMatrix,
	validateOperatorPlan,
	validateRuntimeBuildEvidence,
	validateSourceCheckoutEvidence,
} from "../../../../evidence/h0/adjudicator-selection/operator.js";
import { planCampaignPair, validateCampaignManifest } from "../../../../evidence/h0/adjudicator-selection/runner.js";
import { atomicWriteJson, main as operatorMain, validateBoundExecutionIdentity } from "../../../../evidence/h0/_adjudicator_selection_operator.js";
import * as operatorCliModule from "../../../../evidence/h0/_adjudicator_selection_operator.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const PLAN_PATH = join(REPO_ROOT, "evidence/h0/adjudicator-selection/campaign-plan.json");
const TEMPLATE_PATH = join(REPO_ROOT, "evidence/h0/adjudicator-selection/manifest.compatibility.template.json");
const QUALITY_TEMPLATE_PATH = join(REPO_ROOT, "evidence/h0/adjudicator-selection/manifest.quality.template.json");
const OPERATOR_PATH = join(REPO_ROOT, "evidence/h0/_adjudicator_selection_operator.ts");
const RUNBOOK_PATH = join(REPO_ROOT, "evidence/h0/adjudicator-selection/OPERATOR.md");
const PINNED_REPOSITORY = "https://github.com/Raudbjorn/ggml-llama.cpp";
const PINNED_COMMIT = "ca41ef399ad791c53e17c5bccc92aa5663287bf4";
const temporaryDirectories: string[] = [];

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object" && value !== null) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

function digest(value: Uint8Array | string): string {
	return createHash("sha256").update(value).digest("hex");
}

async function processIsRunning(pid: number): Promise<boolean> {
	try {
		const processStat = await readFile(`/proc/${pid}/stat`, "utf8");
		return processStat.slice(processStat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
	} catch {
		return false;
	}
}

afterEach(async () => {
	for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("adjudicator operator plan", () => {
	it("materializes frozen inputs and both templates beneath an external campaign root that dry-plans", async () => {
		const campaignRoot = await mkdtemp(join(REPO_ROOT, ".external-campaign-materialization-"));
		temporaryDirectories.push(campaignRoot);
		const stdout: string[] = [];
		const stderr: string[] = [];
		expect(await operatorMain(["materialize-campaign", "--campaign-root", campaignRoot], { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) }), stderr.join("\n")).toBe(0);
		for (const stage of ["compatibility", "quality"] as const) {
			const manifestPath = join(campaignRoot, stage, "manifest.json");
			const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
			expect(manifest.corpus.path).toBe("../inputs/corpus.json");
			expect(manifest.decisionSchema.path).toBe("../inputs/decision-schema.json");
			manifest.pairs = manifest.pairs.map((pair: Record<string, unknown>) => ({ ...pair, model: { ...(pair.model as Record<string, unknown>), sha256: "a".repeat(64) }, runtime: { ...(pair.runtime as Record<string, unknown>), build: "fixture-build" } }));
			await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);
			const planned = await planCampaignPair({ manifestPath, pairId: manifest.pairs[0].pairId });
			expect(planned, stage).toMatchObject({ ok: true });
			if (planned.ok) expect(planned.value.calls).toHaveLength(stage === "compatibility" ? 18 : 270);
		}
		expect(await readFile(join(campaignRoot, "inputs", "corpus.json"))).toEqual(await readFile(join(REPO_ROOT, "evidence/h0/corpus.json")));
		expect(await readFile(join(campaignRoot, "inputs", "decision-schema.json"))).toEqual(await readFile(join(REPO_ROOT, "evidence/h0/decision-schema.json")));
		await writeFile(join(campaignRoot, "inputs", "triples-jq-diff3.jsonl"), "{}\n", { flag: "a" });
		const compatibility = JSON.parse(await readFile(join(campaignRoot, "compatibility", "manifest.json"), "utf8"));
		expect(await planCampaignPair({ manifestPath: join(campaignRoot, "compatibility", "manifest.json"), pairId: compatibility.pairs[0].pairId })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("SHA-256") } });
	});

	it("expands the four ordered candidates into an explicit supported/conditional/skip matrix", async () => {
		const result = await loadOperatorPlan(PLAN_PATH);
		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.runtime).toEqual({ repository: PINNED_REPOSITORY, commit: PINNED_COMMIT });
		expect(result.value.candidates.map((candidate) => [candidate.modelName, candidate.ggufQuant])).toEqual([
			["Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL", "Q3_K_XL"],
			["gpt-oss-20b", "Q4_K_M"],
			["bartowski/gemma-4-12B-it", "Q4_K_M"],
			["Qwen/Qwen3-14B-GGUF", "Q4_K_M"],
		]);
		expect(result.value.matrix).toHaveLength(12);
		for (const candidate of result.value.candidates) {
			const rows = result.value.matrix.filter((row) => row.candidateId === candidate.candidateId);
			expect(rows.map((row) => row.backend)).toEqual(["sycl", "vulkan", "openvino-stateless"]);
			expect(rows.slice(0, 2).every((row) => row.disposition === "supported-after-preflight")).toBe(true);
		}
		expect(result.value.matrix.filter((row) => row.backend === "openvino-stateless").map((row) => [row.candidateId, row.disposition])).toEqual([
			["incumbent-qwen3-coder-30b-a3b", "skip"],
			["gpt-oss-20b", "skip"],
			["gemma-4-12b", "conditional-after-preflight"],
			["qwen3-14b-official", "conditional-after-preflight"],
		]);
		expect(result.value.matrix.filter((row) => row.disposition === "skip").every((row) => row.reason.length > 0)).toBe(true);
		expect(result.value.cacheSequence).toEqual([
			{ phase: "primary", keyType: "q8_0", valueType: "f16" },
			{ phase: "turbo-1", keyType: "q8_0", valueType: "turbo4" },
			{ phase: "turbo-2", keyType: "q8_0", valueType: "turbo3" },
		]);
	});

	it("rejects a matrix with an implicit missing row or an unreasoned skip", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const missing = { ...loaded.value, matrix: loaded.value.matrix.slice(1) };
		expect(validateOperatorPlan(missing)).toMatchObject({ ok: false, error: { kind: "operator-plan" } });
		const skipIndex = loaded.value.matrix.findIndex((row) => row.disposition === "skip");
		const matrix = loaded.value.matrix.map((row, index) => index === skipIndex ? { ...row, reason: "" } : row);
		expect(validateOperatorPlan({ ...loaded.value, matrix })).toMatchObject({ ok: false, error: { kind: "operator-plan" } });
	});

	it("checks the runner template repository pin and validates explicit skipped pairs", async () => {
		const template = JSON.parse(await readFile(TEMPLATE_PATH, "utf8")) as Record<string, unknown>;
		const pairs = template.pairs as Array<Record<string, unknown>>;
		const plan = await loadOperatorPlan(PLAN_PATH);
		if (!plan.ok) throw new Error(plan.error.message);
		expect(pairs.map((pair) => pair.pairId)).toEqual(plan.value.matrix.filter((row) => row.disposition !== "skip").map((row) => row.pairId));
		expect((template.skippedPairs as Array<Record<string, unknown>>).map((pair) => pair.pairId)).toEqual(plan.value.matrix.filter((row) => row.disposition === "skip").map((row) => row.pairId));
		const materialized = {
			...template,
			pairs: pairs.map((pair) => ({
				...pair,
				model: { ...(pair.model as Record<string, unknown>), sha256: "a".repeat(64) },
				runtime: { ...(pair.runtime as Record<string, unknown>), build: "verified-build-identity" },
			})),
		};
		const valid = validateCampaignManifest(materialized, false);
		expect(valid).toMatchObject({ ok: true });
		if (!valid.ok) return;
		expect(valid.value.skippedPairs).toHaveLength(2);
		expect((valid.value.skippedPairs ?? []).every((row) => row.reason.length > 0)).toBe(true);
		expect(validateManifestMatrix(plan.value, valid.value)).toMatchObject({ ok: true });
		expect(validateManifestMatrix(plan.value, { ...valid.value, skippedPairs: valid.value.skippedPairs?.map((row, index) => index === 0 ? { ...row, backend: "vulkan" } : row) })).toMatchObject({ ok: false });

		const wrongRepository = {
			...materialized,
			pairs: (materialized.pairs as Array<Record<string, unknown>>).map((pair, index) => index === 0
				? { ...pair, runtime: { ...(pair.runtime as Record<string, unknown>), repository: "https://example.invalid/fork" } }
				: pair),
		};
		expect(validateCampaignManifest(wrongRepository, false)).toMatchObject({ ok: false, error: { kind: "startup" } });
	});

	it("checks in matching compatibility and quality templates with hashed execution evidence fields", async () => {
		const compatibility = JSON.parse(await readFile(TEMPLATE_PATH, "utf8")) as Record<string, unknown>;
		const quality = JSON.parse(await readFile(QUALITY_TEMPLATE_PATH, "utf8")) as Record<string, unknown>;
		expect(compatibility.stage).toBe("compatibility");
		expect(quality.stage).toBe("quality");
		expect({ ...quality, stage: "compatibility" }).toEqual(compatibility);
		for (const pair of compatibility.pairs as Array<Record<string, unknown>>) {
			const config = pair.serverConfiguration as Record<string, unknown>;
			const model = pair.model as Record<string, unknown>;
			expect((model.ggufMetadata as Record<string, unknown>).tensorTypes).toEqual({ tensorCount: "REPLACE_WITH_LLAMA_GGUF_TENSOR_COUNT", counts: "REPLACE_WITH_CANONICAL_SORTED_LLAMA_GGUF_TENSOR_TYPE_COUNTS" });
			for (const field of ["binary", "cliBinary", "benchBinary", "tokenizeBinary", "ggufBinary", "binarySha256", "cliBinarySha256", "benchBinarySha256", "tokenizeBinarySha256", "ggufBinarySha256", "runtimeEvidence", "runtimeEvidenceDigest", "modelPath", "modelEvidence", "modelEvidenceDigest", "preflightEvidenceByStage"]) expect(config).toHaveProperty(field);
			expect(config.preflightEvidenceByStage).toEqual(expect.objectContaining({ compatibility: expect.any(String), quality: expect.any(String) }));
		}
	});
});

describe("adjudicator operator workflow", () => {
	it("builds three isolated Release directories with one backend enabled per build", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		for (const backend of ["sycl", "vulkan", "openvino"] as const) {
			const result = buildRuntimeCommands(loaded.value, {
				sourceRepository: "/tmp/source checkout",
				buildRoot: "/tmp/build root",
				backend,
				jobs: 4,
				cCompiler: "/opt/intel/oneapi/compiler/latest/bin/icx",
				cxxCompiler: "/opt/intel/oneapi/compiler/latest/bin/icpx",
				oneapiRoot: "/opt/intel/oneapi",
			});
			expect(result).toMatchObject({ ok: true });
			if (!result.ok) continue;
			expect(result.value.buildDirectory).toBe(`/tmp/build root/${backend}-release-ca41ef399ad7`);
			expect(result.value.configure.executable).toBe("cmake");
			expect(result.value.configure.args).toContain("-DCMAKE_BUILD_TYPE=Release");
			expect(result.value.configure.args).toContain(`-DGGML_${backend === "openvino" ? "OPENVINO" : backend.toUpperCase()}=ON`);
			expect(result.value.configure.args).toEqual(expect.arrayContaining([
				"-DCMAKE_C_COMPILER=/opt/intel/oneapi/compiler/latest/bin/icx",
				"-DCMAKE_CXX_COMPILER=/opt/intel/oneapi/compiler/latest/bin/icpx",
				"-DCMAKE_C_COMPILER_LAUNCHER=",
				"-DCMAKE_CXX_COMPILER_LAUNCHER=",
			]));
			if (backend === "sycl") {
				expect(result.value.configure.args).toContain("-DGGML_SYCL_DEVICE_ARCH=acm-g10");
				expect(result.value.configure.args).toContain("-DMKL_DIR=/opt/intel/oneapi/mkl/latest/lib/cmake/mkl");
				 expect(result.value.configure.args).toContain("-DTBB_DIR=/opt/intel/oneapi/tbb/latest/lib/cmake/tbb");
				expect(result.value.configure.args).toContain("-DCMAKE_CXX_FLAGS=-I/opt/intel/oneapi/mkl/latest/include");
				expect(result.value.configure.args).toContain("-DONEAPI_ROOT=/opt/intel/oneapi");
				expect(result.value.configure.args).toContain("-DCMPLR_ROOT=/opt/intel/oneapi/compiler/latest");
				expect(result.value.configure.args).toContain("-DMKLROOT=/opt/intel/oneapi/mkl/latest");
				expect(result.value.configure.args).toContain("-DTBBROOT=/opt/intel/oneapi/tbb/latest");
			}
			expect(result.value.configure.env).toEqual(expect.objectContaining({ ONEAPI_ROOT: "/opt/intel/oneapi", CMPLR_ROOT: "/opt/intel/oneapi/compiler/latest", MKLROOT: "/opt/intel/oneapi/mkl/latest", TBBROOT: "/opt/intel/oneapi/tbb/latest", CC: "/opt/intel/oneapi/compiler/latest/bin/icx", CXX: "/opt/intel/oneapi/compiler/latest/bin/icpx" }));
			expect(result.value.build.env).toEqual(result.value.configure.env);
			expect(result.value.configure.args.filter((argument) => /^-DGGML_(SYCL|VULKAN|OPENVINO)=ON$/.test(argument))).toHaveLength(1);
			expect(result.value.build.args).toEqual(expect.arrayContaining(["--parallel", "4", "--target", "llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"]));
		}
	});

	it("rejects relative and protected output paths before normalization", () => {
		const validate = (operatorModule as unknown as { validateSafeOperatorPath?: (path: string, label: string) => { ok: boolean } }).validateSafeOperatorPath;
		expect(validate).toBeTypeOf("function");
		if (validate === undefined) return;
		expect(validate("relative/output", "evidence directory")).toMatchObject({ ok: false });
		for (const path of ["/usr/local/campaign", "/etc/campaign", "/var/lib/campaign", "/opt/campaign", "/srv/campaign", "/proc/campaign", "/sys/campaign"]) expect(validate(path, "campaign root")).toMatchObject({ ok: false });
		expect(validate("/mnt/mrgr/campaign with spaces", "campaign root")).toMatchObject({ ok: true });
	});

	it("parses representative llama-bench JSONL into exact numeric pp512 and tg64 metrics", () => {
		const parse = (operatorModule as unknown as { parseBenchmarkMetrics?: (output: string, expected: unknown) => { ok: boolean; value?: unknown } }).parseBenchmarkMetrics;
		expect(parse).toBeTypeOf("function");
		if (parse === undefined) return;
		const pp = JSON.stringify({ build_commit: "ca41ef39", model_filename: "gemma.gguf", type_k: "q8_0", type_v: "f16", n_prompt: 512, n_gen: 0, n_depth: 0, avg_ts: 321.5, stddev_ts: 2.5, samples_ts: [319, 324] });
		const tg = JSON.stringify({ build_commit: "ca41ef39", model_filename: "gemma.gguf", type_k: "q8_0", type_v: "f16", n_prompt: 0, n_gen: 64, n_depth: 12345, avg_ts: 18.25, stddev_ts: 0.25, samples_ts: [18, 18.5] });
		expect(parse(pp, { promptTokens: 512, generationTokens: 0, depthTokens: 0, keyType: "q8_0", valueType: "f16" })).toMatchObject({ ok: true, value: { tokensPerSecond: 321.5, sampleCount: 2 } });
		expect(parse(tg, { promptTokens: 0, generationTokens: 64, depthTokens: 12345, keyType: "q8_0", valueType: "f16" })).toMatchObject({ ok: true, value: { tokensPerSecond: 18.25, sampleCount: 2 } });
		expect(parse(JSON.stringify({ n_prompt: 512, n_gen: 0, n_depth: 0, avg_ts: "fast" }), { promptTokens: 512, generationTokens: 0, depthTokens: 0, keyType: "q8_0", valueType: "f16" })).toMatchObject({ ok: false });
	});

	it("parses numeric Intel GPU memory samples and rejects nonempty fake output", () => {
		const parse = (operatorModule as unknown as { parseGpuMemorySamples?: (output: string) => { ok: boolean; value?: unknown } }).parseGpuMemorySamples;
		expect(parse).toBeTypeOf("function");
		if (parse === undefined) return;
		const fixture = JSON.stringify([{ period: { duration: 250 }, "physical-memory": { local0: { used: 7_654_321, total: 17_179_869_184 } } }]);
		expect(parse(fixture)).toEqual({ ok: true, value: [{ vramBytes: 7_654_321, totalVramBytes: 17_179_869_184 }] });
		expect(parse("GPU looked fine")).toMatchObject({ ok: false });
		expect(parse(JSON.stringify([{ period: { duration: 250 } }]))).toMatchObject({ ok: false });
	});

	it("validates the actual server response channel and decision schema before warm authorization", () => {
		const validate = (operatorModule as unknown as { validateServerDecisionResponse?: (value: unknown) => { ok: boolean; value?: unknown } }).validateServerDecisionResponse;
		expect(validate).toBeTypeOf("function");
		if (validate === undefined) return;
		const response = { choices: [{ message: { content: '{"decision":"halt","reason":"fixture"}' } }], usage: { prompt_tokens: 111, completion_tokens: 7 } };
		expect(validate(response)).toMatchObject({ ok: true, value: { channel: "content", decision: { decision: "halt", reason: "fixture" }, inputTokens: 111, outputTokens: 7 } });
		expect(validate({ choices: [{ message: { content: response.choices[0]!.message.content, reasoning_content: '{"decision":"keep_theirs","reason":"ignored"}' } }], usage: response.usage })).toMatchObject({ ok: true, value: { channel: "content", decision: { decision: "halt", reason: "fixture" } } });
		expect(validate({ choices: [{ message: { content: "", reasoning_content: 'analysis {"decision":"compose","reason":"reasoning fixture"}' } }], usage: response.usage })).toMatchObject({ ok: true, value: { channel: "reasoning_content", decision: { decision: "compose", reason: "reasoning fixture" } } });
		expect(validate({ status: "ok" })).toMatchObject({ ok: false });
	});

	it("rejects atomic evidence whose serialized bytes exceed the reader-compatible cap", () => {
		const serialize = (operatorModule as unknown as { serializeBoundedJson?: (value: unknown, maximumBytes: number) => { ok: boolean; value?: Uint8Array } }).serializeBoundedJson;
		expect(serialize).toBeTypeOf("function");
		if (serialize === undefined) return;
		expect(serialize({ evidence: "x".repeat(64) }, 256)).toMatchObject({ ok: true });
		expect(serialize({ evidence: "x".repeat(300) }, 256)).toMatchObject({ ok: false, error: { kind: "output-limit" } });
	});

	it("does not leave a partial file when combined evidence exceeds the atomic reader cap", async () => {
		const directory = await mkdtemp(join(tmpdir(), "operator output cap "));
		temporaryDirectories.push(directory);
		const output = join(directory, "too-large.json");
		await expect(atomicWriteJson(output, { combinedEvidence: "x".repeat(16_777_216) })).rejects.toThrow(/exceeds 16777216 bytes/);
		await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("constructs operation, isolated-server, tokenizer-depth, and benchmark preflights with primary cache types", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const result = planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-openvino-stateless",
			modelPath: "/tmp/models with spaces/gemma.gguf",
			cliBinary: "/tmp/openvino build/bin/llama-cli",
			serverBinary: "/tmp/openvino build/bin/llama-server",
			benchBinary: "/tmp/openvino build/bin/llama-bench",
			endpoint: "http://127.0.0.1:18089",
			contextTokens: 16_384,
			productionPromptDepth: 12_345,
		});
		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.operation.env).toMatchObject({ GGML_OPENVINO_DEVICE: "GPU", GGML_OPENVINO_STATEFUL_EXECUTION: "0" });
		expect(result.value.server.executable).toBe("/tmp/openvino build/bin/llama-server");
		expect(result.value.server.args).toEqual(expect.arrayContaining(["--host", "127.0.0.1", "--port", "18089", "-ctk", "q8_0", "-ctv", "f16"]));
		expect(result.value.tokenDepthEndpoint).toBe("http://127.0.0.1:18089/v1/chat/completions/input_tokens");
		expect(result.value.benchmarks.map((entry) => entry.label)).toEqual(["production-pp", "pp512", "tg64-at-production-depth"]);
		expect(result.value.benchmarks[0]?.command.args).toEqual(expect.arrayContaining(["-p", "12345", "-n", "0"]));
		expect(result.value.benchmarks[2]?.command.args).toEqual(expect.arrayContaining(["-p", "0", "-n", "64", "-d", "12345"]));
		const turbo = planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-sycl",
			modelPath: "/tmp/gemma.gguf",
			cliBinary: "/tmp/sycl build/bin/llama-cli",
			serverBinary: "/tmp/sycl build/bin/llama-server",
			benchBinary: "/tmp/sycl build/bin/llama-bench",
			endpoint: "http://127.0.0.1:18085",
			contextTokens: 16_384,
			productionPromptDepth: 1_024,
			cache: { keyType: "q8_0", valueType: "turbo4" },
		});
		expect(turbo).toMatchObject({ ok: true });
		if (turbo.ok) expect(turbo.value.server.args).toEqual(expect.arrayContaining(["-ctk", "q8_0", "-ctv", "turbo4"]));
		expect(planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-sycl", modelPath: "/tmp/gemma.gguf", cliBinary: "/tmp/llama-cli", serverBinary: "/tmp/llama-server", benchBinary: "/tmp/llama-bench", endpoint: "http://127.0.0.1:18085", contextTokens: 16_384, productionPromptDepth: 1_024, cache: { keyType: "f16", valueType: "f16" },
		})).toMatchObject({ ok: false });
	});

	it("constructs server argv from every strict operational configuration field", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const result = planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-sycl", modelPath: "/tmp/gemma.gguf", cliBinary: "/tmp/llama-cli", serverBinary: "/tmp/llama-server", benchBinary: "/tmp/llama-bench", endpoint: "http://127.0.0.1:18085", contextTokens: 16_384, productionPromptDepth: 1_024,
			serverConfiguration: { host: "127.0.0.1", port: 18085, contextTokens: 16_384, gpuLayers: 7, jinja: true, parallelism: 2, requestTimeoutSeconds: 91 },
		});
		if (!result.ok) throw new Error(result.error.message);
		expect(result.value.server.args).toEqual(expect.arrayContaining(["-c", "16384", "-ngl", "7", "--host", "127.0.0.1", "--port", "18085", "--jinja", "--parallel", "2", "--timeout", "91"]));
		expect(planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-sycl", modelPath: "/tmp/gemma.gguf", cliBinary: "/tmp/llama-cli", serverBinary: "/tmp/llama-server", benchBinary: "/tmp/llama-bench", endpoint: "http://127.0.0.1:18085", contextTokens: 16_384, productionPromptDepth: 1_024,
			serverConfiguration: { host: "127.0.0.1", port: 18086, contextTokens: 16_384, gpuLayers: 7, jinja: true, parallelism: 2, requestTimeoutSeconds: 91 },
		})).toMatchObject({ ok: false });
	});

	it("emits argv-only, nonprivileged build and preflight commands", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const build = buildRuntimeCommands(loaded.value, {
			sourceRepository: "/tmp/source with spaces",
			buildRoot: "/tmp/build with spaces",
			backend: "sycl",
			jobs: 2,
			cCompiler: "/opt/intel/oneapi/compiler/latest/bin/icx",
			cxxCompiler: "/opt/intel/oneapi/compiler/latest/bin/icpx",
			oneapiRoot: "/opt/intel/oneapi",
		});
		if (!build.ok) throw new Error(build.error.message);
		const preflight = planPairPreflight(loaded.value, { pairId: "incumbent-qwen3-coder-30b-a3b-sycl", modelPath: "/tmp/model with spaces.gguf", cliBinary: "/tmp/build/bin/llama-cli", serverBinary: "/tmp/build/bin/llama-server", benchBinary: "/tmp/build/bin/llama-bench", endpoint: "http://127.0.0.1:18081", contextTokens: 8_192, productionPromptDepth: 1_024 });
		if (!preflight.ok) throw new Error(preflight.error.message);
		const commands = [...build.value.sourceChecks, build.value.configure, build.value.build, preflight.value.operation, preflight.value.server, ...preflight.value.benchmarks.map((entry) => entry.command)];
		expect(commands.every((command) => !["sudo", "systemctl"].includes(command.executable))).toBe(true);
		expect(commands.every((command) => !command.args.some((argument) => argument.startsWith("/usr/bin/llama-")))).toBe(true);
		expect(commands.every((command) => !(command as { shell?: unknown }).shell)).toBe(true);
		expect(planPairPreflight(loaded.value, { pairId: "incumbent-qwen3-coder-30b-a3b-sycl", modelPath: "/tmp/model.gguf", cliBinary: "/tmp/build/bin/llama-cli", serverBinary: "/usr/bin/llama-server", benchBinary: "/tmp/build/bin/llama-bench", endpoint: "http://127.0.0.1:18081", contextTokens: 8_192, productionPromptDepth: 1_024 })).toMatchObject({ ok: false });
	});

	it("checks in an executable operator and documents every evidence gate", async () => {
		expect((await stat(OPERATOR_PATH)).mode & 0o111).not.toBe(0);
		const runbook = await readFile(RUNBOOK_PATH, "utf8");
		for (const contract of ["compatibility-gate", "selection-aggregate", "stage-completion", "turbo4-completion", "input-token", "pp512", "tg64", "VmRSS", "VRAM"]) expect(runbook).toContain(contract);
	});

	it("fails closed on the wrong source origin/commit, a dirty checkout, or the wrong linked backend", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const cleanSource = { origin: PINNED_REPOSITORY, head: PINNED_COMMIT, porcelain: "" };
		expect(validateSourceCheckoutEvidence(loaded.value, cleanSource)).toMatchObject({ ok: true });
		expect(validateSourceCheckoutEvidence(loaded.value, { ...cleanSource, origin: "https://example.invalid/fork" })).toMatchObject({ ok: false });
		expect(validateSourceCheckoutEvidence(loaded.value, { ...cleanSource, head: "0".repeat(40) })).toMatchObject({ ok: false });
		expect(validateSourceCheckoutEvidence(loaded.value, { ...cleanSource, porcelain: "?? untracked" })).toMatchObject({ ok: false });

		const syclBuild = {
			backend: "sycl" as const,
			buildDirectory: "/tmp/build root/sycl-release-ca41ef399ad7",
			cmakeCache: "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_C_COMPILER:FILEPATH=/opt/intel/oneapi/compiler/latest/bin/icx\nCMAKE_CXX_COMPILER:FILEPATH=/opt/intel/oneapi/compiler/latest/bin/icpx\nCMAKE_C_COMPILER_LAUNCHER:STRING=\nCMAKE_CXX_COMPILER_LAUNCHER:STRING=\nCMAKE_CXX_FLAGS:STRING=-I/opt/intel/oneapi/mkl/latest/include\nONEAPI_ROOT:UNINITIALIZED=/opt/intel/oneapi\nCMPLR_ROOT:UNINITIALIZED=/opt/intel/oneapi/compiler/latest\nMKLROOT:UNINITIALIZED=/opt/intel/oneapi/mkl/latest\nTBBROOT:UNINITIALIZED=/opt/intel/oneapi/tbb/latest\nMKL_DIR:UNINITIALIZED=/opt/intel/oneapi/mkl/latest/lib/cmake/mkl\nTBB_DIR:UNINITIALIZED=/opt/intel/oneapi/tbb/latest/lib/cmake/tbb\nGGML_SYCL_DEVICE_ARCH:STRING=acm-g10\nGGML_SYCL:BOOL=ON\nGGML_VULKAN:BOOL=OFF\nGGML_OPENVINO:BOOL=OFF\n",
			buildMetadata: JSON.stringify({ source_sha: PINNED_COMMIT, build_mode: "default", sycl_device_arch: "acm-g10" }),
			binaries: ["llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"].map((name) => `/tmp/build root/sycl-release-ca41ef399ad7/bin/${name}`),
			versionOutput: "llama-server build 1 (ca41ef39)",
			linkedLibraries: "libsycl.so => /opt/intel/lib/libsycl.so\nlibze_loader.so => /usr/lib/libze_loader.so\n",
		};
		expect(validateRuntimeBuildEvidence(loaded.value, syclBuild)).toMatchObject({ ok: true });
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, buildMetadata: JSON.stringify({ source_sha: "0".repeat(40) }) })).toMatchObject({ ok: false });
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, cmakeCache: syclBuild.cmakeCache.replace("GGML_VULKAN:BOOL=OFF", "GGML_VULKAN:BOOL=ON") })).toMatchObject({ ok: false });
		for (const root of ["ONEAPI_ROOT", "CMPLR_ROOT", "MKLROOT", "TBBROOT", "MKL_DIR", "TBB_DIR"] as const) {
			expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, cmakeCache: syclBuild.cmakeCache.replace(new RegExp(`^${root}:[^=]+=.*$`, "m"), `${root}:UNINITIALIZED=/tmp/substituted`) }), root).toMatchObject({ ok: false });
		}
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, linkedLibraries: "libvulkan.so => /usr/lib/libvulkan.so\n" })).toMatchObject({ ok: false });
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, binaries: ["/usr/bin/llama-server", ...syclBuild.binaries.slice(1)] })).toMatchObject({ ok: false });
	});

	it("requires the model SHA, candidate identity, quant, and GGUF metadata fields to agree", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const evidence = {
			candidateId: "gemma-4-12b",
			expectedSha256: "a".repeat(64),
			actualSha256: "a".repeat(64),
			metadata: { version: 3, generalName: "bartowski/gemma-4-12B-it", architecture: "gemma4", fileType: 15, tensorTypes: { tensorCount: 3, counts: [{ typeId: 0, typeName: "F32", count: 1 }, { typeId: 12, typeName: "Q4_K", count: 2 }] } },
		};
		expect(validateModelEvidence(loaded.value, evidence)).toMatchObject({ ok: true });
		expect(validateModelEvidence(loaded.value, { ...evidence, actualSha256: "b".repeat(64) })).toMatchObject({ ok: false });
		expect(validateModelEvidence(loaded.value, { ...evidence, metadata: { ...evidence.metadata, fileType: 16 } })).toMatchObject({ ok: false });
		expect(validateModelEvidence(loaded.value, { ...evidence, metadata: { ...evidence.metadata, generalName: "" } })).toMatchObject({ ok: false });
		expect(validateModelEvidence(loaded.value, { ...evidence, metadata: { ...evidence.metadata, tensorTypes: { tensorCount: 3, counts: [{ typeId: 0, typeName: "F32", count: 3 }] } } })).toMatchObject({ ok: false, error: { message: expect.stringContaining("Q4_K") } });
		expect(validateModelEvidence(loaded.value, { ...evidence, metadata: { ...evidence.metadata, tensorTypes: { tensorCount: 2, counts: [{ typeId: 12, typeName: "Q4_K", count: 3 }] } } })).toMatchObject({ ok: false });
	});

	it("rehashes and binds the exact backend, five binaries, build flags, GGUF, and manifest metadata", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const directory = await mkdtemp("/tmp/bound execution identity ");
		temporaryDirectories.push(directory);
		const sourceRepository = join(directory, "pinned source");
		for (const command of [
			{ executable: "git", args: ["clone", "--shared", "/mnt/mrgr/llama-cpp-sycl-turbo/Raudbjorn-fork", sourceRepository] },
			{ executable: "git", args: ["-C", sourceRepository, "remote", "set-url", "origin", PINNED_REPOSITORY] },
			{ executable: "git", args: ["-C", sourceRepository, "checkout", "--detach", PINNED_COMMIT] },
		]) {
			const prepared = await runBoundedCommand(command, { timeoutMs: 30_000, maximumOutputBytes: 4_194_304 });
			if (!prepared.ok) throw new Error(prepared.error.message);
		}
		const buildDirectory = join(directory, "sycl-release-ca41ef399ad7");
		const binaryDirectory = join(buildDirectory, "bin");
		await mkdir(binaryDirectory, { recursive: true });
		const librarySource = join(directory, "sycl.c");
		const mainSource = join(directory, "main.c");
		const libraryPath = join(directory, "libsycl.so");
		const compiledBinary = join(directory, "fixture-llama");
		await writeFile(librarySource, "void sycl_fixture(void) {}\n");
		await writeFile(mainSource, '#include <stdio.h>\nvoid sycl_fixture(void); int main(void) { sycl_fixture(); puts("llama fixture ca41ef39"); return 0; }\n');
		for (const command of [
			{ executable: "cc", args: ["-shared", "-fPIC", librarySource, "-o", libraryPath] },
			{ executable: "cc", args: [mainSource, "-L", directory, "-Wl,--no-as-needed", "-lsycl", "-Wl,--disable-new-dtags", `-Wl,-rpath,${directory}`, "-o", compiledBinary] },
		]) {
			const compiled = await runBoundedCommand(command, { timeoutMs: 10_000, maximumOutputBytes: 1_048_576 });
			if (!compiled.ok) throw new Error(compiled.error.message);
		}
		const binaryNames = ["llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"] as const;
		const binaryRecords: Record<string, { path: string; sha256: string }> = {};
		for (const name of binaryNames) {
			const path = join(binaryDirectory, name);
			await copyFile(compiledBinary, path);
			await chmod(path, 0o700);
			binaryRecords[name] = { path, sha256: digest(await readFile(path)) };
		}
		const cmakeCache = "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_C_COMPILER:FILEPATH=/opt/intel/oneapi/compiler/latest/bin/icx\nCMAKE_CXX_COMPILER:FILEPATH=/opt/intel/oneapi/compiler/latest/bin/icpx\nCMAKE_C_COMPILER_LAUNCHER:STRING=\nCMAKE_CXX_COMPILER_LAUNCHER:STRING=\nCMAKE_CXX_FLAGS:STRING=-I/opt/intel/oneapi/mkl/latest/include\nONEAPI_ROOT:UNINITIALIZED=/opt/intel/oneapi\nCMPLR_ROOT:UNINITIALIZED=/opt/intel/oneapi/compiler/latest\nMKLROOT:UNINITIALIZED=/opt/intel/oneapi/mkl/latest\nTBBROOT:UNINITIALIZED=/opt/intel/oneapi/tbb/latest\nMKL_DIR:UNINITIALIZED=/opt/intel/oneapi/mkl/latest/lib/cmake/mkl\nTBB_DIR:UNINITIALIZED=/opt/intel/oneapi/tbb/latest/lib/cmake/tbb\nGGML_SYCL_DEVICE_ARCH:STRING=acm-g10\nGGML_SYCL:BOOL=ON\nGGML_VULKAN:BOOL=OFF\nGGML_OPENVINO:BOOL=OFF\n";
		const cmakeCachePath = join(buildDirectory, "CMakeCache.txt");
		const buildMetadataPath = join(buildDirectory, "build-metadata.json");
		const buildMetadata = { source_sha: PINNED_COMMIT, build_mode: "default", sycl_device_arch: "acm-g10" };
		await writeFile(cmakeCachePath, cmakeCache);
		await writeFile(buildMetadataPath, `${JSON.stringify(buildMetadata)}\n`);
		const linkedLibraries: string[] = [];
		for (const name of binaryNames) {
			const binary = binaryRecords[name]!.path;
			const linked = await runBoundedCommand({ executable: "ldd", args: [binary] }, { timeoutMs: 10_000, maximumOutputBytes: 1_048_576 });
			if (!linked.ok) throw new Error(linked.error.message);
			linkedLibraries.push(`${binary}\n${linked.value.stdout}${linked.value.stderr}`);
		}
		const runtimeBody = {
			formatVersion: 2,
			kind: "runtime-build",
			runtime: { repository: PINNED_REPOSITORY, commit: PINNED_COMMIT, dirty: false },
			sourceRepository,
			backend: "sycl",
			buildDirectory,
			cmakeCachePath,
			buildMetadataPath,
			cmakeCacheSha256: digest(cmakeCache),
			buildConfiguration: {
				buildType: "Release", enabledBackends: { sycl: true, vulkan: false, openvino: false },
				cCompiler: "/opt/intel/oneapi/compiler/latest/bin/icx", cxxCompiler: "/opt/intel/oneapi/compiler/latest/bin/icpx", syclDeviceArch: "acm-g10",
				oneapiRoot: "/opt/intel/oneapi", compilerRoot: "/opt/intel/oneapi/compiler/latest", mklRoot: "/opt/intel/oneapi/mkl/latest", tbbRoot: "/opt/intel/oneapi/tbb/latest",
				mklDir: "/opt/intel/oneapi/mkl/latest/lib/cmake/mkl", tbbDir: "/opt/intel/oneapi/tbb/latest/lib/cmake/tbb", mklInclude: "/opt/intel/oneapi/mkl/latest/include",
			},
			buildMetadata,
			binaries: binaryRecords,
			serverVersion: "llama fixture ca41ef39\n",
			linkedLibraries,
		};
		const runtimeRecord = { ...runtimeBody, identityDigest: digest(canonicalJson(runtimeBody)) };
		const runtimeEvidencePath = join(directory, "runtime.json");
		await writeFile(runtimeEvidencePath, `${JSON.stringify(runtimeRecord)}\n`);
		const modelPath = join(directory, "gemma.gguf");
		const ggufChunks: Buffer[] = [Buffer.from("GGUF")];
		const ggufU32 = (value: number): void => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); ggufChunks.push(bytes); };
		const ggufU64 = (value: number): void => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); ggufChunks.push(bytes); };
		const ggufString = (value: string): void => { const bytes = Buffer.from(value); ggufU64(bytes.length); ggufChunks.push(bytes); };
		ggufU32(3); ggufU64(2); ggufU64(3);
		ggufString("general.name"); ggufU32(8); ggufString("bartowski/gemma-4-12B-it");
		ggufString("general.architecture"); ggufU32(8); ggufString("gemma4");
		ggufString("general.file_type"); ggufU32(4); ggufU32(15);
		ggufString("blk.0.weight"); ggufU32(2); ggufU64(32); ggufU64(32); ggufU32(12); ggufU64(0);
		ggufString("output_norm.weight"); ggufU32(1); ggufU64(32); ggufU32(0); ggufU64(1024);
		const modelContents = Buffer.concat(ggufChunks);
		await writeFile(modelPath, modelContents);
		const ggufMetadata = { version: 3, generalName: "bartowski/gemma-4-12B-it", architecture: "gemma4", fileType: 15, tensorTypes: { tensorCount: 2, counts: [{ typeId: 0, typeName: "F32", count: 1 }, { typeId: 12, typeName: "Q4_K", count: 1 }] } };
		const modelBody = { formatVersion: 2, kind: "model", candidateId: "gemma-4-12b", modelPath, sha256: digest(modelContents), ggufQuant: "Q4_K_M", ggufMetadata, ggufChecker: { executable: binaryRecords["llama-gguf"]!.path, sha256: binaryRecords["llama-gguf"]!.sha256, stdout: "ok", stderr: "" } };
		const modelRecord = { ...modelBody, identityDigest: digest(canonicalJson(modelBody)) };
		const modelEvidencePath = join(directory, "model.json");
		await writeFile(modelEvidencePath, `${JSON.stringify(modelRecord)}\n`);
		const pair = {
			pairId: "gemma-4-12b-sycl",
			endpoint: "http://127.0.0.1:18085",
			model: { name: "bartowski/gemma-4-12B-it", sha256: modelBody.sha256, ggufQuant: "Q4_K_M", ggufMetadata: { metadataEvidence: modelEvidencePath, generalName: ggufMetadata.generalName, architecture: ggufMetadata.architecture, fileType: ggufMetadata.fileType, tensorTypes: ggufMetadata.tensorTypes } },
			runtime: { repository: PINNED_REPOSITORY, commit: PINNED_COMMIT, build: runtimeRecord.identityDigest, backend: "sycl", dirty: false },
			cache: { keyType: "q8_0", valueType: "f16" },
			serverConfiguration: {
				binary: binaryRecords["llama-server"]!.path, cliBinary: binaryRecords["llama-cli"]!.path, benchBinary: binaryRecords["llama-bench"]!.path, tokenizeBinary: binaryRecords["llama-tokenize"]!.path, ggufBinary: binaryRecords["llama-gguf"]!.path,
				binarySha256: binaryRecords["llama-server"]!.sha256, cliBinarySha256: binaryRecords["llama-cli"]!.sha256, benchBinarySha256: binaryRecords["llama-bench"]!.sha256, tokenizeBinarySha256: binaryRecords["llama-tokenize"]!.sha256, ggufBinarySha256: binaryRecords["llama-gguf"]!.sha256,
				runtimeEvidence: runtimeEvidencePath, runtimeEvidenceDigest: runtimeRecord.identityDigest, modelPath, modelEvidence: modelEvidencePath, modelEvidenceDigest: modelRecord.identityDigest,
			},
		} as const;
		const options = { rowCandidateId: "gemma-4-12b", runtimeEvidencePath, modelEvidencePath, serverBinary: pair.serverConfiguration.binary, cliBinary: pair.serverConfiguration.cliBinary, benchBinary: pair.serverConfiguration.benchBinary, modelPath };
		const initialIdentity = await validateBoundExecutionIdentity(loaded.value, pair, options);
		if (!initialIdentity.ok) throw new Error(initialIdentity.error.message);
		expect(initialIdentity).toMatchObject({ ok: true });
		const dirtySourceMarker = join(sourceRepository, "untracked-authorization-marker");
		await writeFile(dirtySourceMarker, "dirty\n");
		expect(await validateBoundExecutionIdentity(loaded.value, pair, options)).toMatchObject({ ok: false });
		await rm(dirtySourceMarker, { force: true });
		await writeFile(cmakeCachePath, `${cmakeCache}GGML_SYCL:BOOL=OFF\n`);
		expect(await validateBoundExecutionIdentity(loaded.value, pair, options)).toMatchObject({ ok: false });
		await writeFile(cmakeCachePath, cmakeCache);
		await writeFile(buildMetadataPath, `${JSON.stringify({ ...buildMetadata, source_sha: "0".repeat(40) })}\n`);
		expect(await validateBoundExecutionIdentity(loaded.value, pair, options)).toMatchObject({ ok: false });
		await writeFile(buildMetadataPath, `${JSON.stringify(buildMetadata)}\n`);
		expect(await validateBoundExecutionIdentity(loaded.value, { ...pair, runtime: { ...pair.runtime, backend: "vulkan" } }, options)).toMatchObject({ ok: false });
		expect(await validateBoundExecutionIdentity(loaded.value, pair, { ...options, serverBinary: pair.serverConfiguration.cliBinary })).toMatchObject({ ok: false });
		expect(await validateBoundExecutionIdentity(loaded.value, { ...pair, serverConfiguration: { ...pair.serverConfiguration, binarySha256: "0".repeat(64) } }, options)).toMatchObject({ ok: false });
		expect(await validateBoundExecutionIdentity(loaded.value, { ...pair, model: { ...pair.model, ggufMetadata: { ...pair.model.ggufMetadata, architecture: "wrong" } } }, options)).toMatchObject({ ok: false });
		expect(await validateBoundExecutionIdentity(loaded.value, { ...pair, model: { ...pair.model, ggufMetadata: { ...pair.model.ggufMetadata, tensorTypes: { tensorCount: 2, counts: [{ typeId: 12, typeName: "Q4_K", count: 2 }] } } } }, options)).toMatchObject({ ok: false });
		const substitutedRootBody = { ...runtimeBody, buildConfiguration: { ...runtimeBody.buildConfiguration, mklDir: "/tmp/substituted" } };
		const substitutedRootRecord = { ...substitutedRootBody, identityDigest: digest(canonicalJson(substitutedRootBody)) };
		await writeFile(runtimeEvidencePath, `${JSON.stringify(substitutedRootRecord)}\n`);
		expect(await validateBoundExecutionIdentity(loaded.value, { ...pair, runtime: { ...pair.runtime, build: substitutedRootRecord.identityDigest }, serverConfiguration: { ...pair.serverConfiguration, runtimeEvidenceDigest: substitutedRootRecord.identityDigest } }, options)).toMatchObject({ ok: false });
		const fabricatedRuntimeBody = { ...runtimeBody, linkedLibraries: runtimeBody.linkedLibraries.map((entry) => `${entry}\nlibfabricated.so => /tmp/libfabricated.so`) };
		const fabricatedRuntimeRecord = { ...fabricatedRuntimeBody, identityDigest: digest(canonicalJson(fabricatedRuntimeBody)) };
		await writeFile(runtimeEvidencePath, `${JSON.stringify(fabricatedRuntimeRecord)}\n`);
		expect(await validateBoundExecutionIdentity(loaded.value, { ...pair, runtime: { ...pair.runtime, build: fabricatedRuntimeRecord.identityDigest }, serverConfiguration: { ...pair.serverConfiguration, runtimeEvidenceDigest: fabricatedRuntimeRecord.identityDigest } }, options)).toMatchObject({ ok: false });
	}, 20_000);

	it("reads the bounded GGUF header values used for exact model identity", async () => {
		const directory = await mkdtemp(join(tmpdir(), "gguf metadata with spaces "));
		temporaryDirectories.push(directory);
		const path = join(directory, "gemma exact.gguf");
		const chunks: Buffer[] = [];
		const u32 = (value: number): void => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); chunks.push(bytes); };
		const u64 = (value: number): void => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); chunks.push(bytes); };
		const string = (value: string): void => { const bytes = Buffer.from(value); u64(bytes.length); chunks.push(bytes); };
		chunks.push(Buffer.from("GGUF"));
		u32(3);
		u64(3);
		u64(3);
		string("general.name"); u32(8); string("bartowski/gemma-4-12B-it");
		string("general.architecture"); u32(8); string("gemma4");
		string("general.file_type"); u32(4); u32(15);
		string("blk.0.attn_q.weight"); u32(2); u64(32); u64(32); u32(12); u64(0);
		string("blk.0.attn_norm.weight"); u32(1); u64(32); u32(14); u64(1024);
		string("output.weight"); u32(2); u64(32); u64(32); u32(0); u64(2048);
		await writeFile(path, Buffer.concat(chunks));

		expect(await readGgufMetadata(path)).toEqual({ ok: true, value: { version: 3, generalName: "bartowski/gemma-4-12B-it", architecture: "gemma4", fileType: 15, tensorTypes: { tensorCount: 3, counts: [{ typeId: 0, typeName: "F32", count: 1 }, { typeId: 12, typeName: "Q4_K", count: 1 }, { typeId: 14, typeName: "Q6_K", count: 1 }] } } });
		await writeFile(path, Buffer.from("GGUF"));
		expect(await readGgufMetadata(path)).toMatchObject({ ok: false, error: { kind: "process" } });
	});

	it("materializes bounded inspection evidence when no pinned GGUF checker was built", async () => {
		const directory = await mkdtemp(join(REPO_ROOT, ".operator-model-inspection-"));
		temporaryDirectories.push(directory);
		const modelPath = join(directory, "qwen3-coder-30b-a3b.gguf");
		const chunks: Buffer[] = [Buffer.from("GGUF")];
		const u32 = (value: number): void => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); chunks.push(bytes); };
		const u64 = (value: number): void => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); chunks.push(bytes); };
		const string = (value: string): void => { const bytes = Buffer.from(value); u64(bytes.length); chunks.push(bytes); };
		u32(3); u64(0); u64(3);
		string("general.name"); u32(8); string("Qwen3-Coder-30B-A3B-Instruct");
		string("general.architecture"); u32(8); string("qwen3moe");
		string("general.file_type"); u32(4); u32(12);
		await writeFile(modelPath, Buffer.concat(chunks));
		const evidenceDirectory = join(directory, "evidence");
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await operatorMain([
			"inspect-model",
			"--plan", PLAN_PATH,
			"--candidate", "incumbent-qwen3-coder-30b-a3b",
			"--model", modelPath,
			"--evidence-dir", evidenceDirectory,
		], { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) });

		expect(exitCode, stderr.join("\n")).toBe(0);
		const result = JSON.parse(stdout.at(-1) ?? "null") as { evidencePath: string; sha256: string; candidateIdentityMatches: boolean };
		expect(result).toMatchObject({
			evidencePath: join(evidenceDirectory, "model-inspection-incumbent-qwen3-coder-30b-a3b.json"),
			sha256: digest(Buffer.concat(chunks)),
			candidateIdentityMatches: false,
		});
		const evidence = JSON.parse(await readFile(result.evidencePath, "utf8")) as Record<string, unknown>;
		expect(evidence).toMatchObject({
			formatVersion: 1,
			kind: "model-inspection",
			candidateId: "incumbent-qwen3-coder-30b-a3b",
			modelPath,
			sizeBytes: Buffer.concat(chunks).length,
			sha256: result.sha256,
			ggufMetadata: { version: 3, generalName: "Qwen3-Coder-30B-A3B-Instruct", architecture: "qwen3moe", fileType: 12, tensorTypes: { tensorCount: 0, counts: [] } },
			candidateIdentityMatches: false,
			identityMismatchReason: expect.stringContaining("Q3_K family"),
			verificationLevel: "bounded-header-without-pinned-runtime-checker",
		});
		expect(evidence.identityDigest).toMatch(/^[a-f0-9]{64}$/);
	});

	it("gates quality behind compatibility and TurboQuant behind winner selection and ordered full-quality runs", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "quality", compatibilityPassed: false, primaryQualityComplete: false, winnerSelected: false, turbo4QualityComplete: false })).toMatchObject({ ok: false });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "quality", compatibilityPassed: true, primaryQualityComplete: false, winnerSelected: false, turbo4QualityComplete: false })).toMatchObject({ ok: true, value: { cache: { keyType: "q8_0", valueType: "f16" } } });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo4", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: false, turbo4QualityComplete: false })).toMatchObject({ ok: false });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo4", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: true, turbo4QualityComplete: false })).toMatchObject({ ok: true, value: { cache: { keyType: "q8_0", valueType: "turbo4" } } });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo3", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: true, turbo4QualityComplete: false })).toMatchObject({ ok: false });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo3", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: true, turbo4QualityComplete: true })).toMatchObject({ ok: true, value: { cache: { keyType: "q8_0", valueType: "turbo3" } } });
	});

	it("passes paths and metacharacters as literal argv and returns bounded timeout failures", async () => {
		const directory = await mkdtemp(join(tmpdir(), "operator argv with spaces "));
		temporaryDirectories.push(directory);
		const executable = join(directory, "capture argv.mjs");
		const output = join(directory, "argv.json");
		const marker = join(directory, "must-not-exist");
		await writeFile(executable, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n`);
		await chmod(executable, 0o700);
		const literal = `$(touch ${marker})`;
		const result = await runBoundedCommand({ executable, args: [output, "path with spaces", literal] }, { timeoutMs: 2_000, maximumOutputBytes: 1_024 });
		expect(result).toMatchObject({ ok: true });
		expect(JSON.parse(await readFile(output, "utf8"))).toEqual(["path with spaces", literal]);
		await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });

		const timeout = await runBoundedCommand({ executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, { timeoutMs: 25, maximumOutputBytes: 1_024 });
		expect(timeout).toMatchObject({ ok: false, error: { kind: "timeout" } });
	});

	it("preserves bounded stdout and stderr when a command exits unsuccessfully", async () => {
		const result = await runBoundedCommand({
			executable: process.execPath,
			args: ["-e", "process.stdout.write('configure stdout\\n'); process.stderr.write('configure stderr\\n'); process.exit(7)"],
		}, { timeoutMs: 2_000, maximumOutputBytes: 1_024 });

		expect(result).toMatchObject({
			ok: false,
			error: {
				kind: "process",
				details: {
					exitCode: 7,
					stdout: "configure stdout\n",
					stderr: "configure stderr\n",
				},
			},
		});
	});

	it("redacts sensitive environment values from failing and timed-out command evidence", async () => {
		const capability = "warmup-capability-must-not-leak-0123456789";
		const apiKey = "api-key-must-not-leak-9876543210";
		const env = { MRGR_ADJUDICATOR_WARMUP_CAPABILITY: capability, CAMPAIGN_API_KEY: apiKey };
		const script = "process.stdout.write('public stdout ' + process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY + '\\n'); process.stderr.write('public stderr ' + process.env.CAMPAIGN_API_KEY + '\\n');";
		const failed = await runBoundedCommand({ executable: process.execPath, args: ["-e", `${script} process.exit(9);`], env }, { timeoutMs: 2_000, maximumOutputBytes: 4_096 });
		const timedOut = await runBoundedCommand({ executable: process.execPath, args: ["-e", `${script} setInterval(() => {}, 1000);`], env }, { timeoutMs: 100, maximumOutputBytes: 4_096 });
		for (const result of [failed, timedOut]) {
			expect(result).toMatchObject({ ok: false, error: { details: { executable: process.execPath, args: expect.any(Array), stdout: expect.stringContaining("public stdout"), stderr: expect.stringContaining("public stderr") } } });
			const serialized = JSON.stringify(result);
			expect(serialized).not.toContain(capability);
			expect(serialized).not.toContain(apiKey);
			expect(serialized).toContain("[REDACTED]");
		}
	});

	it("rejects unsafe raw CLI paths and missing explicit oneAPI tools before starting a build", async () => {
		const errors: string[] = [];
		const io = { stdout: () => undefined, stderr: (line: string) => errors.push(line) };
		expect(await operatorMain(["build-runtime", "--plan", PLAN_PATH, "--source", "relative/source", "--build-root", "/tmp/build", "--backend", "vulkan", "--jobs", "1"], io)).toBe(2);
		expect(await operatorMain(["build-runtime", "--plan", PLAN_PATH, "--source", "/mnt/mrgr/research-models", "--build-root", "/usr/local/campaign-build", "--backend", "vulkan", "--jobs", "1"], io)).toBe(2);
		expect(await operatorMain(["build-runtime", "--plan", PLAN_PATH, "--source", "/mnt/mrgr/research-models", "--build-root", "/tmp/campaign-build", "--backend", "sycl", "--jobs", "1"], io)).toBe(2);
		expect(errors.join("\n")).toMatch(/absolute path|protected system root|--icx/);
	});

	it("rejects the filesystem root itself before any operator mutation", async () => {
		expect(await operatorModule.validateSafeDestinationPath("/", "campaign output")).toMatchObject({ ok: false, error: { kind: "usage" } });
		await expect(atomicWriteJson("/", { forbidden: true })).rejects.toThrow(/protected|root/i);
	});

	it("cancels a child-free model hash on SIGTERM before the later checker can spawn", async () => {
		const directory = await mkdtemp("/tmp/operator signal hash ");
		temporaryDirectories.push(directory);
		const modelPath = join(directory, "large-gemma.gguf");
		const chunks: Buffer[] = [Buffer.from("GGUF")];
		const u32 = (value: number): void => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); chunks.push(bytes); };
		const u64 = (value: number): void => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); chunks.push(bytes); };
		const string = (value: string): void => { const bytes = Buffer.from(value); u64(bytes.length); chunks.push(bytes); };
		u32(3); u64(0); u64(3);
		string("general.name"); u32(8); string("bartowski/gemma-4-12B-it");
		string("general.architecture"); u32(8); string("gemma4");
		string("general.file_type"); u32(4); u32(15);
		await writeFile(modelPath, Buffer.concat(chunks));
		// A large sparse file keeps the CLI inside its child-free hash loop long
		// enough to target the cancellation boundary without allocating the file.
		await truncate(modelPath, 8_589_934_592);
		const expectedSha256 = "0".repeat(64);
		const markerPath = join(directory, "checker-started");
		const checkerPath = join(directory, "llama-gguf-marker.mjs");
		await writeFile(checkerPath, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "started\\n");\nprocess.stdout.write("ok\\n");\n`);
		await chmod(checkerPath, 0o700);
		const evidenceDirectory = join(directory, "evidence");
		await mkdir(evidenceDirectory);
		const tsx = join(REPO_ROOT, "node_modules/.bin/tsx");
		const child = spawn(tsx, [OPERATOR_PATH, "verify-model", "--plan", PLAN_PATH, "--candidate", "gemma-4-12b", "--model", modelPath, "--gguf-bin", checkerPath, "--expected-sha256", expectedSha256, "--evidence-dir", evidenceDirectory], { stdio: ["ignore", "pipe", "pipe"] });
		const diagnostics: Buffer[] = [];
		child.stderr?.on("data", (chunk: Buffer) => diagnostics.push(Buffer.from(chunk)));
		const closed = new Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>((resolveClose) => child.once("close", (code, signal) => resolveClose({ code, signal })));
		// The sparse input takes many seconds to hash on the test host; surviving
		// this startup window proves the command has entered that child-free phase.
		await new Promise<void>((resolveWait) => setTimeout(resolveWait, 300));
		expect(child.exitCode, Buffer.concat(diagnostics).toString("utf8")).toBeNull();
		const signalledAt = performance.now();
		child.kill("SIGTERM");
		const outcome = await Promise.race([closed, new Promise<null>((resolveWait) => setTimeout(() => resolveWait(null), 2_000))]);
		if (outcome === null) { child.kill("SIGKILL"); await closed; }

		expect(outcome).toEqual({ code: 143, signal: null });
		expect(performance.now() - signalledAt).toBeLessThan(1_500);
		await expect(readFile(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readdir(evidenceDirectory)).toEqual([]);
	}, 30_000);

	it("rejects a symlinked destination whose resolved ancestor enters a protected root", async () => {
		const directory = await mkdtemp(join(tmpdir(), "operator symlink guard "));
		temporaryDirectories.push(directory);
		const link = join(directory, "system-link");
		await symlink("/usr", link);
		const destination = join(link, `must-not-write-${process.pid}.json`);
		const validate = (operatorModule as unknown as { validateSafeDestinationPath?: (path: string, label: string) => Promise<{ ok: boolean }> }).validateSafeDestinationPath;
		expect(validate).toBeTypeOf("function");
		if (validate === undefined) return;
		expect(await validate(destination, "evidence output")).toMatchObject({ ok: false });
		await expect(atomicWriteJson(destination, { forbidden: true })).rejects.toThrow(/symlink|protected/i);
		await expect(readFile(`/usr/must-not-write-${process.pid}.json`)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects an already occupied endpoint before an owned server can start", async () => {
		const listener = createServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end('{"status":"ok"}'); });
		await new Promise<void>((resolveListen) => listener.listen(0, "127.0.0.1", resolveListen));
		try {
			const address = listener.address();
			if (address === null || typeof address === "string") throw new Error("fixture listener has no TCP port");
			const check = (operatorCliModule as unknown as { assertEndpointUnoccupied?: (endpoint: string) => Promise<{ ok: boolean }> }).assertEndpointUnoccupied;
			expect(check).toBeTypeOf("function");
			if (check === undefined) return;
			expect(await check(`http://127.0.0.1:${address.port}`)).toMatchObject({ ok: false });
		} finally {
			await new Promise<void>((resolveClose) => listener.close(() => resolveClose()));
		}
	});

	it("terminates an owned process group and awaits descendant cleanup", async () => {
		const directory = await mkdtemp(join(tmpdir(), "operator cleanup "));
		temporaryDirectories.push(directory);
		const descendantPidPath = join(directory, "descendant.pid");
		const script = `const {spawn}=require("node:child_process");const fs=require("node:fs");const child=spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:"ignore"});fs.writeFileSync(process.argv[1],String(child.pid));setInterval(()=>{},1000);`;
		const running = runBoundedCommand({ executable: process.execPath, args: ["-e", script, descendantPidPath] }, { timeoutMs: 10_000, maximumOutputBytes: 1_024 });
		for (let attempt = 0; attempt < 50; attempt += 1) {
			try { await readFile(descendantPidPath); break; } catch { await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10)); }
		}
		const descendantPid = Number(await readFile(descendantPidPath, "utf8"));
		await terminateOwnedProcessGroups();
		expect(await running).toMatchObject({ ok: false, error: { kind: "process" } });
		let alive = await processIsRunning(descendantPid);
		for (let attempt = 0; attempt < 50 && alive; attempt += 1) { await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10)); alive = await processIsRunning(descendantPid); }
		if (alive) { try { process.kill(descendantPid, "SIGKILL"); } catch { /* Already gone. */ } }
		expect(alive).toBe(false);
		const source = await readFile(OPERATOR_PATH, "utf8");
		expect(source).toMatch(/\[\["SIGINT", 130\], \["SIGTERM", 143\]\]/);
	});

	it("cleans an early-exit leader's stubborn descendant before returning", async () => {
		const directory = await mkdtemp(join(tmpdir(), "operator early leader "));
		temporaryDirectories.push(directory);
		const pidPath = join(directory, "descendant.pid");
		const script = `const {spawn}=require("node:child_process");const fs=require("node:fs");const child=spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:["ignore","inherit","inherit"]});fs.writeFileSync(process.argv[1],String(child.pid));child.unref();`;
		const started = performance.now();
		const result = await runBoundedCommand({ executable: process.execPath, args: ["-e", script, pidPath] }, { timeoutMs: 2_000, maximumOutputBytes: 1_024 });
		const elapsedMs = performance.now() - started;
		const pid = Number(await readFile(pidPath, "utf8"));
		const alive = await processIsRunning(pid);
		if (alive) { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
		expect(result).toMatchObject({ ok: true });
		expect(elapsedMs).toBeLessThan(1_000);
		expect(alive).toBe(false);
	});

	it("escalates output-overflow cleanup without waiting for the command timeout", async () => {
		const started = performance.now();
		const result = await runBoundedCommand({ executable: process.execPath, args: ["-e", `process.on("SIGTERM",()=>{});process.stdout.write("x".repeat(100000));setInterval(()=>{},1000);`] }, { timeoutMs: 2_000, maximumOutputBytes: 1_024 });
		const elapsedMs = performance.now() - started;
		expect(result).toMatchObject({ ok: false, error: { kind: "output-limit" } });
		expect(elapsedMs).toBeLessThan(1_000);
	});
});
