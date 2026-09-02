#!/usr/bin/env tsx
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { buildCampaignMessages } from "./adjudicator-selection/prompts.js";
import { aggregateCampaign, stableAggregateJson, type CampaignAggregate } from "./adjudicator-selection/aggregate.js";
import { evaluateHardGates, HARD_GATE_FAILURE_KINDS, type HardGateFailureKind } from "./adjudicator-selection/gates.js";
import {
	buildRuntimeCommands,
	evaluateWorkflowGate,
	loadOperatorPlan,
	parseBenchmarkMetrics,
	parseGpuMemorySamples,
	planPairPreflight,
	readGgufMetadata,
	registerOwnedProcessGroup,
	runBoundedCommand,
	serializeBoundedJson,
	validateServerDecisionResponse,
	validateSafeOperatorPath,
	validateModelEvidence,
	validateManifestMatrix,
	validateRuntimeBuildEvidence,
	validateSourceCheckoutEvidence,
	terminateOwnedProcessGroups,
	unregisterOwnedProcessGroup,
	type BuildBackend,
	type CommandSpec,
	type OperatorPlan,
	type OperatorResult,
	type WorkflowPhase,
} from "./adjudicator-selection/operator.js";
import { campaignPairIdentityDigest, campaignRecordKey, loadCampaignManifest, planCampaignPair, readBoundedCampaignFile, validateCampaignCallRecord, CAMPAIGN_RECORDS_MAX_BYTES, type CampaignPair, type CampaignPlan } from "./adjudicator-selection/runner.js";
import type { CampaignCallRecord } from "./adjudicator-selection/types.js";

const COMMAND_TIMEOUT_MS = 30_000;
const BUILD_TIMEOUT_MS = 1_800_000;
const PREFLIGHT_OPERATION_TIMEOUT_MS = 300_000;
const PREFLIGHT_SERVER_START_TIMEOUT_MS = 120_000;
const PREFLIGHT_REQUEST_TIMEOUT_MS = 90_000;
const PREFLIGHT_BENCH_TIMEOUT_MS = 600_000;
const MAX_COMMAND_OUTPUT_BYTES = 4_194_304;
const MAX_EVIDENCE_BYTES = 16_777_216;
const MAX_MODEL_BYTES = 68_719_476_736;
const MAX_RUNTIME_BINARY_BYTES = 1_073_741_824;

export interface CliIo {
	readonly stdout: (line: string) => void;
	readonly stderr: (line: string) => void;
}

const systemIo: CliIo = {
	stdout: (line) => process.stdout.write(`${line}\n`),
	stderr: (line) => process.stderr.write(`${line}\n`),
};

interface ParsedArguments {
	readonly command: string;
	readonly values: ReadonlyMap<string, string>;
}

function usage(message: string): OperatorResult<never> {
	return { ok: false, error: { kind: "usage", message } };
}

function parseArguments(args: readonly string[]): OperatorResult<ParsedArguments> {
	const command = args[0];
	if (command === undefined || command.startsWith("--")) return usage("an operator command is required");
	const values = new Map<string, string>();
	for (let index = 1; index < args.length; index += 2) {
		const key = args[index];
		const value = args[index + 1];
		if (key === undefined || !key.startsWith("--") || value === undefined || value.startsWith("--") || values.has(key)) return usage(`invalid or duplicate option near ${key ?? "end of arguments"}`);
		values.set(key, value);
	}
	return { ok: true, value: { command, values } };
}

function required(parsed: ParsedArguments, name: string): OperatorResult<string> {
	const value = parsed.values.get(name);
	return value === undefined || value === "" ? usage(`${name} is required`) : { ok: true, value };
}

function integerOption(parsed: ParsedArguments, name: string, minimum: number, maximum: number): OperatorResult<number> {
	const raw = required(parsed, name);
	if (!raw.ok) return raw;
	const value = Number(raw.value);
	return Number.isInteger(value) && value >= minimum && value <= maximum ? { ok: true, value } : usage(`${name} must be an integer from ${minimum} to ${maximum}`);
}

function diag(io: CliIo, level: "INFO" | "ERROR", event: string, fields: Readonly<Record<string, unknown>> = {}): void {
	io.stderr(JSON.stringify({ level, event, ...fields }));
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
	const serialized = serializeBoundedJson(value, MAX_EVIDENCE_BYTES);
	if (!serialized.ok) throw new Error(serialized.error.message);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.tmp-${process.pid}`;
	try {
		await writeFile(temporary, serialized.value, { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} catch (error) {
		try { await unlink(temporary); } catch { /* No temporary file exists. */ }
		throw error;
	}
}

async function loadPlanOption(parsed: ParsedArguments): Promise<OperatorResult<OperatorPlan>> {
	const planPath = required(parsed, "--plan");
	if (!planPath.ok) return planPath;
	if (!isAbsolute(planPath.value)) return usage("--plan must be an absolute path");
	return loadOperatorPlan(planPath.value);
}

async function sourceCheckoutEvidence(plan: OperatorPlan, sourceRepository: string): Promise<OperatorResult<Readonly<{ repository: string; commit: string; dirty: false }>>> {
	const checks = [
		{ executable: "git", args: ["-C", sourceRepository, "remote", "get-url", "origin"] },
		{ executable: "git", args: ["-C", sourceRepository, "rev-parse", "HEAD"] },
		{ executable: "git", args: ["-C", sourceRepository, "status", "--porcelain=v1", "--untracked-files=all"] },
	] satisfies readonly CommandSpec[];
	const outputs: string[] = [];
	for (const command of checks) {
		const result = await runBoundedCommand(command, { timeoutMs: COMMAND_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
		if (!result.ok) return result;
		outputs.push(result.value.stdout);
	}
	return validateSourceCheckoutEvidence(plan, { origin: outputs[0] ?? "", head: outputs[1] ?? "", porcelain: outputs[2] ?? "" });
}

function backendFromString(value: string): OperatorResult<BuildBackend> {
	return value === "sycl" || value === "vulkan" || value === "openvino" ? { ok: true, value } : usage("--backend must be sycl, vulkan, or openvino");
}

async function commandBuildRuntime(parsed: ParsedArguments, io: CliIo): Promise<OperatorResult<unknown>> {
	const plan = await loadPlanOption(parsed);
	const source = required(parsed, "--source");
	const buildRoot = required(parsed, "--build-root");
	const backendRaw = required(parsed, "--backend");
	const jobs = integerOption(parsed, "--jobs", 1, 64);
	const icx = parsed.values.get("--icx");
	const icpx = parsed.values.get("--icpx");
	const oneapiRoot = parsed.values.get("--oneapi-root");
	if (!plan.ok) return plan;
	if (!source.ok) return source;
	if (!buildRoot.ok) return buildRoot;
	if (!backendRaw.ok) return backendRaw;
	if (!jobs.ok) return jobs;
	const backend = backendFromString(backendRaw.value);
	if (!backend.ok) return backend;
	const safeSource = validateSafeOperatorPath(source.value, "source repository");
	const safeBuildRoot = validateSafeOperatorPath(buildRoot.value, "build root");
	if (!safeSource.ok) return safeSource;
	if (!safeBuildRoot.ok) return safeBuildRoot;
	if (backend.value === "sycl" && (icx === undefined || icpx === undefined || oneapiRoot === undefined)) return usage("SYCL build requires --icx, --icpx, and --oneapi-root");
	if ([icx, icpx, oneapiRoot].some((value) => value !== undefined) && [icx, icpx, oneapiRoot].some((value) => value === undefined)) return usage("--icx, --icpx, and --oneapi-root must be supplied together");
	for (const [label, tool] of [["icx", icx], ["icpx", icpx]] as const) {
		if (tool === undefined) continue;
		if (!isAbsolute(tool)) return usage(`--${label} must be an absolute executable path`);
		try { await access(tool, constants.X_OK); } catch { return usage(`--${label} is not executable`); }
	}
	if (oneapiRoot !== undefined) {
		if (!isAbsolute(oneapiRoot)) return usage("--oneapi-root must be absolute");
		try { if (!(await stat(oneapiRoot)).isDirectory()) return usage("--oneapi-root must be a directory"); } catch { return usage("--oneapi-root must be a readable directory"); }
	}
	const commands = buildRuntimeCommands(plan.value, { sourceRepository: safeSource.value, buildRoot: safeBuildRoot.value, backend: backend.value, jobs: jobs.value, ...(icx === undefined ? {} : { cCompiler: icx, cxxCompiler: icpx!, oneapiRoot: oneapiRoot! }) });
	if (!commands.ok) return commands;
	diag(io, "INFO", "source-check-start", { source: safeSource.value });
	const sourceIdentity = await sourceCheckoutEvidence(plan.value, safeSource.value);
	if (!sourceIdentity.ok) return sourceIdentity;
	for (const [event, command] of [["configure", commands.value.configure], ["build", commands.value.build]] as const) {
		diag(io, "INFO", `${event}-start`, { backend: backend.value, buildDirectory: commands.value.buildDirectory });
		const result = await runBoundedCommand(command, { timeoutMs: BUILD_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
		if (!result.ok) return result;
		diag(io, "INFO", `${event}-complete`, { backend: backend.value });
	}
	return { ok: true, value: { buildDirectory: commands.value.buildDirectory, source: sourceIdentity.value } };
}

async function executableInside(buildDirectory: string, name: string): Promise<OperatorResult<string>> {
	const expected = join(buildDirectory, "bin", name);
	try {
		const [metadata, resolvedBuild, resolvedBinary] = await Promise.all([stat(expected), realpath(buildDirectory), realpath(expected)]);
		await access(expected, constants.X_OK);
		const fromBuild = relative(resolvedBuild, resolvedBinary);
		if (!metadata.isFile() || fromBuild.startsWith("..") || isAbsolute(fromBuild)) return usage(`${name} is not an executable regular file inside the isolated build directory`);
		return { ok: true, value: expected };
	} catch (error) {
		return usage(`could not verify ${name}: ${(error as Error).message}`);
	}
}

async function commandVerifyRuntime(parsed: ParsedArguments): Promise<OperatorResult<unknown>> {
	const plan = await loadPlanOption(parsed);
	const source = required(parsed, "--source");
	const buildDirectoryRaw = required(parsed, "--build-dir");
	const backendRaw = required(parsed, "--backend");
	const evidenceDirectoryRaw = required(parsed, "--evidence-dir");
	if (!plan.ok) return plan;
	if (!source.ok) return source;
	if (!buildDirectoryRaw.ok) return buildDirectoryRaw;
	if (!backendRaw.ok) return backendRaw;
	if (!evidenceDirectoryRaw.ok) return evidenceDirectoryRaw;
	for (const [raw, label] of [[source.value, "source repository"], [buildDirectoryRaw.value, "build directory"], [evidenceDirectoryRaw.value, "evidence directory"]] as const) {
		const safe = validateSafeOperatorPath(raw, label);
		if (!safe.ok) return safe;
	}
	const backend = backendFromString(backendRaw.value);
	if (!backend.ok) return backend;
	const sourceIdentity = await sourceCheckoutEvidence(plan.value, source.value);
	if (!sourceIdentity.ok) return sourceIdentity;
	const buildDirectory = buildDirectoryRaw.value;
	const cache = await readBoundedCampaignFile(join(buildDirectory, "CMakeCache.txt"), MAX_COMMAND_OUTPUT_BYTES, "CMake cache");
	if (!cache.ok) return { ok: false, error: { kind: "process", message: cache.error.message } };
	const buildMetadata = await readBoundedCampaignFile(join(buildDirectory, "build-metadata.json"), 1_048_576, "generated build metadata");
	if (!buildMetadata.ok) return { ok: false, error: { kind: "process", message: buildMetadata.error.message } };
	const binaryNames = ["llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"];
	const binaries: string[] = [];
	for (const name of binaryNames) {
		const checked = await executableInside(buildDirectory, name);
		if (!checked.ok) return checked;
		binaries.push(checked.value);
	}
	const serverVersion = await runBoundedCommand({ executable: binaries[0]!, args: ["--version"] }, { timeoutMs: COMMAND_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
	if (!serverVersion.ok) return serverVersion;
	const libraries: string[] = [];
	for (const binary of binaries) {
		const linked = await runBoundedCommand({ executable: "ldd", args: [binary] }, { timeoutMs: COMMAND_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
		if (!linked.ok) return linked;
		libraries.push(`${binary}\n${linked.value.stdout}${linked.value.stderr}`);
	}
	const checked = validateRuntimeBuildEvidence(plan.value, {
		backend: backend.value,
		buildDirectory,
		cmakeCache: cache.value.toString("utf8"),
		buildMetadata: buildMetadata.value.toString("utf8"),
		binaries,
		versionOutput: `${serverVersion.value.stdout}${serverVersion.value.stderr}`,
		linkedLibraries: libraries.join("\n"),
	});
	if (!checked.ok) return checked;
	const hashedBinaries: Record<string, Readonly<{ path: string; sha256: string }>> = {};
	for (const [index, name] of binaryNames.entries()) {
		const binary = binaries[index]!;
		const digest = await sha256File(binary, name, MAX_RUNTIME_BINARY_BYTES);
		if (!digest.ok) return digest;
		hashedBinaries[name] = { path: binary, sha256: digest.value };
	}
	const identity = {
		formatVersion: 2,
		kind: "runtime-build",
		runtime: sourceIdentity.value,
		backend: backend.value,
		buildDirectory,
		cmakeCacheSha256: createHash("sha256").update(cache.value).digest("hex"),
		buildConfiguration: {
			buildType: "Release",
			enabledBackends: { sycl: backend.value === "sycl", vulkan: backend.value === "vulkan", openvino: backend.value === "openvino" },
			cCompiler: /^CMAKE_C_COMPILER:FILEPATH=(.+)$/m.exec(cache.value.toString("utf8"))?.[1] ?? null,
			cxxCompiler: /^CMAKE_CXX_COMPILER:FILEPATH=(.+)$/m.exec(cache.value.toString("utf8"))?.[1] ?? null,
			syclDeviceArch: /^GGML_SYCL_DEVICE_ARCH:STRING=(.*)$/m.exec(cache.value.toString("utf8"))?.[1] ?? "",
		},
		buildMetadata: JSON.parse(buildMetadata.value.toString("utf8")) as unknown,
		binaries: hashedBinaries,
		serverVersion: `${serverVersion.value.stdout}${serverVersion.value.stderr}`,
		linkedLibraries: libraries,
	};
	const digest = createHash("sha256").update(canonicalJson(identity)).digest("hex");
	const evidencePath = join(evidenceDirectoryRaw.value, `runtime-${backend.value}.json`);
	await atomicWriteJson(evidencePath, { ...identity, identityDigest: digest });
	return { ok: true, value: { evidencePath, identityDigest: digest } };
}

async function sha256File(path: string, label = "file", maximumBytes = MAX_MODEL_BYTES): Promise<OperatorResult<string>> {
	let handle: Awaited<ReturnType<typeof open>>;
	try { handle = await open(path, "r"); } catch (error) { return usage(`could not open ${label}: ${(error as Error).message}`); }
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile() || metadata.size < 1 || metadata.size > maximumBytes) return usage(`${label} must be a regular file from 1 to ${maximumBytes} bytes`);
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(8_388_608);
		let offset = 0;
		while (offset < metadata.size) {
			const next = await handle.read(buffer, 0, Math.min(buffer.length, metadata.size - offset), offset);
			if (next.bytesRead === 0) return usage(`${label} changed or ended while hashing`);
			hash.update(buffer.subarray(0, next.bytesRead));
			offset += next.bytesRead;
		}
		const after = await handle.stat();
		if (after.size !== metadata.size || after.mtimeMs !== metadata.mtimeMs) return usage(`${label} changed while hashing`);
		return { ok: true, value: hash.digest("hex") };
	} finally {
		await handle.close();
	}
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object" && value !== null) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function identityDigest(value: Record<string, unknown>): string {
	const { identityDigest: _ignored, ...body } = value;
	return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

interface BoundExecutionIdentity {
	readonly runtimeEvidencePath: string;
	readonly runtimeEvidenceDigest: string;
	readonly modelEvidencePath: string;
	readonly modelEvidenceDigest: string;
	readonly binaries: Readonly<{ server: Readonly<{ path: string; sha256: string }>; cli: Readonly<{ path: string; sha256: string }>; bench: Readonly<{ path: string; sha256: string }>; tokenize: Readonly<{ path: string; sha256: string }>; gguf: Readonly<{ path: string; sha256: string }> }>;
	readonly model: Readonly<{ path: string; sha256: string; metadata: unknown }>;
}

async function readJsonEvidence(path: string, label: string): Promise<OperatorResult<Record<string, unknown>>> {
	const bytes = await readBoundedCampaignFile(path, MAX_EVIDENCE_BYTES, label);
	if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
	let value: unknown;
	try { value = JSON.parse(bytes.value.toString("utf8")); } catch { return usage(`${label} is not valid JSON`); }
	return isRecord(value) ? { ok: true, value } : usage(`${label} must be a JSON object`);
}

export async function validateBoundExecutionIdentity(plan: OperatorPlan, pair: CampaignPair, options: Readonly<{
	rowCandidateId: string;
	runtimeEvidencePath: string;
	modelEvidencePath: string;
	serverBinary: string;
	cliBinary: string;
	benchBinary: string;
	modelPath: string;
}>): Promise<OperatorResult<BoundExecutionIdentity>> {
	const runtime = await readJsonEvidence(options.runtimeEvidencePath, "runtime evidence");
	if (!runtime.ok) return runtime;
	const runtimeDigest = identityDigest(runtime.value);
	const buildBackend = pair.runtime.backend === "openvino-stateless" ? "openvino" : pair.runtime.backend;
	if (runtime.value.formatVersion !== 2 || runtime.value.kind !== "runtime-build" || runtime.value.identityDigest !== runtimeDigest || pair.runtime.build !== runtimeDigest || runtime.value.backend !== buildBackend || !isRecord(runtime.value.runtime) || runtime.value.runtime.repository !== pair.runtime.repository || runtime.value.runtime.commit !== pair.runtime.commit || runtime.value.runtime.dirty !== false || !isRecord(runtime.value.binaries) || typeof runtime.value.cmakeCacheSha256 !== "string" || !/^[a-f0-9]{64}$/.test(runtime.value.cmakeCacheSha256) || !isRecord(runtime.value.buildMetadata) || runtime.value.buildMetadata.source_sha !== pair.runtime.commit || !isRecord(runtime.value.buildConfiguration) || runtime.value.buildConfiguration.buildType !== "Release" || !isRecord(runtime.value.buildConfiguration.enabledBackends) || !Array.isArray(runtime.value.linkedLibraries) || runtime.value.linkedLibraries.length !== 5 || !runtime.value.linkedLibraries.every((entry) => typeof entry === "string" && entry.trim() !== "" && !/\bnot found\b/i.test(entry)) || typeof runtime.value.serverVersion !== "string" || runtime.value.serverVersion.trim() === "") return usage("runtime evidence does not match the exact pair backend, commit, build flags, libraries, and build identity");
	const expectedEnabled = { sycl: buildBackend === "sycl", vulkan: buildBackend === "vulkan", openvino: buildBackend === "openvino" };
	if (canonicalJson(runtime.value.buildConfiguration.enabledBackends) !== canonicalJson(expectedEnabled) || (buildBackend === "sycl" && (typeof runtime.value.buildConfiguration.cCompiler !== "string" || !runtime.value.buildConfiguration.cCompiler.endsWith("/icx") || typeof runtime.value.buildConfiguration.cxxCompiler !== "string" || !runtime.value.buildConfiguration.cxxCompiler.endsWith("/icpx") || runtime.value.buildConfiguration.syclDeviceArch !== "acm-g10"))) return usage("runtime evidence build configuration does not match the exact isolated backend/toolchain");
	const combinedLibraries = runtime.value.linkedLibraries.join("\n");
	const requiredLibrary = buildBackend === "sycl" ? /libsycl\.so/i : buildBackend === "vulkan" ? /libvulkan\.so/i : /libopenvino(?:_[a-z]+)?\.so/i;
	const forbiddenLibraries = buildBackend === "sycl" ? [/libvulkan\.so/i, /libopenvino(?:_[a-z]+)?\.so/i] : buildBackend === "vulkan" ? [/libsycl\.so/i, /libopenvino(?:_[a-z]+)?\.so/i] : [/libsycl\.so/i, /libvulkan\.so/i];
	if (!requiredLibrary.test(combinedLibraries) || forbiddenLibraries.some((pattern) => pattern.test(combinedLibraries))) return usage("runtime evidence linked libraries do not match its exclusive backend");
	const config = pair.serverConfiguration;
	if (typeof config.tokenizeBinary !== "string" || !isAbsolute(config.tokenizeBinary) || typeof config.ggufBinary !== "string" || !isAbsolute(config.ggufBinary)) return usage("manifest must bind absolute tokenizer and GGUF inspection binaries");
	const binaryRoles = [["llama-server", "server", options.serverBinary], ["llama-cli", "cli", options.cliBinary], ["llama-bench", "bench", options.benchBinary], ["llama-tokenize", "tokenize", config.tokenizeBinary], ["llama-gguf", "gguf", config.ggufBinary]] as const;
	const binaries: Record<string, Readonly<{ path: string; sha256: string }>> = {};
	for (const [recordName, role, expectedPath] of binaryRoles) {
		const entry = runtime.value.binaries[recordName];
		if (!isRecord(entry) || entry.path !== expectedPath || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) return usage(`runtime evidence does not bind the exact ${recordName} path and SHA-256`);
		const actual = await sha256File(expectedPath, recordName, MAX_RUNTIME_BINARY_BYTES);
		if (!actual.ok) return actual;
		if (actual.value !== entry.sha256) return usage(`${recordName} SHA-256 changed after runtime verification`);
		binaries[role] = { path: expectedPath, sha256: entry.sha256 };
	}
	const model = await readJsonEvidence(options.modelEvidencePath, "model evidence");
	if (!model.ok) return model;
	const modelDigest = identityDigest(model.value);
	if (model.value.formatVersion !== 2 || model.value.kind !== "model" || model.value.identityDigest !== modelDigest || model.value.candidateId !== options.rowCandidateId || model.value.modelPath !== options.modelPath || model.value.sha256 !== pair.model.sha256 || model.value.ggufQuant !== pair.model.ggufQuant || !isRecord(model.value.ggufMetadata)) return usage("model evidence does not match the exact matrix candidate, GGUF path, SHA, quant, and metadata");
	if (!isRecord(model.value.ggufChecker) || model.value.ggufChecker.executable !== binaries.gguf!.path || model.value.ggufChecker.sha256 !== binaries.gguf!.sha256) return usage("model evidence was not produced by the exact verified GGUF inspection binary");
	const actualModelSha = await sha256File(options.modelPath, "model", MAX_MODEL_BYTES);
	if (!actualModelSha.ok) return actualModelSha;
	if (actualModelSha.value !== pair.model.sha256) return usage("GGUF SHA-256 changed after model verification");
	const expectedConfig: Readonly<Record<string, unknown>> = {
		binary: options.serverBinary,
		cliBinary: options.cliBinary,
		benchBinary: options.benchBinary,
		tokenizeBinary: binaries.tokenize!.path,
		ggufBinary: binaries.gguf!.path,
		binarySha256: binaries.server!.sha256,
		cliBinarySha256: binaries.cli!.sha256,
		benchBinarySha256: binaries.bench!.sha256,
		tokenizeBinarySha256: binaries.tokenize!.sha256,
		ggufBinarySha256: binaries.gguf!.sha256,
		runtimeEvidence: options.runtimeEvidencePath,
		runtimeEvidenceDigest: runtimeDigest,
		modelPath: options.modelPath,
		modelEvidence: options.modelEvidencePath,
		modelEvidenceDigest: modelDigest,
	};
	for (const [key, expected] of Object.entries(expectedConfig)) if (config[key] !== expected) return usage(`manifest serverConfiguration.${key} does not match verified execution identity`);
	if (isRecord(pair.model.ggufMetadata)) {
		if (pair.model.ggufMetadata.metadataEvidence !== options.modelEvidencePath || pair.model.ggufMetadata.generalName !== model.value.ggufMetadata.generalName || pair.model.ggufMetadata.architecture !== model.value.ggufMetadata.architecture || pair.model.ggufMetadata.fileType !== model.value.ggufMetadata.fileType) return usage("manifest GGUF metadata does not match the verified model record");
	}
	return { ok: true, value: {
		runtimeEvidencePath: options.runtimeEvidencePath,
		runtimeEvidenceDigest: runtimeDigest,
		modelEvidencePath: options.modelEvidencePath,
		modelEvidenceDigest: modelDigest,
		binaries: binaries as BoundExecutionIdentity["binaries"],
		model: { path: options.modelPath, sha256: pair.model.sha256, metadata: model.value.ggufMetadata },
	} };
}

function pairIdentityDigest(pair: CampaignPair): string {
	return createHash("sha256").update(canonicalJson({
		pairId: pair.pairId,
		endpoint: pair.endpoint,
		model: pair.model,
		runtime: pair.runtime,
		cache: pair.cache,
		serverConfiguration: pair.serverConfiguration,
	})).digest("hex");
}

function pairWorkloadIdentityDigest(pair: CampaignPair): string {
	const serverConfiguration = serverWorkloadConfiguration(pair.serverConfiguration);
	return createHash("sha256").update(canonicalJson({
		pairId: pair.pairId,
		endpoint: pair.endpoint,
		model: pair.model,
		runtime: pair.runtime,
		serverConfiguration,
	})).digest("hex");
}

function serverWorkloadConfiguration(configuration: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	return Object.fromEntries(Object.entries(configuration).filter(([key]) => key !== "preflightEvidence" && key !== "preflightEvidenceByStage"));
}

async function loadCompletePairRecords(campaignPlan: CampaignPlan): Promise<OperatorResult<readonly CampaignCallRecord[]>> {
	const recordPath = join(campaignPlan.campaignDirectory, "records", `${campaignPlan.pair.pairId}.jsonl`);
	const bytes = await readBoundedCampaignFile(recordPath, CAMPAIGN_RECORDS_MAX_BYTES, "campaign pair records");
	if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
	const lines = bytes.value.toString("utf8").split("\n").filter((line) => line !== "");
	if (lines.length !== campaignPlan.calls.length) return usage(`pair records are incomplete: expected ${campaignPlan.calls.length}, found ${lines.length}`);
	const calls = new Map(campaignPlan.calls.map((call) => [campaignRecordKey(call), call]));
	const records = new Map<string, CampaignCallRecord>();
	for (const [index, line] of lines.entries()) {
		let parsed: unknown;
		try { parsed = JSON.parse(line); } catch { return usage(`record line ${index + 1} is not valid JSON`); }
		if (typeof parsed !== "object" || parsed === null || typeof (parsed as { tripleId?: unknown }).tripleId !== "string" || typeof (parsed as { arm?: unknown }).arm !== "string" || !Number.isInteger((parsed as { repeat?: unknown }).repeat)) return usage(`record line ${index + 1} has no valid call key`);
		const key = `${(parsed as { tripleId: string }).tripleId}|${(parsed as { arm: string }).arm}|${(parsed as { repeat: number }).repeat}`;
		const call = calls.get(key);
		if (call === undefined || records.has(key)) return usage(`record line ${index + 1} is unplanned or duplicated`);
		const validated = validateCampaignCallRecord(parsed, campaignPlan, call);
		if (!validated.ok) return { ok: false, error: { kind: "process", message: validated.error.message } };
		records.set(key, validated.value);
	}
	return { ok: true, value: campaignPlan.calls.map((call) => records.get(campaignRecordKey(call))!) };
}

export async function canonicalStageCompletion(campaignPlan: CampaignPlan): Promise<OperatorResult<Record<string, unknown>>> {
	if (campaignPlan.manifest.stage !== "quality" || campaignPlan.calls.length !== 270) return usage("full quality completion requires the exact 270-call quality workload");
	const records = await loadCompletePairRecords(campaignPlan);
	if (!records.ok) return records;
	if (records.value.length !== 270) return usage("full quality completion requires exactly 270 current records");
	if (!records.value.every((record) => record.timings.warm)) return usage("full quality completion requires every recorded call to follow verified operator warmup");
	const body = {
		formatVersion: 1,
		kind: "full-quality-completion",
		campaign: {
			campaignId: campaignPlan.manifest.campaignId,
			corpusSha256: campaignPlan.manifest.corpus.sha256,
			decisionSchemaSha256: campaignPlan.manifest.decisionSchema.sha256,
			seed: campaignPlan.manifest.seed,
			postWarmupRequestLimitMs: campaignPlan.manifest.postWarmupRequestLimitMs,
		},
		pairId: campaignPlan.pair.pairId,
		pairIdentityDigest: pairIdentityDigest(campaignPlan.pair),
		pairWorkloadIdentityDigest: pairWorkloadIdentityDigest(campaignPlan.pair),
		cache: campaignPlan.pair.cache,
		calls: records.value.length,
		recordSetSha256: createHash("sha256").update(canonicalJson(records.value)).digest("hex"),
		complete: true,
	};
	return { ok: true, value: { ...body, stableHashSha256: createHash("sha256").update(canonicalJson(body)).digest("hex") } };
}

export function validateCanonicalStageCompletionEvidence(supplied: unknown, current: Record<string, unknown>): OperatorResult<true> {
	return canonicalJson(supplied) === canonicalJson(current) ? { ok: true, value: true } : usage("stage completion is not canonical evidence derived from the exact current 270-record set");
}

async function commandVerifyModel(parsed: ParsedArguments): Promise<OperatorResult<unknown>> {
	const plan = await loadPlanOption(parsed);
	const candidate = required(parsed, "--candidate");
	const modelRaw = required(parsed, "--model");
	const ggufRaw = required(parsed, "--gguf-bin");
	const expectedSha = required(parsed, "--expected-sha256");
	const evidenceDirectory = required(parsed, "--evidence-dir");
	if (!plan.ok) return plan;
	if (!candidate.ok) return candidate;
	if (!modelRaw.ok) return modelRaw;
	if (!ggufRaw.ok) return ggufRaw;
	if (!expectedSha.ok) return expectedSha;
	if (!evidenceDirectory.ok) return evidenceDirectory;
	const safeEvidence = validateSafeOperatorPath(evidenceDirectory.value, "evidence directory");
	if (!safeEvidence.ok) return safeEvidence;
	const model = modelRaw.value;
	const ggufBinary = ggufRaw.value;
	if (!isAbsolute(modelRaw.value) || !isAbsolute(ggufRaw.value) || ggufBinary.startsWith("/usr/")) return usage("model and isolated GGUF binary paths must be absolute and non-system");
	const actualSha = await sha256File(model, "model", MAX_MODEL_BYTES);
	if (!actualSha.ok) return actualSha;
	const metadata = await readGgufMetadata(model);
	if (!metadata.ok) return metadata;
	const checker = await runBoundedCommand({ executable: ggufBinary, args: [model, "r", "n"] }, { timeoutMs: PREFLIGHT_OPERATION_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
	if (!checker.ok) return checker;
	const quantFileTypes: Readonly<Record<string, number>> = { "incumbent-qwen3-coder-30b-a3b": 13, "gpt-oss-20b": 15, "gemma-4-12b": 15, "qwen3-14b-official": 15 };
	const expectedFileType = quantFileTypes[candidate.value];
	if (expectedFileType === undefined || metadata.value.fileType !== expectedFileType) return usage(`GGUF general.file_type ${metadata.value.fileType} does not match candidate ${candidate.value}`);
	const candidateIdentity = plan.value.candidates.find((entry) => entry.candidateId === candidate.value);
	if (candidateIdentity === undefined) return usage(`unknown candidate id: ${candidate.value}`);
	const metadataOutput = `general.name = ${metadata.value.generalName}\ngeneral.architecture = ${metadata.value.architecture}\ngeneral.file_type = ${candidateIdentity.ggufQuant}\n`;
	const checked = validateModelEvidence(plan.value, { candidateId: candidate.value, expectedSha256: expectedSha.value, actualSha256: actualSha.value, metadataOutput });
	if (!checked.ok) return checked;
	const checkerSha = await sha256File(ggufBinary, "GGUF checker", MAX_RUNTIME_BINARY_BYTES);
	if (!checkerSha.ok) return checkerSha;
	const recordBody = {
		formatVersion: 2,
		kind: "model",
		candidateId: candidate.value,
		modelPath: model,
		sha256: actualSha.value,
		ggufQuant: checked.value.candidate.ggufQuant,
		ggufMetadata: metadata.value,
		ggufChecker: { executable: ggufBinary, sha256: checkerSha.value, stdout: checker.value.stdout, stderr: checker.value.stderr },
	};
	const record = { ...recordBody, identityDigest: createHash("sha256").update(canonicalJson(recordBody)).digest("hex") };
	const evidencePath = join(safeEvidence.value, `model-${candidate.value}.json`);
	await atomicWriteJson(evidencePath, record);
	return { ok: true, value: { evidencePath, sha256: actualSha.value, identityDigest: record.identityDigest } };
}

interface ManagedProcess {
	readonly child: ChildProcess;
	readonly stdout: Buffer[];
	readonly stderr: Buffer[];
	readonly stopped: Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>;
	readonly startupError: () => Error | null;
	stop: () => Promise<void>;
}

function startManagedProcess(spec: CommandSpec, maximumOutputBytes: number): OperatorResult<ManagedProcess> {
	let child: ChildProcess;
	try {
		child = spawn(spec.executable, [...spec.args], {
			cwd: spec.cwd,
			env: spec.env === undefined ? process.env : { ...process.env, ...spec.env },
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
			shell: false,
		});
	} catch (error) {
		return { ok: false, error: { kind: "process", message: `could not start ${spec.executable}: ${(error as Error).message}` } };
	}
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	let bytes = 0;
	let overflow = false;
	let startupError: Error | null = null;
	const terminate = (signal: NodeJS.Signals): void => {
		try { process.kill(process.platform === "win32" ? child.pid! : -child.pid!, signal); } catch { /* Already stopped. */ }
	};
	const capture = (target: Buffer[], chunk: Buffer): void => {
		bytes += chunk.byteLength;
		if (bytes > maximumOutputBytes) { overflow = true; terminate("SIGTERM"); return; }
		target.push(Buffer.from(chunk));
	};
	child.stdout?.on("data", (chunk: Buffer) => capture(stdout, chunk));
	child.stderr?.on("data", (chunk: Buffer) => capture(stderr, chunk));
	child.on("error", (error) => { startupError = error; });
	const stopped = new Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>((resolveStopped) => {
		child.on("close", (code, signal) => {
			unregisterOwnedProcessGroup(child.pid);
			resolveStopped({ code, signal });
		});
	});
	registerOwnedProcessGroup(child.pid, stopped);
	return {
		ok: true,
		value: {
			child, stdout, stderr, stopped, startupError: () => startupError,
			stop: async () => {
				if (child.exitCode === null && child.signalCode === null) terminate("SIGTERM");
				const escalation = setTimeout(() => terminate("SIGKILL"), 2_000);
				await stopped;
				clearTimeout(escalation);
				if (overflow) throw new Error(`managed process output exceeded ${maximumOutputBytes} bytes`);
			},
		},
	};
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number, maximumBytes = 1_048_576): Promise<OperatorResult<Readonly<{ value: unknown; elapsedMs: number }>>> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	const started = performance.now();
	try {
		const response = await fetch(url, { ...init, signal: controller.signal });
		const declaredLength = response.headers.get("content-length");
		if (declaredLength !== null && Number(declaredLength) > maximumBytes) {
			await response.body?.cancel();
			return { ok: false, error: { kind: "output-limit", message: `HTTP response exceeded ${maximumBytes} bytes` } };
		}
		if (response.body === null) return { ok: false, error: { kind: "process", message: `empty HTTP response from ${url}` } };
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let byteLength = 0;
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			byteLength += next.value.byteLength;
			if (byteLength > maximumBytes) {
				await reader.cancel();
				return { ok: false, error: { kind: "output-limit", message: `HTTP response exceeded ${maximumBytes} bytes` } };
			}
			chunks.push(next.value);
		}
		const bytes = new Uint8Array(byteLength);
		let offset = 0;
		for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
		if (!response.ok) return { ok: false, error: { kind: "process", message: `HTTP ${response.status} from ${url}` } };
		let value: unknown;
		try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { return { ok: false, error: { kind: "process", message: `non-JSON response from ${url}` } }; }
		return { ok: true, value: { value, elapsedMs: performance.now() - started } };
	} catch (error) {
		return { ok: false, error: { kind: controller.signal.aborted ? "timeout" : "process", message: controller.signal.aborted ? `HTTP request exceeded ${timeoutMs}ms` : (error as Error).message } };
	} finally {
		clearTimeout(timeout);
	}
}

async function waitForHealth(endpoint: string, processHandle: ManagedProcess): Promise<OperatorResult<void>> {
	const deadline = Date.now() + PREFLIGHT_SERVER_START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const startupError = processHandle.startupError();
		if (startupError !== null) return { ok: false, error: { kind: "process", message: `could not start server: ${startupError.message}` } };
		if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) return { ok: false, error: { kind: "process", message: "server exited before its health endpoint became ready" } };
		const health = await fetchJson(new URL("health", endpoint.endsWith("/") ? endpoint : `${endpoint}/`).href, { method: "GET" }, 2_000);
		if (health.ok) return { ok: true, value: undefined };
		await new Promise<void>((resolveWait) => setTimeout(resolveWait, 500));
	}
	return { ok: false, error: { kind: "timeout", message: `server health did not become ready within ${PREFLIGHT_SERVER_START_TIMEOUT_MS}ms` } };
}

async function ramSnapshot(pid: number): Promise<OperatorResult<Readonly<{ vmRssKiB: number; vmHwmKiB: number }>>> {
	const bytes = await readBoundedCampaignFile(`/proc/${pid}/status`, 1_048_576, "server process status");
	if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
	const text = bytes.value.toString("utf8");
	const read = (name: string): number | null => {
		const match = new RegExp(`^${name}:\\s+(\\d+)\\s+kB$`, "m").exec(text);
		return match === null ? null : Number(match[1]);
	};
	const vmRssKiB = read("VmRSS");
	const vmHwmKiB = read("VmHWM");
	return vmRssKiB === null || vmHwmKiB === null ? { ok: false, error: { kind: "process", message: "server process status lacks VmRSS/VmHWM" } } : { ok: true, value: { vmRssKiB, vmHwmKiB } };
}

function isInputTokenResponse(value: unknown): value is { readonly input_tokens: number } {
	return typeof value === "object" && value !== null && Number.isInteger((value as { input_tokens?: unknown }).input_tokens) && Number((value as { input_tokens: number }).input_tokens) > 0;
}

async function commandPreflight(parsed: ParsedArguments, io: CliIo): Promise<OperatorResult<unknown>> {
	const plan = await loadPlanOption(parsed);
	const manifestRaw = required(parsed, "--manifest");
	const pairId = required(parsed, "--pair");
	const modelRaw = required(parsed, "--model");
	const cliRaw = required(parsed, "--cli-bin");
	const serverRaw = required(parsed, "--server-bin");
	const benchRaw = required(parsed, "--bench-bin");
	const gpuStatsRaw = required(parsed, "--gpu-stats-bin");
	const gpuDevice = required(parsed, "--gpu-device");
	const evidenceDirectory = required(parsed, "--evidence-dir");
	const runtimeEvidenceRaw = required(parsed, "--runtime-evidence");
	const modelEvidenceRaw = required(parsed, "--model-evidence");
	const contextTokens = integerOption(parsed, "--context-tokens", 1_024, 1_048_576);
	for (const result of [plan, manifestRaw, pairId, modelRaw, cliRaw, serverRaw, benchRaw, gpuStatsRaw, gpuDevice, evidenceDirectory, runtimeEvidenceRaw, modelEvidenceRaw, contextTokens]) if (!result.ok) return result;
	if (!plan.ok || !manifestRaw.ok || !pairId.ok || !modelRaw.ok || !cliRaw.ok || !serverRaw.ok || !benchRaw.ok || !gpuStatsRaw.ok || !gpuDevice.ok || !evidenceDirectory.ok || !runtimeEvidenceRaw.ok || !modelEvidenceRaw.ok || !contextTokens.ok) return usage("invalid preflight arguments");
	if (!isAbsolute(gpuStatsRaw.value)) return usage("--gpu-stats-bin must be an explicit absolute executable path");
	for (const [raw, label] of [[manifestRaw.value, "campaign manifest"], [evidenceDirectory.value, "evidence directory"], [runtimeEvidenceRaw.value, "runtime evidence"], [modelEvidenceRaw.value, "model evidence"]] as const) {
		const safe = validateSafeOperatorPath(raw, label);
		if (!safe.ok) return safe;
	}
	const manifestPath = manifestRaw.value;
	const campaignPlan = await planCampaignPair({ manifestPath, pairId: pairId.value });
	if (!campaignPlan.ok) return { ok: false, error: { kind: "process", message: campaignPlan.error.message } };
	const matrix = validateManifestMatrix(plan.value, campaignPlan.value.manifest);
	if (!matrix.ok) return matrix;
	const pairRow = plan.value.matrix.find((row) => row.pairId === pairId.value);
	if (pairRow === undefined || pairRow.disposition === "skip" || pairRow.endpoint !== campaignPlan.value.pair.endpoint) return usage("manifest pair is absent, skipped, or does not use the matrix endpoint");
	const boundIdentity = await validateBoundExecutionIdentity(plan.value, campaignPlan.value.pair, {
		rowCandidateId: pairRow.candidateId,
		runtimeEvidencePath: runtimeEvidenceRaw.value,
		modelEvidencePath: modelEvidenceRaw.value,
		serverBinary: serverRaw.value,
		cliBinary: cliRaw.value,
		benchBinary: benchRaw.value,
		modelPath: modelRaw.value,
	});
	if (!boundIdentity.ok) return boundIdentity;
	const provisional = planPairPreflight(plan.value, {
		pairId: pairId.value,
		modelPath: modelRaw.value,
		cliBinary: cliRaw.value,
		serverBinary: serverRaw.value,
		benchBinary: benchRaw.value,
		endpoint: campaignPlan.value.pair.endpoint,
		contextTokens: contextTokens.value,
		productionPromptDepth: 1,
		cache: campaignPlan.value.pair.cache,
	});
	if (!provisional.ok) return provisional;
	diag(io, "INFO", "operation-preflight-start", { pairId: pairId.value });
	const operation = await runBoundedCommand(provisional.value.operation, { timeoutMs: PREFLIGHT_OPERATION_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
	if (!operation.ok) return operation;
	const server = startManagedProcess(provisional.value.server, MAX_COMMAND_OUTPUT_BYTES);
	if (!server.ok) return server;
	const gpuStats = startManagedProcess({ executable: gpuStatsRaw.value, args: ["-J", "-m", "-s", "250", "-n", "0", "-d", gpuDevice.value, "-o", "-"] }, MAX_COMMAND_OUTPUT_BYTES);
	if (!gpuStats.ok) { await server.value.stop(); return gpuStats; }
	let result: OperatorResult<unknown>;
	try {
		const health = await waitForHealth(campaignPlan.value.pair.endpoint, server.value);
		if (!health.ok) return health;
		diag(io, "INFO", "server-preflight-ready", { pairId: pairId.value, pid: server.value.child.pid });
		const uniqueCalls = Array.from(new Map(campaignPlan.value.calls.map((call) => [`${call.tripleId}|${call.arm}`, call])).values());
		const depths: Array<Readonly<{ promptId: string; arm: string; inputTokens: number }>> = [];
		for (const call of uniqueCalls) {
			const prompt = buildCampaignMessages(call.triple, call.arm);
			const body = { model: campaignPlan.value.pair.model.name, messages: prompt.messages, max_tokens: 512, temperature: call.temperature, seed: call.seed, json_schema: campaignPlan.value.manifest.decisionSchema.value };
			const counted = await fetchJson(provisional.value.tokenDepthEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, COMMAND_TIMEOUT_MS);
			if (!counted.ok) return counted;
			if (!isInputTokenResponse(counted.value.value)) return { ok: false, error: { kind: "process", message: "input-token endpoint returned an invalid shape" } };
			depths.push({ promptId: `${call.tripleId}|${call.arm}`, arm: call.arm, inputTokens: counted.value.value.input_tokens });
		}
		const productionPromptDepth = Math.max(...depths.map((entry) => entry.inputTokens));
		if (productionPromptDepth + 512 > contextTokens.value) return usage(`context ${contextTokens.value} does not cover measured prompt depth ${productionPromptDepth} plus 512 output tokens`);
		const firstCall = campaignPlan.value.calls[0];
		if (firstCall === undefined) return usage("campaign plan has no preflight call");
		const firstPrompt = buildCampaignMessages(firstCall.triple, firstCall.arm);
		const warmupBody = JSON.stringify({ model: campaignPlan.value.pair.model.name, messages: firstPrompt.messages, max_tokens: 512, temperature: 0, seed: firstCall.seed, json_schema: campaignPlan.value.manifest.decisionSchema.value });
		const requestUrl = new URL("v1/chat/completions", campaignPlan.value.pair.endpoint.endsWith("/") ? campaignPlan.value.pair.endpoint : `${campaignPlan.value.pair.endpoint}/`).href;
		const latencies: number[] = [];
		const memory: Array<Readonly<{ request: "cold" | "warm"; vmRssKiB: number; vmHwmKiB: number }>> = [];
		for (let index = 0; index < 4; index += 1) {
			const gpuStartupError = gpuStats.value.startupError();
			if (gpuStartupError !== null || gpuStats.value.child.exitCode !== null || gpuStats.value.child.signalCode !== null) return { ok: false, error: { kind: "process", message: gpuStartupError === null ? "GPU sampler exited before request measurements completed" : `could not start GPU sampler: ${gpuStartupError.message}` } };
			const request = await fetchJson(requestUrl, { method: "POST", headers: { "content-type": "application/json" }, body: warmupBody }, PREFLIGHT_REQUEST_TIMEOUT_MS);
			if (!request.ok) return request;
			const validatedResponse = validateServerDecisionResponse(request.value.value);
			if (!validatedResponse.ok) return validatedResponse;
			latencies.push(request.value.elapsedMs);
			const snapshot = await ramSnapshot(server.value.child.pid!);
			if (!snapshot.ok) return snapshot;
			memory.push({ request: index === 0 ? "cold" : "warm", ...snapshot.value });
		}
		await server.value.stop();
		await gpuStats.value.stop();
		const vramOutput = Buffer.concat(gpuStats.value.stdout).toString("utf8");
		const vramSamples = parseGpuMemorySamples(vramOutput);
		if (!vramSamples.ok) return vramSamples;
		const finalPlan = planPairPreflight(plan.value, {
			pairId: pairId.value,
			modelPath: modelRaw.value,
			cliBinary: cliRaw.value,
			serverBinary: serverRaw.value,
			benchBinary: benchRaw.value,
			endpoint: campaignPlan.value.pair.endpoint,
			contextTokens: contextTokens.value,
			productionPromptDepth,
			cache: campaignPlan.value.pair.cache,
		});
		if (!finalPlan.ok) return finalPlan;
		const benchmarks: Array<Readonly<{ label: string; metrics: unknown }>> = [];
		for (const benchmark of finalPlan.value.benchmarks) {
			const measured = await runBoundedCommand(benchmark.command, { timeoutMs: PREFLIGHT_BENCH_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
			if (!measured.ok) return measured;
			const expected = benchmark.label === "production-pp"
				? { promptTokens: productionPromptDepth, generationTokens: 0, depthTokens: 0, keyType: campaignPlan.value.pair.cache.keyType, valueType: campaignPlan.value.pair.cache.valueType }
				: benchmark.label === "pp512"
					? { promptTokens: 512, generationTokens: 0, depthTokens: 0, keyType: campaignPlan.value.pair.cache.keyType, valueType: campaignPlan.value.pair.cache.valueType }
					: { promptTokens: 0, generationTokens: 64, depthTokens: productionPromptDepth, keyType: campaignPlan.value.pair.cache.keyType, valueType: campaignPlan.value.pair.cache.valueType };
			const metrics = parseBenchmarkMetrics(measured.value.stdout, expected);
			if (!metrics.ok) return metrics;
			benchmarks.push({ label: benchmark.label, metrics: metrics.value });
		}
		const evidence = {
			formatVersion: 2,
			kind: "pair-preflight",
			pairId: pairId.value,
			endpoint: campaignPlan.value.pair.endpoint,
			manifestIdentity: {
				campaignId: campaignPlan.value.manifest.campaignId,
				stage: campaignPlan.value.manifest.stage,
				corpusSha256: campaignPlan.value.manifest.corpus.sha256,
				decisionSchemaSha256: campaignPlan.value.manifest.decisionSchema.sha256,
				campaignPairIdentityDigest: campaignPairIdentityDigest(campaignPlan.value),
				plannedCalls: campaignPlan.value.calls.length,
				distinctPromptShapes: depths.length,
			},
			executionIdentity: boundIdentity.value,
			serverBinary: serverRaw.value,
			modelPath: modelRaw.value,
			cache: campaignPlan.value.pair.cache,
			operation: { passed: true, stdout: operation.value.stdout, stderr: operation.value.stderr },
			server: { passed: true, coldRequestMs: latencies[0], warmRequestMs: latencies.slice(1), log: Buffer.concat(server.value.stderr).toString("utf8") },
			productionPromptDepth: { maximum: productionPromptDepth, prompts: depths },
			performance: { passed: true, benchmarks, ramKiB: memory, vramSamples: vramSamples.value },
		};
		const evidencePath = join(evidenceDirectory.value, `preflight-${campaignPlan.value.manifest.stage}-${pairId.value}.json`);
		await atomicWriteJson(evidencePath, evidence);
		result = { ok: true, value: { evidencePath, productionPromptDepth, coldRequestMs: latencies[0], warmRequestMs: latencies.slice(1) } };
	} finally {
		try { await server.value.stop(); } catch { /* The primary preflight result is preserved. */ }
		try { await gpuStats.value.stop(); } catch { /* The primary preflight result is preserved. */ }
	}
	return result;
}

async function commandCompatibilityGate(parsed: ParsedArguments): Promise<OperatorResult<unknown>> {
	const manifestRaw = required(parsed, "--manifest");
	const pairId = required(parsed, "--pair");
	const outputRaw = required(parsed, "--output");
	if (!manifestRaw.ok) return manifestRaw;
	if (!pairId.ok) return pairId;
	if (!outputRaw.ok) return outputRaw;
	for (const [raw, label] of [[manifestRaw.value, "campaign manifest"], [outputRaw.value, "gate output"]] as const) { const safe = validateSafeOperatorPath(raw, label); if (!safe.ok) return safe; }
	const campaignPlan = await planCampaignPair({ manifestPath: manifestRaw.value, pairId: pairId.value });
	if (!campaignPlan.ok) return { ok: false, error: { kind: "process", message: campaignPlan.error.message } };
	if (campaignPlan.value.manifest.stage !== "compatibility") return usage("compatibility-gate requires a compatibility manifest");
	const canonical = await canonicalCompatibilityGate(campaignPlan.value);
	if (!canonical.ok) return canonical;
	const hardGates = canonical.value.hardGates as Readonly<{ passed: boolean; failures: readonly unknown[] }>;
	const output = outputRaw.value;
	await atomicWriteJson(output, canonical.value);
	return { ok: true, value: { evidencePath: output, passed: hardGates.passed, failures: hardGates.failures } };
}

async function canonicalCompatibilityGate(campaignPlan: CampaignPlan): Promise<OperatorResult<Record<string, unknown>>> {
	if (campaignPlan.manifest.stage !== "compatibility" || campaignPlan.calls.length !== 18) return usage("compatibility gate requires the exact 18-call compatibility workload");
	const records = await loadCompletePairRecords(campaignPlan);
	if (!records.ok) return records;
	if (!records.value.every((record) => record.timings.warm)) return usage("compatibility gate requires every recorded call to follow verified operator warmup");
	const failureCounts = Object.fromEntries(HARD_GATE_FAILURE_KINDS.map((kind) => [kind, 0])) as Record<HardGateFailureKind, number>;
	const postWarmupLatencyMs: number[] = [];
	for (const record of records.value) {
		if (record.timings.warm) postWarmupLatencyMs.push(record.timings.totalMs);
		const kind = record.failure?.kind;
		if (kind !== undefined && HARD_GATE_FAILURE_KINDS.includes(kind as HardGateFailureKind)) failureCounts[kind as HardGateFailureKind] += 1;
	}
	const hardGates = evaluateHardGates({ postWarmupLatencyMs, failureCounts, requestLimitMs: campaignPlan.manifest.postWarmupRequestLimitMs });
	const body = {
		formatVersion: 1,
		kind: "compatibility-gate",
		campaignId: campaignPlan.manifest.campaignId,
		pairId: campaignPlan.pair.pairId,
		pairIdentityDigest: pairIdentityDigest(campaignPlan.pair),
		pairWorkloadIdentityDigest: pairWorkloadIdentityDigest(campaignPlan.pair),
		calls: records.value.length,
		recordSetSha256: createHash("sha256").update(canonicalJson(records.value)).digest("hex"),
		failureCounts,
		hardGates,
	};
	return { ok: true, value: { ...body, stableHashSha256: createHash("sha256").update(canonicalJson(body)).digest("hex") } };
}

async function commandStageCompletion(parsed: ParsedArguments): Promise<OperatorResult<unknown>> {
	const manifestRaw = required(parsed, "--manifest");
	const pairId = required(parsed, "--pair");
	const outputRaw = required(parsed, "--output");
	if (!manifestRaw.ok) return manifestRaw;
	if (!pairId.ok) return pairId;
	if (!outputRaw.ok) return outputRaw;
	for (const [raw, label] of [[manifestRaw.value, "campaign manifest"], [outputRaw.value, "completion output"]] as const) { const safe = validateSafeOperatorPath(raw, label); if (!safe.ok) return safe; }
	const campaignPlan = await planCampaignPair({ manifestPath: manifestRaw.value, pairId: pairId.value });
	if (!campaignPlan.ok) return { ok: false, error: { kind: "process", message: campaignPlan.error.message } };
	if (campaignPlan.value.manifest.stage !== "quality") return usage("stage-completion requires a quality manifest");
	const record = await canonicalStageCompletion(campaignPlan.value);
	if (!record.ok) return record;
	const output = outputRaw.value;
	await atomicWriteJson(output, record.value);
	return { ok: true, value: { evidencePath: output, calls: 270 } };
}

function phaseFromString(value: string): OperatorResult<WorkflowPhase> {
	return value === "compatibility" || value === "quality" || value === "turbo4" || value === "turbo3" ? { ok: true, value } : usage("--phase must be compatibility, quality, turbo4, or turbo3");
}

async function loadCanonicalSelectionAggregate(path: string, campaignRoot: string): Promise<OperatorResult<CampaignAggregate>> {
	const safePath = validateSafeOperatorPath(path, "selection aggregate");
	const safeRoot = validateSafeOperatorPath(campaignRoot, "primary campaign root");
	if (!safePath.ok) return safePath;
	if (!safeRoot.ok) return safeRoot;
	const current = await aggregateCampaign({ campaignRoot: safeRoot.value });
	if (!current.ok) return { ok: false, error: { kind: "process", message: current.error.message } };
	const bytes = await readBoundedCampaignFile(safePath.value, MAX_EVIDENCE_BYTES, "selection aggregate");
	if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
	const canonical = validateCanonicalSelectionAggregateEvidence(bytes.value, current.value);
	if (!canonical.ok) return canonical;
	return { ok: true, value: current.value };
}

export function validateCanonicalSelectionAggregateEvidence(bytes: Uint8Array, current: CampaignAggregate): OperatorResult<true> {
	const expected = Buffer.from(stableAggregateJson(current), "utf8");
	return Buffer.from(bytes).equals(expected) ? { ok: true, value: true } : usage("selection aggregate is not the canonical aggregate derived from the current primary campaign records");
}

async function commandRunStage(parsed: ParsedArguments): Promise<OperatorResult<unknown>> {
	const plan = await loadPlanOption(parsed);
	const phaseRaw = required(parsed, "--phase");
	const manifestRaw = required(parsed, "--manifest");
	const pairId = required(parsed, "--pair");
	const runnerBin = required(parsed, "--runner-bin");
	const runnerScript = required(parsed, "--runner-script");
	const preflightRaw = required(parsed, "--preflight-evidence");
	for (const result of [plan, phaseRaw, manifestRaw, pairId, runnerBin, runnerScript, preflightRaw]) if (!result.ok) return result;
	if (!plan.ok || !phaseRaw.ok || !manifestRaw.ok || !pairId.ok || !runnerBin.ok || !runnerScript.ok || !preflightRaw.ok) return usage("invalid run-stage arguments");
	const phase = phaseFromString(phaseRaw.value);
	if (!phase.ok) return phase;
	const safeManifest = validateSafeOperatorPath(manifestRaw.value, "campaign manifest");
	const safePreflight = validateSafeOperatorPath(preflightRaw.value, "preflight evidence");
	if (!safeManifest.ok) return safeManifest;
	if (!safePreflight.ok) return safePreflight;
	const manifestPath = safeManifest.value;
	const manifest = await loadCampaignManifest(manifestPath);
	if (!manifest.ok) return { ok: false, error: { kind: "process", message: manifest.error.message } };
	const matrix = validateManifestMatrix(plan.value, manifest.value);
	if (!matrix.ok) return matrix;
	const pair = manifest.value.pairs.find((entry) => entry.pairId === pairId.value);
	if (pair === undefined) return usage(`unknown manifest pair: ${pairId.value}`);
	let compatibilityPassed = phase.value === "compatibility";
	let primaryQualityComplete = false;
	let winnerSelected = false;
	let turbo4QualityComplete = false;
	if (phase.value === "quality") {
		const gatePath = parsed.values.get("--compatibility-gate");
		const compatibilityManifestPath = parsed.values.get("--compatibility-manifest");
		if (gatePath === undefined || compatibilityManifestPath === undefined) return usage("--compatibility-gate and --compatibility-manifest are required for quality");
		for (const [raw, label] of [[gatePath, "compatibility gate"], [compatibilityManifestPath, "compatibility manifest"]] as const) { const safe = validateSafeOperatorPath(raw, label); if (!safe.ok) return safe; }
		const compatibilityPlan = await planCampaignPair({ manifestPath: compatibilityManifestPath, pairId: pairId.value });
		if (!compatibilityPlan.ok) return { ok: false, error: { kind: "process", message: compatibilityPlan.error.message } };
		const currentGate = await canonicalCompatibilityGate(compatibilityPlan.value);
		if (!currentGate.ok) return currentGate;
		const bytes = await readBoundedCampaignFile(gatePath, MAX_EVIDENCE_BYTES, "compatibility gate evidence");
		if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
		let evidence: unknown;
		try { evidence = JSON.parse(bytes.value.toString("utf8")); } catch { return usage("compatibility gate evidence is not valid JSON"); }
		compatibilityPassed = canonicalJson(evidence) === canonicalJson(currentGate.value) && isRecord(evidence) && isRecord(evidence.hardGates) && evidence.hardGates.passed === true && evidence.pairWorkloadIdentityDigest === pairWorkloadIdentityDigest(pair) && evidence.campaignId === manifest.value.campaignId;
		if (!compatibilityPassed) return usage("compatibility gate evidence does not prove this exact pair passed all hard gates");
	}
	if (phase.value === "turbo4" || phase.value === "turbo3") {
		const aggregatePath = parsed.values.get("--selection-aggregate");
		const campaignRoot = parsed.values.get("--primary-campaign-root");
		if (aggregatePath === undefined || campaignRoot === undefined) return usage("--selection-aggregate and --primary-campaign-root are required for TurboQuant");
		const aggregate = await loadCanonicalSelectionAggregate(aggregatePath, campaignRoot);
		if (!aggregate.ok) return aggregate;
		const selectedPair = aggregate.value.pairs.find((entry) => entry.pairId === pairId.value);
		winnerSelected = aggregate.value.selection.winnerPairId === pairId.value;
		compatibilityPassed = selectedPair?.compatibility.hardGates.passed === true;
		const selectionIdentityMatches = selectedPair !== undefined && canonicalJson(selectedPair.model) === canonicalJson(pair.model) && canonicalJson(selectedPair.runtime) === canonicalJson({ repository: pair.runtime.repository, commit: pair.runtime.commit, build: pair.runtime.build, backend: pair.runtime.backend }) && canonicalJson(serverWorkloadConfiguration(selectedPair.serverConfiguration)) === canonicalJson(serverWorkloadConfiguration(pair.serverConfiguration));
		primaryQualityComplete = selectionIdentityMatches && selectedPair?.quality.status === "measured" && selectedPair.quality.overall.calls === 270 && selectedPair.cache.keyType === "q8_0" && selectedPair.cache.valueType === "f16" && aggregate.value.campaign.campaignId === manifest.value.campaignId && aggregate.value.campaign.corpusSha256 === manifest.value.corpus.sha256 && aggregate.value.campaign.decisionSchemaSha256 === manifest.value.decisionSchema.sha256 && aggregate.value.campaign.seed === manifest.value.seed && aggregate.value.campaign.postWarmupRequestLimitMs === manifest.value.postWarmupRequestLimitMs;
		if (!winnerSelected || !compatibilityPassed || !primaryQualityComplete) return usage("selection aggregate does not prove this pair won after passing compatibility and completing full primary quality");
	}
	if (phase.value === "turbo3") {
		const completionPath = parsed.values.get("--turbo4-completion");
		const turbo4ManifestPath = parsed.values.get("--turbo4-manifest");
		if (completionPath === undefined || turbo4ManifestPath === undefined) return usage("--turbo4-completion and --turbo4-manifest are required for turbo3");
		for (const [raw, label] of [[completionPath, "turbo4 completion"], [turbo4ManifestPath, "turbo4 manifest"]] as const) { const safe = validateSafeOperatorPath(raw, label); if (!safe.ok) return safe; }
		const turbo4Plan = await planCampaignPair({ manifestPath: turbo4ManifestPath, pairId: pairId.value });
		if (!turbo4Plan.ok) return { ok: false, error: { kind: "process", message: turbo4Plan.error.message } };
		if (turbo4Plan.value.pair.cache.keyType !== "q8_0" || turbo4Plan.value.pair.cache.valueType !== "turbo4") return usage("turbo4 manifest does not use q8_0/turbo4");
		const currentCompletion = await canonicalStageCompletion(turbo4Plan.value);
		if (!currentCompletion.ok) return currentCompletion;
		const bytes = await readBoundedCampaignFile(completionPath, MAX_EVIDENCE_BYTES, "turbo4 quality completion");
		if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
		let completion: unknown;
		try { completion = JSON.parse(bytes.value.toString("utf8")); } catch { return usage("turbo4 quality completion is not valid JSON"); }
		const canonicalCompletion = validateCanonicalStageCompletionEvidence(completion, currentCompletion.value);
		turbo4QualityComplete = canonicalCompletion.ok && isRecord(completion) && completion.pairId === pairId.value && completion.pairWorkloadIdentityDigest === pairWorkloadIdentityDigest(pair) && isRecord(completion.campaign) && completion.campaign.campaignId === manifest.value.campaignId && completion.campaign.corpusSha256 === manifest.value.corpus.sha256 && completion.campaign.decisionSchemaSha256 === manifest.value.decisionSchema.sha256 && completion.campaign.seed === manifest.value.seed && completion.campaign.postWarmupRequestLimitMs === manifest.value.postWarmupRequestLimitMs;
		if (!turbo4QualityComplete) return usage("turbo4 completion evidence does not prove this winner completed a full q8_0/turbo4 quality run");
	}
	const gate = evaluateWorkflowGate(plan.value, { requestedPhase: phase.value, compatibilityPassed, primaryQualityComplete, winnerSelected, turbo4QualityComplete });
	if (!gate.ok) return gate;
	if (pair.cache.keyType !== gate.value.cache.keyType || pair.cache.valueType !== gate.value.cache.valueType) return usage("manifest cache types do not match the gated workflow phase");
	if ((phase.value === "compatibility" && manifest.value.stage !== "compatibility") || (phase.value !== "compatibility" && manifest.value.stage !== "quality")) return usage("manifest stage does not match the gated workflow phase");
	const preflightBytes = await readBoundedCampaignFile(safePreflight.value, MAX_EVIDENCE_BYTES, "preflight evidence");
	if (!preflightBytes.ok) return { ok: false, error: { kind: "process", message: preflightBytes.error.message } };
	const preflightEvidenceByStage = pair.serverConfiguration.preflightEvidenceByStage;
	if (!isRecord(preflightEvidenceByStage) || preflightEvidenceByStage[manifest.value.stage] !== safePreflight.value) return usage("manifest preflightEvidenceByStage does not name the supplied absolute evidence path for this exact stage");
	let preflight: unknown;
	try { preflight = JSON.parse(preflightBytes.value.toString("utf8")); } catch { return usage("preflight evidence is not valid JSON"); }
	const pairRow = plan.value.matrix.find((row) => row.pairId === pairId.value);
	if (pairRow === undefined || pairRow.disposition === "skip") return usage("run-stage pair is not a runnable matrix row");
	const binary = pair.serverConfiguration.binary;
	const cliBinary = pair.serverConfiguration.cliBinary;
	const benchBinary = pair.serverConfiguration.benchBinary;
	const modelPath = pair.serverConfiguration.modelPath;
	const runtimeEvidencePath = pair.serverConfiguration.runtimeEvidence;
	const modelEvidencePath = pair.serverConfiguration.modelEvidence;
	const contextTokens = pair.serverConfiguration.contextTokens;
	if (![binary, cliBinary, benchBinary, modelPath, runtimeEvidencePath, modelEvidencePath].every((value) => typeof value === "string" && isAbsolute(value)) || !Number.isInteger(contextTokens) || Number(contextTokens) < 1_024) return usage("manifest server configuration lacks exact absolute binaries/evidence/model paths or context token limit");
	const boundIdentity = await validateBoundExecutionIdentity(plan.value, pair, {
		rowCandidateId: pairRow.candidateId,
		runtimeEvidencePath: runtimeEvidencePath as string,
		modelEvidencePath: modelEvidencePath as string,
		serverBinary: binary as string,
		cliBinary: cliBinary as string,
		benchBinary: benchBinary as string,
		modelPath: modelPath as string,
	});
	if (!boundIdentity.ok) return boundIdentity;
	const campaignPlanForIdentity = await planCampaignPair({ manifestPath, pairId: pairId.value });
	if (!campaignPlanForIdentity.ok) return { ok: false, error: { kind: "process", message: campaignPlanForIdentity.error.message } };
	const expectedPromptShapes = new Set(campaignPlanForIdentity.value.calls.map((call) => `${call.tripleId}|${call.arm}`)).size;
	const preflightRecord = isRecord(preflight) ? preflight : null;
	const preflightManifest = preflightRecord !== null && isRecord(preflightRecord.manifestIdentity) ? preflightRecord.manifestIdentity : null;
	const performance = preflightRecord !== null && isRecord(preflightRecord.performance) ? preflightRecord.performance : null;
	const promptDepth = preflightRecord !== null && isRecord(preflightRecord.productionPromptDepth) ? preflightRecord.productionPromptDepth : null;
	const maximumDepth = promptDepth?.maximum;
	const validPromptDepth = typeof maximumDepth === "number" && Number.isInteger(maximumDepth) && maximumDepth > 0 && maximumDepth + 512 <= Number(contextTokens) && Array.isArray(promptDepth?.prompts) && promptDepth.prompts.length === expectedPromptShapes && promptDepth.prompts.every((sample) => isRecord(sample) && typeof sample.promptId === "string" && typeof sample.arm === "string" && Number.isInteger(sample.inputTokens) && Number(sample.inputTokens) > 0 && Number(sample.inputTokens) <= maximumDepth) && Math.max(...promptDepth.prompts.map((sample) => Number((sample as Record<string, unknown>).inputTokens))) === maximumDepth;
	const expectedBenchmarks = [
		{ label: "production-pp", promptTokens: maximumDepth, generationTokens: 0, depthTokens: 0 },
		{ label: "pp512", promptTokens: 512, generationTokens: 0, depthTokens: 0 },
		{ label: "tg64-at-production-depth", promptTokens: 0, generationTokens: 64, depthTokens: maximumDepth },
	];
	const validBenchmarks = performance !== null && Array.isArray(performance.benchmarks) && performance.benchmarks.length === 3 && performance.benchmarks.every((benchmark, index) => {
		const expected = expectedBenchmarks[index];
		return expected !== undefined && isRecord(benchmark) && benchmark.label === expected.label && isRecord(benchmark.metrics) && benchmark.metrics.promptTokens === expected.promptTokens && benchmark.metrics.generationTokens === expected.generationTokens && benchmark.metrics.depthTokens === expected.depthTokens && benchmark.metrics.keyType === pair.cache.keyType && benchmark.metrics.valueType === pair.cache.valueType && typeof benchmark.metrics.tokensPerSecond === "number" && Number.isFinite(benchmark.metrics.tokensPerSecond) && benchmark.metrics.tokensPerSecond > 0 && typeof benchmark.metrics.standardDeviationTokensPerSecond === "number" && benchmark.metrics.standardDeviationTokensPerSecond >= 0 && Number.isInteger(benchmark.metrics.sampleCount) && Number(benchmark.metrics.sampleCount) > 0;
	});
	const validRam = performance !== null && Array.isArray(performance.ramKiB) && performance.ramKiB.length === 4 && performance.ramKiB.every((sample) => isRecord(sample) && (sample.request === "cold" || sample.request === "warm") && typeof sample.vmRssKiB === "number" && sample.vmRssKiB >= 0 && typeof sample.vmHwmKiB === "number" && sample.vmHwmKiB >= sample.vmRssKiB);
	const validVram = performance !== null && Array.isArray(performance.vramSamples) && performance.vramSamples.length > 0 && performance.vramSamples.every((sample) => isRecord(sample) && typeof sample.vramBytes === "number" && sample.vramBytes >= 0 && typeof sample.totalVramBytes === "number" && sample.totalVramBytes >= sample.vramBytes);
	const validServerLatencies = preflightRecord !== null && isRecord(preflightRecord.server) && typeof preflightRecord.server.coldRequestMs === "number" && preflightRecord.server.coldRequestMs >= 0 && Array.isArray(preflightRecord.server.warmRequestMs) && preflightRecord.server.warmRequestMs.length === 3 && preflightRecord.server.warmRequestMs.every((latency) => typeof latency === "number" && Number.isFinite(latency) && latency >= 0);
	if (preflightRecord === null || preflightRecord.formatVersion !== 2 || preflightRecord.kind !== "pair-preflight" || preflightRecord.pairId !== pairId.value || preflightRecord.endpoint !== pair.endpoint || !isRecord(preflightRecord.operation) || preflightRecord.operation.passed !== true || !isRecord(preflightRecord.server) || preflightRecord.server.passed !== true || performance?.passed !== true || preflightRecord.serverBinary !== binary || preflightRecord.modelPath !== modelPath || canonicalJson(preflightRecord.cache) !== canonicalJson(pair.cache) || canonicalJson(preflightRecord.executionIdentity) !== canonicalJson(boundIdentity.value) || preflightManifest?.campaignId !== manifest.value.campaignId || preflightManifest.stage !== manifest.value.stage || preflightManifest.corpusSha256 !== manifest.value.corpus.sha256 || preflightManifest.decisionSchemaSha256 !== manifest.value.decisionSchema.sha256 || preflightManifest.campaignPairIdentityDigest !== campaignPairIdentityDigest(campaignPlanForIdentity.value) || preflightManifest.plannedCalls !== campaignPlanForIdentity.value.calls.length || preflightManifest.distinctPromptShapes !== expectedPromptShapes || !validPromptDepth || !validServerLatencies || !validBenchmarks || !validRam || !validVram) {
		return usage("preflight evidence does not prove this exact pair endpoint/binary/model/cache passed operation, server, and performance checks");
	}
	const lifecyclePlan = planPairPreflight(plan.value, {
		pairId: pairId.value,
		modelPath: modelPath as string,
		cliBinary: cliBinary as string,
		serverBinary: binary as string,
		benchBinary: benchBinary as string,
		endpoint: pair.endpoint,
		contextTokens: Number(contextTokens),
		productionPromptDepth: 1,
		cache: pair.cache,
	});
	if (!lifecyclePlan.ok) return lifecyclePlan;
	for (const path of [runnerBin.value, runnerScript.value]) {
		if (!isAbsolute(path)) return usage("runner binary and script must be explicit absolute paths");
	}
	const server = startManagedProcess(lifecyclePlan.value.server, MAX_COMMAND_OUTPUT_BYTES);
	if (!server.ok) return server;
	const warmupEvidencePath = join(dirname(manifestPath), `.warmup-${pairId.value}-${process.pid}.json`);
	try {
		const health = await waitForHealth(pair.endpoint, server.value);
		if (!health.ok) return health;
		const campaignPlan = await planCampaignPair({ manifestPath, pairId: pairId.value });
		if (!campaignPlan.ok) return { ok: false, error: { kind: "process", message: campaignPlan.error.message } };
		const warmCall = campaignPlan.value.calls[0];
		if (warmCall === undefined) return usage("campaign plan has no warmup call");
		const prompt = buildCampaignMessages(warmCall.triple, warmCall.arm);
		const body = JSON.stringify({ model: pair.model.name, messages: prompt.messages, max_tokens: 512, temperature: warmCall.temperature, seed: warmCall.seed, json_schema: manifest.value.decisionSchema.value });
		const requestUrl = new URL("v1/chat/completions", pair.endpoint.endsWith("/") ? pair.endpoint : `${pair.endpoint}/`).href;
		const samples: Array<Readonly<{ valid: true; elapsedMs: number }>> = [];
		for (let index = 0; index < 2; index += 1) {
			const response = await fetchJson(requestUrl, { method: "POST", headers: { "content-type": "application/json" }, body }, PREFLIGHT_REQUEST_TIMEOUT_MS);
			if (!response.ok) return response;
			const validated = validateServerDecisionResponse(response.value.value);
			if (!validated.ok) return validated;
			samples.push({ valid: true, elapsedMs: response.value.elapsedMs });
		}
		await atomicWriteJson(warmupEvidencePath, {
			formatVersion: 1,
			kind: "campaign-warmup",
			campaignPairIdentityDigest: campaignPairIdentityDigest(campaignPlan.value),
			pairId: pairId.value,
			endpoint: pair.endpoint,
			createdAtUnixMs: Date.now(),
			cold: samples[0],
			warm: samples[1],
		});
		const command = { executable: runnerBin.value, args: [runnerScript.value, "--manifest", manifestPath, "--pair", pairId.value, "--warmup-evidence", warmupEvidencePath] } satisfies CommandSpec;
		return await runBoundedCommand(command, { timeoutMs: 86_400_000, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
	} finally {
		try { await unlink(warmupEvidencePath); } catch { /* Runner normally consumes this one-shot record. */ }
		try { await server.value.stop(); } catch { /* The primary runner result is preserved. */ }
	}
}

export async function main(args: readonly string[], io: CliIo = systemIo): Promise<number> {
	const parsed = parseArguments(args);
	if (!parsed.ok) { io.stderr(JSON.stringify(parsed.error)); return 2; }
	let result: OperatorResult<unknown>;
	try {
		if (parsed.value.command === "validate-plan") result = await loadPlanOption(parsed.value);
		else if (parsed.value.command === "build-runtime") result = await commandBuildRuntime(parsed.value, io);
		else if (parsed.value.command === "verify-runtime") result = await commandVerifyRuntime(parsed.value);
		else if (parsed.value.command === "verify-model") result = await commandVerifyModel(parsed.value);
		else if (parsed.value.command === "preflight") result = await commandPreflight(parsed.value, io);
		else if (parsed.value.command === "compatibility-gate") result = await commandCompatibilityGate(parsed.value);
		else if (parsed.value.command === "stage-completion") result = await commandStageCompletion(parsed.value);
		else if (parsed.value.command === "run-stage") result = await commandRunStage(parsed.value);
		else result = usage(`unknown operator command: ${parsed.value.command}`);
	} catch (error) {
		result = { ok: false, error: { kind: "process", message: `unexpected operator failure: ${(error as Error).message}` } };
	}
	if (!result.ok) {
		diag(io, "ERROR", "operator-failed", { kind: result.error.kind, message: result.error.message, details: result.error.details });
		return result.error.kind === "usage" ? 2 : 1;
	}
	io.stdout(JSON.stringify(result.value));
	return 0;
}

export function installOperatorSignalHandlers(io: CliIo = systemIo): () => void {
	let cleaning = false;
	const handlers = new Map<NodeJS.Signals, () => void>();
	for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
		const handler = (): void => {
			if (cleaning) return;
			cleaning = true;
			diag(io, "INFO", "signal-cleanup-start", { signal });
			terminateOwnedProcessGroups().then(() => {
				process.exitCode = exitCode;
				diag(io, "INFO", "signal-cleanup-complete", { signal });
			});
		};
		handlers.set(signal, handler);
		process.on(signal, handler);
	}
	return () => {
		for (const [signal, handler] of handlers) process.off(signal, handler);
	};
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const removeSignalHandlers = installOperatorSignalHandlers();
	main(process.argv.slice(2)).then(async (exitCode) => {
		removeSignalHandlers();
		await terminateOwnedProcessGroups();
		if (process.exitCode === undefined) process.exitCode = exitCode;
	});
}
