import { spawn } from "node:child_process";
import { constants, readdirSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

import { validateDecision } from "./decision.js";
import { currentOperatorAbortSignal, operatorWorkIsAborted } from "./operator-cancellation.js";
import { validateSafeMutationPath, validateSafeMutationPathLexically } from "./path-safety.js";
import { normalizeResponse } from "./response.js";
import { readBoundedCampaignFile, PINNED_RUNTIME_COMMIT, PINNED_RUNTIME_REPOSITORY, type CampaignManifest } from "./runner.js";

const OPERATOR_PLAN_MAX_BYTES = 1_048_576;
const BACKENDS = ["sycl", "vulkan", "openvino-stateless"] as const;
const BUILD_BACKENDS = ["sycl", "vulkan", "openvino"] as const;
const REQUIRED_PREFLIGHTS = ["operation", "server"] as const;
const GGUF_METADATA_READ_LIMIT_BYTES = 67_108_864;
const GGUF_MAX_TENSORS = 1_000_000;
const GGML_TENSOR_TYPE_NAMES: Readonly<Record<number, string>> = {
	0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 6: "Q5_0", 7: "Q5_1", 8: "Q8_0", 9: "Q8_1",
	10: "Q2_K", 11: "Q3_K", 12: "Q4_K", 13: "Q5_K", 14: "Q6_K", 15: "Q8_K", 16: "IQ2_XXS",
	17: "IQ2_XS", 18: "IQ3_XXS", 19: "IQ1_S", 20: "IQ4_NL", 21: "IQ3_S", 22: "IQ2_S", 23: "IQ4_XS",
	24: "I8", 25: "I16", 26: "I32", 27: "I64", 28: "F64", 29: "IQ1_M", 30: "BF16", 34: "TQ1_0",
	35: "TQ2_0", 39: "MXFP4", 40: "NVFP4", 41: "Q1_0", 42: "Q2_0", 43: "TURBO2_0", 44: "TURBO3_0",
	45: "TURBO4_0", 46: "TQ3_1S", 47: "TQ4_1S",
};

export type OperatorBackend = typeof BACKENDS[number];
export type BuildBackend = typeof BUILD_BACKENDS[number];
export type WorkflowPhase = "compatibility" | "quality" | "turbo4" | "turbo3";

export interface OperatorFailure {
	readonly kind: "operator-plan" | "usage" | "process" | "timeout" | "output-limit";
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export type OperatorResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: OperatorFailure };

export interface OperatorCandidate {
	readonly candidateId: string;
	readonly modelName: string;
	readonly ggufQuant: string;
	readonly ggufSource: string;
	readonly incumbent: boolean;
}

export interface OperatorMatrixRow {
	readonly pairId: string;
	readonly candidateId: string;
	readonly backend: OperatorBackend;
	readonly disposition: "supported-after-preflight" | "conditional-after-preflight" | "skip";
	readonly endpoint: string | null;
	readonly requiredPreflights: readonly (typeof REQUIRED_PREFLIGHTS[number])[];
	readonly reason: string;
}

export interface CachePhase {
	readonly phase: "primary" | "turbo-1" | "turbo-2";
	readonly keyType: string;
	readonly valueType: string;
}

export interface OperatorPlan {
	readonly formatVersion: 1;
	readonly runtime: Readonly<{ repository: string; commit: string }>;
	readonly candidates: readonly OperatorCandidate[];
	readonly matrix: readonly OperatorMatrixRow[];
	readonly cacheSequence: readonly CachePhase[];
	readonly benchmark: Readonly<{
		productionPromptTokenDepth: true;
		ppTokens: 512;
		tgTokens: 64;
		warmRequests: number;
		capture: readonly ["vramBytes", "ramKiB"];
	}>;
	readonly workflow: readonly ["source", "build", "model", "operation", "server", "performance", "compatibility", "quality", "winner", "turbo4", "turbo3"];
}

export interface CommandSpec {
	readonly executable: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly stdin?: string;
}

export interface RuntimeBuildCommands {
	readonly buildDirectory: string;
	readonly sourceChecks: readonly CommandSpec[];
	readonly configure: CommandSpec;
	readonly build: CommandSpec;
}

export interface BenchmarkExpectation {
	readonly promptTokens: number;
	readonly generationTokens: number;
	readonly depthTokens: number;
	readonly keyType: string;
	readonly valueType: string;
}

export interface BenchmarkMetrics extends BenchmarkExpectation {
	readonly tokensPerSecond: number;
	readonly standardDeviationTokensPerSecond: number;
	readonly sampleCount: number;
}

export interface GpuMemorySample {
	readonly vramBytes: number;
	readonly totalVramBytes: number;
}

export interface PairPreflightPlan {
	readonly operation: CommandSpec;
	readonly server: CommandSpec;
	readonly tokenDepthEndpoint: string;
	readonly benchmarks: readonly { readonly label: "production-pp" | "pp512" | "tg64-at-production-depth"; readonly command: CommandSpec }[];
}

interface ExpectedCandidate extends OperatorCandidate {}

const EXPECTED_CANDIDATES: readonly ExpectedCandidate[] = [
	{ candidateId: "incumbent-qwen3-coder-30b-a3b", modelName: "Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL", ggufQuant: "Q3_K_XL", ggufSource: "local-incumbent-pin", incumbent: true },
	{ candidateId: "gpt-oss-20b", modelName: "gpt-oss-20b", ggufQuant: "Q4_K_M", ggufSource: "local-gpt-oss-20b-Q4_K_M", incumbent: false },
	{ candidateId: "gemma-4-12b", modelName: "bartowski/gemma-4-12B-it", ggufQuant: "Q4_K_M", ggufSource: "bartowski/gemma-4-12B-it-GGUF", incumbent: false },
	{ candidateId: "qwen3-14b-official", modelName: "Qwen/Qwen3-14B-GGUF", ggufQuant: "Q4_K_M", ggufSource: "Qwen/Qwen3-14B-GGUF", incumbent: false },
];

function failure(kind: OperatorFailure["kind"], message: string, details?: Readonly<Record<string, unknown>>): OperatorResult<never> {
	return { ok: false, error: { kind, message, ...(details === undefined ? {} : { details }) } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function equalJson(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function isPlainHttpLoopback(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" &&
			(url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
			url.username === "" && url.password === "" && url.search === "" && url.hash === "" &&
			(url.pathname === "/" || url.pathname === "");
	} catch {
		return false;
	}
}

export function validateSafeOperatorPath(rawPath: string, label: string): OperatorResult<string> {
	const safe = validateSafeMutationPathLexically(rawPath, label);
	return safe.ok ? safe : failure("usage", safe.message);
}

export async function validateSafeDestinationPath(rawPath: string, label: string): Promise<OperatorResult<string>> {
	const safe = await validateSafeMutationPath(rawPath, label);
	return safe.ok ? safe : failure("usage", safe.message);
}

export function serializeBoundedJson(value: unknown, maximumBytes: number): OperatorResult<Buffer> {
	if (!Number.isInteger(maximumBytes) || maximumBytes < 1) return failure("usage", "JSON byte limit must be a positive integer");
	let bytes: Buffer;
	try { bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"); }
	catch (error) { return failure("process", `evidence is not JSON serializable: ${(error as Error).message}`); }
	if (bytes.byteLength > maximumBytes) return failure("output-limit", `serialized evidence exceeds ${maximumBytes} bytes`, { actualBytes: bytes.byteLength });
	return { ok: true, value: bytes };
}

export function parseBenchmarkMetrics(output: string, expected: BenchmarkExpectation): OperatorResult<BenchmarkMetrics> {
	for (const line of output.split(/\r?\n/).filter((entry) => entry.trim() !== "")) {
		let value: unknown;
		try { value = JSON.parse(line); } catch { continue; }
		if (!isRecord(value) || value.n_prompt !== expected.promptTokens || value.n_gen !== expected.generationTokens || value.n_depth !== expected.depthTokens || value.type_k !== expected.keyType || value.type_v !== expected.valueType) continue;
		if (typeof value.avg_ts !== "number" || !Number.isFinite(value.avg_ts) || value.avg_ts <= 0 || typeof value.stddev_ts !== "number" || !Number.isFinite(value.stddev_ts) || value.stddev_ts < 0 || !Array.isArray(value.samples_ts) || value.samples_ts.length < 1 || !value.samples_ts.every((sample) => typeof sample === "number" && Number.isFinite(sample) && sample > 0)) return failure("process", "llama-bench JSONL row has invalid numeric metrics");
		return { ok: true, value: { ...expected, tokensPerSecond: value.avg_ts, standardDeviationTokensPerSecond: value.stddev_ts, sampleCount: value.samples_ts.length } };
	}
	return failure("process", "llama-bench output lacks the exact requested cache and workload row");
}

function bytesValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	if (isRecord(value) && typeof value.value === "number" && Number.isFinite(value.value) && value.value >= 0 && typeof value.unit === "string") {
		const multiplier = value.unit === "B" ? 1 : value.unit === "KiB" ? 1024 : value.unit === "MiB" ? 1_048_576 : value.unit === "GiB" ? 1_073_741_824 : null;
		return multiplier === null ? null : value.value * multiplier;
	}
	return null;
}

export function parseGpuMemorySamples(output: string): OperatorResult<readonly GpuMemorySample[]> {
	let parsed: unknown;
	try { parsed = JSON.parse(output); } catch { return failure("process", "GPU sampler output is not valid JSON"); }
	const entries = Array.isArray(parsed) ? parsed : [parsed];
	const samples: GpuMemorySample[] = [];
	for (const entry of entries) {
		if (!isRecord(entry) || !isRecord(entry["physical-memory"])) continue;
		let used = 0;
		let total = 0;
		let regions = 0;
		for (const region of Object.values(entry["physical-memory"])) {
			if (!isRecord(region)) continue;
			const regionUsed = bytesValue(region.used);
			const regionTotal = bytesValue(region.total);
			if (regionUsed === null || regionTotal === null || regionUsed > regionTotal) continue;
			used += regionUsed;
			total += regionTotal;
			regions += 1;
		}
		if (regions > 0 && Number.isSafeInteger(used) && Number.isSafeInteger(total)) samples.push({ vramBytes: used, totalVramBytes: total });
	}
	return samples.length === 0 ? failure("process", "GPU sampler output has no numeric physical-memory sample") : { ok: true, value: samples };
}

export function validateServerDecisionResponse(value: unknown): OperatorResult<Readonly<{ channel: "content" | "reasoning_content"; decision: Readonly<{ decision: "keep_ours" | "keep_theirs" | "compose" | "halt"; reason: string }>; inputTokens: number; outputTokens: number }>> {
	if (!isRecord(value) || !Array.isArray(value.choices) || value.choices.length !== 1 || !isRecord(value.choices[0]) || !isRecord(value.choices[0].message) || !isRecord(value.usage) || !Number.isInteger(value.usage.prompt_tokens) || Number(value.usage.prompt_tokens) < 0 || !Number.isInteger(value.usage.completion_tokens) || Number(value.usage.completion_tokens) < 0) return failure("process", "server response lacks one choice and numeric token usage");
	const message = value.choices[0].message;
	const normalized = normalizeResponse({ message });
	if (!normalized.ok) return failure("process", normalized.error.message);
	let parsed: unknown;
	try { parsed = JSON.parse(normalized.value.text); } catch { return failure("process", "server response channel is not one JSON decision"); }
	const decision = validateDecision(parsed);
	if (!decision.ok) return failure("process", decision.error.message);
	return { ok: true, value: { channel: normalized.value.channel, decision: decision.value, inputTokens: Number(value.usage.prompt_tokens), outputTokens: Number(value.usage.completion_tokens) } };
}

export function validateOperatorPlan(value: unknown): OperatorResult<OperatorPlan> {
	if (!isRecord(value) || value.formatVersion !== 1) return failure("operator-plan", "operator plan formatVersion must be 1");
	if (!isRecord(value.runtime) || value.runtime.repository !== PINNED_RUNTIME_REPOSITORY || value.runtime.commit !== PINNED_RUNTIME_COMMIT) {
		return failure("operator-plan", "operator plan runtime repository and commit must match the supported pin");
	}
	if (!Array.isArray(value.candidates) || value.candidates.length !== EXPECTED_CANDIDATES.length) return failure("operator-plan", "operator plan must contain exactly four candidates");
	for (const [index, expected] of EXPECTED_CANDIDATES.entries()) {
		const candidate = value.candidates[index];
		if (!isRecord(candidate) || !equalJson(candidate, expected)) return failure("operator-plan", `candidate ${index + 1} does not match the required ordered identity`);
	}
	if (!Array.isArray(value.matrix) || value.matrix.length !== EXPECTED_CANDIDATES.length * BACKENDS.length) return failure("operator-plan", "operator plan matrix must contain all twelve model/backend rows");
	const rows: OperatorMatrixRow[] = [];
	for (const [index, rawRow] of value.matrix.entries()) {
		if (!isRecord(rawRow)) return failure("operator-plan", `matrix row ${index + 1} must be an object`);
		const candidate = EXPECTED_CANDIDATES[Math.floor(index / BACKENDS.length)];
		const backend = BACKENDS[index % BACKENDS.length];
		if (candidate === undefined || backend === undefined || rawRow.candidateId !== candidate.candidateId || rawRow.backend !== backend || typeof rawRow.pairId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(rawRow.pairId) || typeof rawRow.reason !== "string" || !Array.isArray(rawRow.requiredPreflights)) {
			return failure("operator-plan", `matrix row ${index + 1} is not the required candidate/backend cell`);
		}
		const shouldSkip = backend === "openvino-stateless" && (candidate.candidateId === "incumbent-qwen3-coder-30b-a3b" || candidate.candidateId === "gpt-oss-20b");
		const shouldBeConditional = backend === "openvino-stateless" && !shouldSkip;
		const expectedDisposition = shouldSkip ? "skip" : shouldBeConditional ? "conditional-after-preflight" : "supported-after-preflight";
		if (rawRow.disposition !== expectedDisposition) return failure("operator-plan", `matrix row ${rawRow.pairId} has the wrong disposition`);
		if (shouldSkip) {
			if (rawRow.endpoint !== null || rawRow.requiredPreflights.length !== 0 || rawRow.reason.trim() === "") return failure("operator-plan", `skipped row ${rawRow.pairId} must have no endpoint and an explicit reason`);
		} else {
			if (typeof rawRow.endpoint !== "string" || !isPlainHttpLoopback(rawRow.endpoint) || !equalJson(rawRow.requiredPreflights, REQUIRED_PREFLIGHTS)) return failure("operator-plan", `runnable row ${rawRow.pairId} must require operation/server preflights at a plain loopback endpoint`);
		}
		rows.push(rawRow as unknown as OperatorMatrixRow);
	}
	const pairIds = new Set(rows.map((row) => row.pairId));
	if (pairIds.size !== rows.length) return failure("operator-plan", "operator plan pair ids must be unique");
	const expectedCacheSequence: readonly CachePhase[] = [
		{ phase: "primary", keyType: "q8_0", valueType: "f16" },
		{ phase: "turbo-1", keyType: "q8_0", valueType: "turbo4" },
		{ phase: "turbo-2", keyType: "q8_0", valueType: "turbo3" },
	];
	if (!equalJson(value.cacheSequence, expectedCacheSequence)) return failure("operator-plan", "operator plan cache sequence must be primary, turbo4, then turbo3");
	const expectedBenchmark = { productionPromptTokenDepth: true, ppTokens: 512, tgTokens: 64, warmRequests: 3, capture: ["vramBytes", "ramKiB"] };
	if (!equalJson(value.benchmark, expectedBenchmark)) return failure("operator-plan", "operator plan benchmark contract is incomplete");
	const expectedWorkflow = ["source", "build", "model", "operation", "server", "performance", "compatibility", "quality", "winner", "turbo4", "turbo3"];
	if (!equalJson(value.workflow, expectedWorkflow)) return failure("operator-plan", "operator plan workflow gates are out of order");
	return { ok: true, value: value as unknown as OperatorPlan };
}

export function validateManifestMatrix(plan: OperatorPlan, manifest: CampaignManifest): OperatorResult<true> {
	const validated = validateOperatorPlan(plan);
	if (!validated.ok) return validated;
	const pairs = new Map(manifest.pairs.map((pair) => [pair.pairId, pair]));
	const skips = new Map((manifest.skippedPairs ?? []).map((pair) => [pair.pairId, pair]));
	if (pairs.size + skips.size !== plan.matrix.length) return failure("usage", "manifest must represent all twelve matrix rows as runnable pairs or explicit skips");
	for (const row of plan.matrix) {
		const candidate = plan.candidates.find((entry) => entry.candidateId === row.candidateId)!;
		const pair = pairs.get(row.pairId);
		const skip = skips.get(row.pairId);
		if ((pair === undefined) === (skip === undefined)) return failure("usage", `matrix row ${row.pairId} must appear exactly once`);
		if (pair !== undefined) {
			if (row.disposition === "skip" || pair.model.name !== candidate.modelName || pair.model.ggufQuant !== candidate.ggufQuant || pair.model.ggufMetadata.source !== candidate.ggufSource || pair.runtime.backend !== row.backend) return failure("usage", `runnable matrix row ${row.pairId} has the wrong model, source, quant, backend, or support disposition`);
		} else if (skip !== undefined) {
			if (skip.modelName !== candidate.modelName || skip.backend !== row.backend || skip.reason.trim() === "") return failure("usage", `skipped matrix row ${row.pairId} has the wrong model/backend identity or no reason`);
		}
	}
	return { ok: true, value: true };
}

export async function loadOperatorPlan(path: string): Promise<OperatorResult<OperatorPlan>> {
	const bytes = await readBoundedCampaignFile(path, OPERATOR_PLAN_MAX_BYTES, "operator plan");
	if (!bytes.ok) return failure("operator-plan", bytes.error.message, bytes.error.details);
	let value: unknown;
	try { value = JSON.parse(bytes.value.toString("utf8")); }
	catch { return failure("operator-plan", "operator plan is not valid JSON"); }
	return validateOperatorPlan(value);
}

export function buildRuntimeCommands(plan: OperatorPlan, options: {
	readonly sourceRepository: string;
	readonly buildRoot: string;
	readonly backend: BuildBackend;
	readonly jobs: number;
	readonly cCompiler?: string;
	readonly cxxCompiler?: string;
	readonly oneapiRoot?: string;
}): OperatorResult<RuntimeBuildCommands> {
	const validated = validateOperatorPlan(plan);
	if (!validated.ok) return validated;
	if (!isAbsolute(options.sourceRepository) || !isAbsolute(options.buildRoot)) return failure("usage", "source repository and build root must be absolute paths");
	if (!BUILD_BACKENDS.includes(options.backend) || !Number.isInteger(options.jobs) || options.jobs < 1 || options.jobs > 64) return failure("usage", "backend must be sycl/vulkan/openvino and jobs must be an integer from 1 to 64");
	const compilerValues = [options.cCompiler, options.cxxCompiler, options.oneapiRoot];
	if (options.backend === "sycl" && compilerValues.some((value) => value === undefined)) return failure("usage", "SYCL builds require explicit icx, icpx, and oneAPI root paths");
	if (compilerValues.some((value) => value !== undefined) && (options.cCompiler === undefined || options.cxxCompiler === undefined || options.oneapiRoot === undefined || !isAbsolute(options.cCompiler) || !isAbsolute(options.cxxCompiler) || !isAbsolute(options.oneapiRoot) || basename(options.cCompiler) !== "icx" || basename(options.cxxCompiler) !== "icpx")) return failure("usage", "compiler configuration requires absolute icx, icpx, and oneAPI root paths");
	const buildDirectory = join(options.buildRoot, `${options.backend}-release-${plan.runtime.commit.slice(0, 12)}`);
	const oneapiEnvironment = options.oneapiRoot === undefined ? undefined : {
		ONEAPI_ROOT: options.oneapiRoot,
		CMPLR_ROOT: join(options.oneapiRoot, "compiler", "latest"),
		MKLROOT: join(options.oneapiRoot, "mkl", "latest"),
		TBBROOT: join(options.oneapiRoot, "tbb", "latest"),
		CC: options.cCompiler!,
		CXX: options.cxxCompiler!,
	};
	const enabled = {
		sycl: options.backend === "sycl" ? "ON" : "OFF",
		vulkan: options.backend === "vulkan" ? "ON" : "OFF",
		openvino: options.backend === "openvino" ? "ON" : "OFF",
	};
	return {
		ok: true,
		value: {
			buildDirectory,
			sourceChecks: [
				{ executable: "git", args: ["-C", options.sourceRepository, "remote", "get-url", "origin"] },
				{ executable: "git", args: ["-C", options.sourceRepository, "rev-parse", "HEAD"] },
				{ executable: "git", args: ["-C", options.sourceRepository, "status", "--porcelain=v1", "--untracked-files=all"] },
			],
			configure: {
				executable: "cmake",
				...(oneapiEnvironment === undefined ? {} : { env: oneapiEnvironment }),
				args: [
					"-S", options.sourceRepository,
					"-B", buildDirectory,
					"-G", "Ninja",
					"-DCMAKE_BUILD_TYPE=Release",
					"-DBUILD_SHARED_LIBS=ON",
					...(options.cCompiler === undefined ? [] : [`-DCMAKE_C_COMPILER=${options.cCompiler}`, `-DCMAKE_CXX_COMPILER=${options.cxxCompiler}`, "-DCMAKE_C_COMPILER_LAUNCHER=", "-DCMAKE_CXX_COMPILER_LAUNCHER="]),
					...(options.backend === "sycl" ? [
						`-DONEAPI_ROOT=${options.oneapiRoot!}`,
						`-DCMPLR_ROOT=${join(options.oneapiRoot!, "compiler", "latest")}`,
						`-DMKLROOT=${join(options.oneapiRoot!, "mkl", "latest")}`,
						`-DTBBROOT=${join(options.oneapiRoot!, "tbb", "latest")}`,
						`-DMKL_DIR=${join(options.oneapiRoot!, "mkl", "latest", "lib", "cmake", "mkl")}`,
						`-DTBB_DIR=${join(options.oneapiRoot!, "tbb", "latest", "lib", "cmake", "tbb")}`,
						`-DCMAKE_CXX_FLAGS=-I${join(options.oneapiRoot!, "mkl", "latest", "include")}`,
					] : []),
					`-DGGML_SYCL=${enabled.sycl}`,
					`-DGGML_VULKAN=${enabled.vulkan}`,
					`-DGGML_OPENVINO=${enabled.openvino}`,
					`-DGGML_SYCL_F16=${enabled.sycl}`,
					...(options.backend === "sycl" ? ["-DGGML_SYCL_DEVICE_ARCH=acm-g10"] : []),
				],
			},
			build: {
				executable: "cmake",
				args: ["--build", buildDirectory, "--config", "Release", "--parallel", String(options.jobs), "--target", "llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"],
				...(oneapiEnvironment === undefined ? {} : { env: oneapiEnvironment }),
			},
		},
	};
}

function backendEnvironment(backend: OperatorBackend): Readonly<Record<string, string>> {
	if (backend === "sycl") return { ONEAPI_DEVICE_SELECTOR: "level_zero:0" };
	if (backend === "openvino-stateless") return { GGML_OPENVINO_DEVICE: "GPU", GGML_OPENVINO_STATEFUL_EXECUTION: "0" };
	return {};
}

function validateIsolatedBinary(path: string, label: string): OperatorResult<string> {
	if (!isAbsolute(path)) return failure("usage", `${label} must be an absolute path`);
	if (path === "/usr/bin/llama-server" || path.startsWith("/usr/bin/llama-")) return failure("usage", `${label} must be an isolated build binary, not a system binary`);
	return { ok: true, value: path };
}

function benchmarkCommand(binary: string, model: string, env: Readonly<Record<string, string>>, cache: Readonly<{ keyType: string; valueType: string }>, prompt: number, generation: number, depth: number): CommandSpec {
	return {
		executable: binary,
		args: ["-m", model, "-ngl", "999", "-fa", "on", "-ctk", cache.keyType, "-ctv", cache.valueType, "-r", "3", "-o", "jsonl", "-p", String(prompt), "-n", String(generation), "-d", String(depth)],
		env,
	};
}

export function planPairPreflight(plan: OperatorPlan, options: {
	readonly pairId: string;
	readonly modelPath: string;
	readonly cliBinary: string;
	readonly serverBinary: string;
	readonly benchBinary: string;
	readonly endpoint: string;
	readonly contextTokens: number;
	readonly productionPromptDepth: number;
	readonly cache?: Readonly<{ keyType: string; valueType: string }>;
	readonly serverConfiguration?: Readonly<{
		readonly host: string;
		readonly port: number;
		readonly contextTokens: number;
		readonly gpuLayers: number;
		readonly jinja: boolean;
		readonly parallelism: number;
		readonly requestTimeoutSeconds: number;
	}>;
}): OperatorResult<PairPreflightPlan> {
	const validated = validateOperatorPlan(plan);
	if (!validated.ok) return validated;
	const row = plan.matrix.find((candidate) => candidate.pairId === options.pairId);
	if (row === undefined || row.disposition === "skip") return failure("usage", `pair ${options.pairId} is not a runnable matrix row`);
	if (row.endpoint !== options.endpoint || !isPlainHttpLoopback(options.endpoint)) return failure("usage", `pair ${options.pairId} must use its declared loopback endpoint`);
	if (!isAbsolute(options.modelPath)) return failure("usage", "model path must be absolute");
	for (const [label, binary] of [["CLI binary", options.cliBinary], ["server binary", options.serverBinary], ["bench binary", options.benchBinary]] as const) {
		const isolated = validateIsolatedBinary(binary, label);
		if (!isolated.ok) return isolated;
	}
	if (!Number.isInteger(options.contextTokens) || options.contextTokens < 512 || !Number.isInteger(options.productionPromptDepth) || options.productionPromptDepth < 1 || options.productionPromptDepth + 512 > options.contextTokens) {
		return failure("usage", "context tokens must cover tokenizer-derived production prompt depth plus 512 output tokens");
	}
	const cache = options.cache ?? { keyType: "q8_0", valueType: "f16" };
	if (!plan.cacheSequence.some((entry) => entry.keyType === cache.keyType && entry.valueType === cache.valueType)) return failure("usage", "cache types are not a supported campaign phase");
	const url = new URL(options.endpoint);
	const serverConfiguration = options.serverConfiguration ?? {
		host: url.hostname === "[::1]" ? "::1" : url.hostname,
		port: Number(url.port),
		contextTokens: options.contextTokens,
		gpuLayers: 999,
		jinja: true,
		parallelism: 1,
		requestTimeoutSeconds: 90,
	};
	const endpointHost = url.hostname === "[::1]" ? "::1" : url.hostname;
	if (serverConfiguration.host !== endpointHost || serverConfiguration.port !== Number(url.port) || serverConfiguration.contextTokens !== options.contextTokens ||
		!Number.isInteger(serverConfiguration.gpuLayers) || serverConfiguration.gpuLayers < 0 || serverConfiguration.gpuLayers > 999 || typeof serverConfiguration.jinja !== "boolean" ||
		!Number.isInteger(serverConfiguration.parallelism) || serverConfiguration.parallelism < 1 || serverConfiguration.parallelism > 64 ||
		!Number.isInteger(serverConfiguration.requestTimeoutSeconds) || serverConfiguration.requestTimeoutSeconds < 1 || serverConfiguration.requestTimeoutSeconds > 3_600) {
		return failure("usage", "server configuration must exactly match the endpoint/context and bounded operational fields");
	}
	const env = backendEnvironment(row.backend);
	const common = ["-m", options.modelPath, "-c", String(serverConfiguration.contextTokens), "-ngl", String(serverConfiguration.gpuLayers), "-ctk", cache.keyType, "-ctv", cache.valueType];
	const serverArgs = [...common, "--host", serverConfiguration.host, "--port", String(serverConfiguration.port), ...(serverConfiguration.jinja ? ["--jinja"] : []), "--parallel", String(serverConfiguration.parallelism), "--timeout", String(serverConfiguration.requestTimeoutSeconds), "--no-webui"];
	return {
		ok: true,
		value: {
			operation: { executable: options.cliBinary, args: [...common, "-n", "1", "--seed", "12648431", "-p", "Reply with exactly OK."], env },
			server: { executable: options.serverBinary, args: serverArgs, env },
			tokenDepthEndpoint: new URL("v1/chat/completions/input_tokens", options.endpoint.endsWith("/") ? options.endpoint : `${options.endpoint}/`).href,
			benchmarks: [
				{ label: "production-pp", command: benchmarkCommand(options.benchBinary, options.modelPath, env, cache, options.productionPromptDepth, 0, 0) },
				{ label: "pp512", command: benchmarkCommand(options.benchBinary, options.modelPath, env, cache, 512, 0, 0) },
				{ label: "tg64-at-production-depth", command: benchmarkCommand(options.benchBinary, options.modelPath, env, cache, 0, 64, options.productionPromptDepth) },
			],
		},
	};
}

export function evaluateWorkflowGate(plan: OperatorPlan, state: {
	readonly requestedPhase: WorkflowPhase;
	readonly compatibilityPassed: boolean;
	readonly primaryQualityComplete: boolean;
	readonly winnerSelected: boolean;
	readonly turbo4QualityComplete: boolean;
}): OperatorResult<Readonly<{ cache: Readonly<{ keyType: string; valueType: string }> }>> {
	const validated = validateOperatorPlan(plan);
	if (!validated.ok) return validated;
	if (state.requestedPhase === "quality" && !state.compatibilityPassed) return failure("usage", "quality is gated on a passing compatibility probe");
	if ((state.requestedPhase === "turbo4" || state.requestedPhase === "turbo3") && (!state.compatibilityPassed || !state.primaryQualityComplete || !state.winnerSelected)) return failure("usage", "TurboQuant is gated on compatibility, full primary quality, and winner selection");
	if (state.requestedPhase === "turbo3" && !state.turbo4QualityComplete) return failure("usage", "turbo3 is gated on a completed turbo4 full-quality run");
	const phase = state.requestedPhase === "turbo4" ? "turbo-1" : state.requestedPhase === "turbo3" ? "turbo-2" : "primary";
	const cache = plan.cacheSequence.find((entry) => entry.phase === phase);
	if (cache === undefined) return failure("operator-plan", `cache phase ${phase} is missing`);
	return { ok: true, value: { cache: { keyType: cache.keyType, valueType: cache.valueType } } };
}

export function validateSourceCheckoutEvidence(plan: OperatorPlan, evidence: {
	readonly origin: string;
	readonly head: string;
	readonly porcelain: string;
}): OperatorResult<Readonly<{ repository: string; commit: string; dirty: false }>> {
	const validated = validateOperatorPlan(plan);
	if (!validated.ok) return validated;
	if (evidence.origin.trim() !== plan.runtime.repository) return failure("process", "source checkout origin does not match the supported repository");
	if (evidence.head.trim() !== plan.runtime.commit) return failure("process", "source checkout HEAD does not match the pinned commit");
	if (evidence.porcelain.trim() !== "") return failure("process", "source checkout is dirty or contains untracked files");
	return { ok: true, value: { repository: plan.runtime.repository, commit: plan.runtime.commit, dirty: false } };
}

export function validateRuntimeBuildEvidence(plan: OperatorPlan, evidence: {
	readonly backend: BuildBackend;
	readonly buildDirectory: string;
	readonly cmakeCache: string;
	readonly buildMetadata: string;
	readonly binaries: readonly string[];
	readonly versionOutput: string;
	readonly linkedLibraries: string;
}): OperatorResult<Readonly<{ backend: BuildBackend; buildDirectory: string; binaries: readonly string[] }>> {
	const validated = validateOperatorPlan(plan);
	if (!validated.ok) return validated;
	if (!BUILD_BACKENDS.includes(evidence.backend) || !isAbsolute(evidence.buildDirectory)) return failure("process", "build evidence backend and directory are invalid");
	const expectedDirectorySuffix = `${evidence.backend}-release-${plan.runtime.commit.slice(0, 12)}`;
	if (!evidence.buildDirectory.endsWith(`/${expectedDirectorySuffix}`)) return failure("process", "build directory does not identify its isolated backend, Release mode, and pinned commit");
	const expectedFlags: Readonly<Record<"sycl" | "vulkan" | "openvino", string>> = {
		sycl: evidence.backend === "sycl" ? "ON" : "OFF",
		vulkan: evidence.backend === "vulkan" ? "ON" : "OFF",
		openvino: evidence.backend === "openvino" ? "ON" : "OFF",
	};
	const requiredCacheLines = [
		"CMAKE_BUILD_TYPE:STRING=Release",
		`GGML_SYCL:BOOL=${expectedFlags.sycl}`,
		`GGML_VULKAN:BOOL=${expectedFlags.vulkan}`,
		`GGML_OPENVINO:BOOL=${expectedFlags.openvino}`,
	];
	if (evidence.backend === "sycl") {
		requiredCacheLines.push(
			"CMAKE_C_COMPILER_LAUNCHER:STRING=",
			"CMAKE_CXX_COMPILER_LAUNCHER:STRING=",
			"CMAKE_CXX_FLAGS:STRING=-I/opt/intel/oneapi/mkl/latest/include",
			"ONEAPI_ROOT:UNINITIALIZED=/opt/intel/oneapi",
			"CMPLR_ROOT:UNINITIALIZED=/opt/intel/oneapi/compiler/latest",
			"MKLROOT:UNINITIALIZED=/opt/intel/oneapi/mkl/latest",
			"TBBROOT:UNINITIALIZED=/opt/intel/oneapi/tbb/latest",
			"MKL_DIR:UNINITIALIZED=/opt/intel/oneapi/mkl/latest/lib/cmake/mkl",
			"TBB_DIR:UNINITIALIZED=/opt/intel/oneapi/tbb/latest/lib/cmake/tbb",
			"GGML_SYCL_DEVICE_ARCH:STRING=acm-g10",
		);
		if (!/^CMAKE_C_COMPILER:[^=]+=\/opt\/intel\/oneapi\/compiler\/latest\/bin\/icx$/m.test(evidence.cmakeCache) || !/^CMAKE_CXX_COMPILER:[^=]+=\/opt\/intel\/oneapi\/compiler\/latest\/bin\/icpx$/m.test(evidence.cmakeCache)) return failure("process", "SYCL CMake cache does not prove the exact explicit icx/icpx compilers");
	}
	if (!requiredCacheLines.every((line) => evidence.cmakeCache.split(/\r?\n/).includes(line))) return failure("process", "CMake cache does not prove an isolated Release build with exactly one requested backend");
	const expectedNames = ["llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"];
	if (evidence.binaries.length !== expectedNames.length || evidence.binaries.some((binary, index) => binary !== join(evidence.buildDirectory, "bin", expectedNames[index]!) || binary.startsWith("/usr/"))) {
		return failure("process", "build evidence must name every expected binary inside the isolated build directory");
	}
	let buildMetadata: unknown;
	try { buildMetadata = JSON.parse(evidence.buildMetadata); }
	catch { return failure("process", "build metadata is not valid JSON"); }
	if (!isRecord(buildMetadata) || buildMetadata.source_sha !== plan.runtime.commit || (evidence.backend === "sycl" && buildMetadata.sycl_device_arch !== "acm-g10")) return failure("process", "generated build metadata does not contain the full pinned source commit and backend identity");
	if (evidence.versionOutput.trim() === "") return failure("process", "llama-server version output is empty");
	if (/\bnot found\b/i.test(evidence.linkedLibraries)) return failure("process", "runtime library inspection contains an unresolved dependency");
	const requiredLibrary = evidence.backend === "sycl" ? /libsycl\.so/i : evidence.backend === "vulkan" ? /libvulkan\.so/i : /libopenvino(?:_[a-z]+)?\.so/i;
	if (!requiredLibrary.test(evidence.linkedLibraries)) return failure("process", `runtime library inspection does not prove the ${evidence.backend} backend linkage`);
	const forbiddenLibraries = evidence.backend === "sycl"
		? [/libvulkan\.so/i, /libopenvino(?:_[a-z]+)?\.so/i]
		: evidence.backend === "vulkan"
			? [/libsycl\.so/i, /libopenvino(?:_[a-z]+)?\.so/i]
			: [/libsycl\.so/i, /libvulkan\.so/i];
	if (forbiddenLibraries.some((pattern) => pattern.test(evidence.linkedLibraries))) return failure("process", "runtime library inspection links more than the requested campaign backend");
	return { ok: true, value: { backend: evidence.backend, buildDirectory: evidence.buildDirectory, binaries: evidence.binaries } };
}

const MODEL_METADATA_NAME: Readonly<Record<string, string>> = {
	"incumbent-qwen3-coder-30b-a3b": "Qwen3Coder30BA3B",
	"gpt-oss-20b": "gpt-oss-20b",
	"gemma-4-12b": "gemma-4-12B-it",
	"qwen3-14b-official": "Qwen3-14B",
};

export function validateModelEvidence(plan: OperatorPlan, evidence: {
	readonly candidateId: string;
	readonly expectedSha256: string;
	readonly actualSha256: string;
	readonly metadata: GgufMetadataIdentity;
}): OperatorResult<Readonly<{ candidate: OperatorCandidate; sha256: string; metadata: GgufMetadataIdentity }>> {
	const validated = validateOperatorPlan(plan);
	if (!validated.ok) return validated;
	const candidate = plan.candidates.find((entry) => entry.candidateId === evidence.candidateId);
	if (candidate === undefined) return failure("usage", `unknown candidate id: ${evidence.candidateId}`);
	if (!/^[a-f0-9]{64}$/.test(evidence.expectedSha256) || evidence.actualSha256 !== evidence.expectedSha256) return failure("process", "model SHA-256 is malformed or does not match the operator-supplied expected digest");
	const expectedName = MODEL_METADATA_NAME[candidate.candidateId];
	const normalizeName = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, "");
	if (expectedName === undefined || !normalizeName(evidence.metadata.generalName).includes(normalizeName(expectedName))) return failure("process", "GGUF metadata does not identify the exact candidate model");
	const expectedFileType = candidate.candidateId === "incumbent-qwen3-coder-30b-a3b" ? 12 : 15;
	if (evidence.metadata.fileType !== expectedFileType) return failure("process", `GGUF numeric general.file_type ${evidence.metadata.fileType} does not match the candidate family`);
	if (evidence.metadata.architecture.trim() === "") return failure("process", "GGUF metadata does not contain general.architecture");
	const tensorTypes = validateTensorTypeSummary(evidence.metadata.tensorTypes);
	if (!tensorTypes.ok) return tensorTypes;
	const requiredType = candidate.candidateId === "incumbent-qwen3-coder-30b-a3b" ? "Q3_K" : candidate.candidateId === "gpt-oss-20b" ? "MXFP4" : "Q4_K";
	if (!tensorTypes.value.counts.some((entry) => entry.typeName === requiredType && entry.count > 0)) return failure("process", `GGUF tensor descriptors do not contain the required ${requiredType} candidate family`);
	return { ok: true, value: { candidate, sha256: evidence.actualSha256, metadata: evidence.metadata } };
}

export interface GgufTensorTypeCount {
	readonly typeId: number;
	readonly typeName: string;
	readonly count: number;
}

export interface GgufTensorTypeSummary {
	readonly tensorCount: number;
	readonly counts: readonly GgufTensorTypeCount[];
}

export interface GgufMetadataIdentity {
	readonly version: number;
	readonly generalName: string;
	readonly architecture: string;
	readonly fileType: number;
	readonly tensorTypes: GgufTensorTypeSummary;
}

function validateTensorTypeSummary(value: unknown): OperatorResult<GgufTensorTypeSummary> {
	if (!isRecord(value) || !Number.isInteger(value.tensorCount) || Number(value.tensorCount) < 1 || Number(value.tensorCount) > GGUF_MAX_TENSORS || !Array.isArray(value.counts) || value.counts.length < 1) return failure("process", "GGUF tensor-type summary must contain a positive bounded tensor count");
	let total = 0;
	let previous = -1;
	for (const raw of value.counts) {
		if (!isRecord(raw) || !Number.isInteger(raw.typeId) || Number(raw.typeId) <= previous || GGML_TENSOR_TYPE_NAMES[Number(raw.typeId)] !== raw.typeName || !Number.isInteger(raw.count) || Number(raw.count) < 1) return failure("process", "GGUF tensor-type summary is not canonical for the pinned runtime");
		previous = Number(raw.typeId);
		total += Number(raw.count);
	}
	if (total !== value.tensorCount) return failure("process", "GGUF tensor-type summary count does not match the descriptor count");
	return { ok: true, value: value as unknown as GgufTensorTypeSummary };
}

export async function readGgufMetadata(path: string): Promise<OperatorResult<GgufMetadataIdentity>> {
	let handle: Awaited<ReturnType<typeof open>>;
	try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
	catch (error) { return failure("process", `could not open GGUF metadata: ${(error as Error).message}`); }
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile() || metadata.size < 24) return failure("process", "GGUF must be a regular file with a complete header");
		const buffer = Buffer.alloc(Math.min(metadata.size, GGUF_METADATA_READ_LIMIT_BYTES));
		let loaded = 0;
		while (loaded < buffer.length) {
			if (operatorWorkIsAborted()) return failure("process", "operator command was aborted while reading GGUF metadata");
			const next = await handle.read(buffer, loaded, buffer.length - loaded, loaded);
			if (next.bytesRead === 0) break;
			loaded += next.bytesRead;
		}
		let offset = 0;
		const ensure = (bytes: number): void => {
			if (!Number.isSafeInteger(bytes) || bytes < 0 || offset + bytes > loaded) throw new Error(`metadata exceeds the ${GGUF_METADATA_READ_LIMIT_BYTES} byte read limit or file length`);
		};
		const readU32 = (): number => { ensure(4); const value = buffer.readUInt32LE(offset); offset += 4; return value; };
		const readU64 = (): number => {
			ensure(8);
			const raw = buffer.readBigUInt64LE(offset);
			offset += 8;
			if (raw > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("GGUF length exceeds JavaScript safe integer range");
			return Number(raw);
		};
		const readString = (): string => {
			const length = readU64();
			ensure(length);
			const value = buffer.subarray(offset, offset + length).toString("utf8");
			offset += length;
			return value;
		};
		const skipValue = (type: number, depth = 0): void => {
			if (operatorWorkIsAborted()) throw new Error("operator command was aborted while parsing GGUF metadata");
			if (depth > 8) throw new Error("GGUF metadata nesting exceeds the bounded depth limit");
			const scalarSizes: Readonly<Record<number, number>> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
			if (type === 8) { readString(); return; }
			if (type === 9) {
				const elementType = readU32();
				const count = readU64();
				if (count > 1_000_000) throw new Error("GGUF metadata array exceeds the bounded element limit");
				for (let index = 0; index < count; index += 1) skipValue(elementType, depth + 1);
				return;
			}
			const size = scalarSizes[type];
			if (size === undefined) throw new Error(`unknown GGUF metadata value type ${type}`);
			ensure(size);
			offset += size;
		};
		ensure(4);
		if (buffer.subarray(0, 4).toString("ascii") !== "GGUF") return failure("process", "file does not have the GGUF magic header");
		offset = 4;
		const version = readU32();
		if (version < 2 || version > 3) return failure("process", `unsupported GGUF version ${version}`);
		const tensorCount = readU64();
		if (tensorCount > GGUF_MAX_TENSORS) return failure("process", "GGUF tensor count exceeds the bounded limit");
		const keyValueCount = readU64();
		if (keyValueCount > 1_000_000) return failure("process", "GGUF metadata key count exceeds the bounded limit");
		let generalName: string | undefined;
		let architecture: string | undefined;
		let fileType: number | undefined;
		for (let index = 0; index < keyValueCount; index += 1) {
			if (operatorWorkIsAborted()) return failure("process", "operator command was aborted while parsing GGUF metadata");
			const key = readString();
			const type = readU32();
			if (key === "general.name") {
				if (type !== 8) throw new Error("general.name is not a GGUF string");
				generalName = readString();
			} else if (key === "general.architecture") {
				if (type !== 8) throw new Error("general.architecture is not a GGUF string");
				architecture = readString();
			} else if (key === "general.file_type") {
				if (type !== 4) throw new Error("general.file_type is not a GGUF uint32");
				fileType = readU32();
			} else {
				skipValue(type);
			}
		}
		if (generalName === undefined || architecture === undefined || fileType === undefined) return failure("process", "GGUF metadata lacks general.name, general.architecture, or general.file_type");
		const names = new Set<string>();
		const typeCounts = new Map<number, number>();
		for (let index = 0; index < tensorCount; index += 1) {
			if (operatorWorkIsAborted()) return failure("process", "operator command was aborted while parsing GGUF tensor descriptors");
			const tensorName = readString();
			if (tensorName === "" || names.has(tensorName)) throw new Error("GGUF tensor descriptor names must be nonempty and unique");
			names.add(tensorName);
			const dimensions = readU32();
			if (dimensions < 1 || dimensions > 4) throw new Error(`GGUF tensor ${tensorName} has an invalid dimension count`);
			for (let dimension = 0; dimension < dimensions; dimension += 1) if (readU64() < 1) throw new Error(`GGUF tensor ${tensorName} has an empty dimension`);
			const typeId = readU32();
			if (GGML_TENSOR_TYPE_NAMES[typeId] === undefined) throw new Error(`GGUF tensor ${tensorName} uses unknown pinned ggml type ${typeId}`);
			readU64(); // data offset; identity is the descriptor type/count, not physical layout.
			typeCounts.set(typeId, (typeCounts.get(typeId) ?? 0) + 1);
		}
		const counts = Array.from(typeCounts.entries()).sort(([left], [right]) => left - right).map(([typeId, count]) => ({ typeId, typeName: GGML_TENSOR_TYPE_NAMES[typeId]!, count }));
		return { ok: true, value: { version, generalName, architecture, fileType, tensorTypes: { tensorCount, counts } } };
	} catch (error) {
		return failure("process", `could not parse bounded GGUF metadata: ${(error as Error).message}`);
	} finally {
		await handle.close();
	}
}

function killProcessTree(pid: number, signal: NodeJS.Signals): void {
	try {
		if (process.platform === "win32") process.kill(pid, signal);
		else process.kill(-pid, signal);
	} catch {
		// A process that has already exited needs no cleanup.
	}
}

const ownedProcessGroups = new Set<number>();

function processGroupExists(pid: number): boolean {
	try {
		process.kill(process.platform === "win32" ? pid : -pid, 0);
		if (process.platform !== "linux") return true;
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const suffix = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(suffix[2]) === pid && suffix[0] !== "Z") return true;
			} catch { /* Processes may exit while /proc is inspected. */ }
		}
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (processGroupExists(pid) && Date.now() < deadline) await new Promise<void>((resolveWait) => setTimeout(resolveWait, 20));
	return !processGroupExists(pid);
}

export async function terminateOwnedProcessGroup(pid: number | undefined): Promise<void> {
	if (pid === undefined || !Number.isInteger(pid) || pid < 1) return;
	if (!processGroupExists(pid)) { ownedProcessGroups.delete(pid); return; }
	killProcessTree(pid, "SIGTERM");
	if (!(await waitForProcessGroupExit(pid, 250))) {
		killProcessTree(pid, "SIGKILL");
		await waitForProcessGroupExit(pid, 2_000);
	}
	if (!processGroupExists(pid)) ownedProcessGroups.delete(pid);
}

export function registerOwnedProcessGroup(pid: number | undefined, _stopped?: Promise<unknown>): void {
	if (pid !== undefined && Number.isInteger(pid) && pid > 0) ownedProcessGroups.add(pid);
}

export function unregisterOwnedProcessGroup(pid: number | undefined): void {
	if (pid !== undefined && !processGroupExists(pid)) ownedProcessGroups.delete(pid);
}

export async function terminateOwnedProcessGroups(): Promise<void> {
	await Promise.allSettled([...ownedProcessGroups].map((pid) => terminateOwnedProcessGroup(pid)));
}

export async function runBoundedCommand(spec: CommandSpec, limits: { readonly timeoutMs: number; readonly maximumOutputBytes: number }): Promise<OperatorResult<Readonly<{ exitCode: number; stdout: string; stderr: string }>>> {
	if (spec.executable === "" || spec.executable.includes("\0") || spec.args.some((argument) => argument.includes("\0"))) return failure("usage", "command executable and arguments must be non-empty/NUL-free");
	if (!Number.isInteger(limits.timeoutMs) || limits.timeoutMs < 1 || !Number.isInteger(limits.maximumOutputBytes) || limits.maximumOutputBytes < 1) return failure("usage", "command limits must be positive integers");
	const abortSignal = currentOperatorAbortSignal();
	if (abortSignal?.aborted === true || operatorWorkIsAborted()) return failure("process", "operator command was aborted before spawn");
	const effectiveEnvironment = spec.env === undefined ? process.env : { ...process.env, ...spec.env };
	const secretValues = Object.entries(effectiveEnvironment)
		.filter(([key, value]) => value !== undefined && /(?:api[-_]?key|authorization|capability|password|secret|token)/i.test(key))
		.map(([, value]) => value!)
		.filter((value) => value.length > 0)
		.sort((left, right) => right.length - left.length);
	const redact = (value: string): string => secretValues.reduce((output, secret) => output.split(secret).join("[REDACTED]"), value);
	const safeArgs = spec.args.map(redact);
	return new Promise((resolveResult) => {
		let settled = false;
		let timedOut = false;
		let outputExceeded = false;
		let cancelled = false;
		let leaderExitCode: number | null = null;
		let leaderSignal: NodeJS.Signals | null = null;
		let cleanup: Promise<void> | null = null;
		let stdoutBytes = 0;
		let stderrBytes = 0;
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const child = spawn(spec.executable, [...spec.args], {
			cwd: spec.cwd,
			env: effectiveEnvironment,
			stdio: [spec.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			shell: false,
		});
		registerOwnedProcessGroup(child.pid);
		let timeout: ReturnType<typeof setTimeout>;
		const finish = (result: OperatorResult<Readonly<{ exitCode: number; stdout: string; stderr: string }>>): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			abortSignal?.removeEventListener("abort", onAbort);
			resolveResult(result);
		};
		const finishAfterCleanup = (): void => {
			if (cleanup !== null) return;
			cleanup = terminateOwnedProcessGroup(child.pid).then(() => {
				const output = { executable: redact(spec.executable), args: safeArgs, stdout: redact(Buffer.concat(stdout).toString("utf8")), stderr: redact(Buffer.concat(stderr).toString("utf8")) };
				if (cancelled) return finish(failure("process", "operator command was aborted", output));
				if (timedOut) return finish(failure("timeout", `command exceeded ${limits.timeoutMs}ms`, { ...output, timeoutMs: limits.timeoutMs }));
				if (outputExceeded) return finish(failure("output-limit", `command output exceeded ${limits.maximumOutputBytes} bytes`, { ...output, maximumOutputBytes: limits.maximumOutputBytes }));
				const exitCode = leaderExitCode ?? (leaderSignal === null ? 1 : 128);
				const value = { exitCode, stdout: output.stdout, stderr: output.stderr };
				return exitCode === 0 ? finish({ ok: true, value }) : finish(failure("process", `command exited with status ${exitCode}`, { ...output, exitCode }));
			});
		};
		const onAbort = (): void => {
			if (settled || cancelled) return;
			cancelled = true;
			finishAfterCleanup();
		};
		const append = (chunks: Buffer[], chunk: Buffer, stream: "stdout" | "stderr"): void => {
			if (stream === "stdout") stdoutBytes += chunk.byteLength;
			else stderrBytes += chunk.byteLength;
			if (stdoutBytes + stderrBytes > limits.maximumOutputBytes) {
				if (!outputExceeded) {
					outputExceeded = true;
					finishAfterCleanup();
				}
				return;
			}
			chunks.push(chunk);
		};
		child.stdout?.on("data", (chunk: Buffer) => append(stdout, Buffer.from(chunk), "stdout"));
		child.stderr?.on("data", (chunk: Buffer) => append(stderr, Buffer.from(chunk), "stderr"));
		child.on("error", (error) => {
			unregisterOwnedProcessGroup(child.pid);
			finish(failure("process", `could not start ${spec.executable}: ${error.message}`));
		});
		child.on("exit", (code, signal) => {
			leaderExitCode = code;
			leaderSignal = signal;
			finishAfterCleanup();
		});
		abortSignal?.addEventListener("abort", onAbort, { once: true });
		if (abortSignal?.aborted === true) onAbort();
		if (spec.stdin !== undefined) child.stdin?.end(spec.stdin, "utf8");
		timeout = setTimeout(() => {
			if (settled || outputExceeded || cleanup !== null) return;
			timedOut = true;
			finishAfterCleanup();
		}, limits.timeoutMs);
	});
}
