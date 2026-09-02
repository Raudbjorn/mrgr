#!/usr/bin/env tsx
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { buildCampaignMessages } from "./adjudicator-selection/prompts.js";
import { evaluateHardGates, HARD_GATE_FAILURE_KINDS, type HardGateFailureKind } from "./adjudicator-selection/gates.js";
import {
	buildRuntimeCommands,
	evaluateWorkflowGate,
	loadOperatorPlan,
	planPairPreflight,
	readGgufMetadata,
	runBoundedCommand,
	validateModelEvidence,
	validateRuntimeBuildEvidence,
	validateSourceCheckoutEvidence,
	type BuildBackend,
	type CommandSpec,
	type OperatorPlan,
	type OperatorResult,
	type WorkflowPhase,
} from "./adjudicator-selection/operator.js";
import { campaignRecordKey, loadCampaignManifest, planCampaignPair, readBoundedCampaignFile, validateCampaignCallRecord, CAMPAIGN_RECORDS_MAX_BYTES, type CampaignPair, type CampaignPlan } from "./adjudicator-selection/runner.js";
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

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.tmp-${process.pid}`;
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} catch (error) {
		try { await unlink(temporary); } catch { /* No temporary file exists. */ }
		throw error;
	}
}

async function loadPlanOption(parsed: ParsedArguments): Promise<OperatorResult<OperatorPlan>> {
	const planPath = required(parsed, "--plan");
	return planPath.ok ? loadOperatorPlan(resolve(planPath.value)) : planPath;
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
	if (!plan.ok) return plan;
	if (!source.ok) return source;
	if (!buildRoot.ok) return buildRoot;
	if (!backendRaw.ok) return backendRaw;
	if (!jobs.ok) return jobs;
	const backend = backendFromString(backendRaw.value);
	if (!backend.ok) return backend;
	const commands = buildRuntimeCommands(plan.value, { sourceRepository: resolve(source.value), buildRoot: resolve(buildRoot.value), backend: backend.value, jobs: jobs.value });
	if (!commands.ok) return commands;
	diag(io, "INFO", "source-check-start", { source: resolve(source.value) });
	const sourceIdentity = await sourceCheckoutEvidence(plan.value, resolve(source.value));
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
	const backend = backendFromString(backendRaw.value);
	if (!backend.ok) return backend;
	const sourceIdentity = await sourceCheckoutEvidence(plan.value, resolve(source.value));
	if (!sourceIdentity.ok) return sourceIdentity;
	const buildDirectory = resolve(buildDirectoryRaw.value);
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
	const identity = {
		formatVersion: 1,
		runtime: sourceIdentity.value,
		backend: backend.value,
		buildDirectory,
		cmakeCacheSha256: createHash("sha256").update(cache.value).digest("hex"),
		buildMetadata: JSON.parse(buildMetadata.value.toString("utf8")) as unknown,
		binaries,
		serverVersion: `${serverVersion.value.stdout}${serverVersion.value.stderr}`,
		linkedLibraries: libraries,
	};
	const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
	const evidencePath = join(resolve(evidenceDirectoryRaw.value), `runtime-${backend.value}.json`);
	await atomicWriteJson(evidencePath, { ...identity, identityDigest: digest });
	return { ok: true, value: { evidencePath, identityDigest: digest } };
}

async function sha256File(path: string): Promise<OperatorResult<string>> {
	let handle: Awaited<ReturnType<typeof open>>;
	try { handle = await open(path, "r"); } catch (error) { return usage(`could not open model: ${(error as Error).message}`); }
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile() || metadata.size < 1 || metadata.size > MAX_MODEL_BYTES) return usage(`model must be a regular file from 1 to ${MAX_MODEL_BYTES} bytes`);
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(8_388_608);
		let offset = 0;
		while (offset < metadata.size) {
			const next = await handle.read(buffer, 0, Math.min(buffer.length, metadata.size - offset), offset);
			if (next.bytesRead === 0) return usage("model changed or ended while hashing");
			hash.update(buffer.subarray(0, next.bytesRead));
			offset += next.bytesRead;
		}
		const after = await handle.stat();
		if (after.size !== metadata.size || after.mtimeMs !== metadata.mtimeMs) return usage("model changed while hashing");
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
	const serverConfiguration = Object.fromEntries(Object.entries(pair.serverConfiguration).filter(([key]) => key !== "preflightEvidence"));
	return createHash("sha256").update(canonicalJson({
		pairId: pair.pairId,
		endpoint: pair.endpoint,
		model: pair.model,
		runtime: pair.runtime,
		serverConfiguration,
	})).digest("hex");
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
	const model = resolve(modelRaw.value);
	const ggufBinary = resolve(ggufRaw.value);
	if (!isAbsolute(model) || !isAbsolute(ggufBinary) || ggufBinary.startsWith("/usr/")) return usage("model and isolated GGUF binary paths must be absolute and non-system");
	const actualSha = await sha256File(model);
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
	const record = {
		formatVersion: 1,
		candidateId: candidate.value,
		modelPath: model,
		sha256: actualSha.value,
		ggufQuant: checked.value.candidate.ggufQuant,
		ggufMetadata: metadata.value,
		ggufChecker: { executable: ggufBinary, stdout: checker.value.stdout, stderr: checker.value.stderr },
	};
	const evidencePath = join(resolve(evidenceDirectory.value), `model-${candidate.value}.json`);
	await atomicWriteJson(evidencePath, record);
	return { ok: true, value: { evidencePath, sha256: actualSha.value } };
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
		child.on("close", (code, signal) => resolveStopped({ code, signal }));
	});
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
	const contextTokens = integerOption(parsed, "--context-tokens", 1_024, 1_048_576);
	for (const result of [plan, manifestRaw, pairId, modelRaw, cliRaw, serverRaw, benchRaw, gpuStatsRaw, gpuDevice, evidenceDirectory, contextTokens]) if (!result.ok) return result;
	if (!plan.ok || !manifestRaw.ok || !pairId.ok || !modelRaw.ok || !cliRaw.ok || !serverRaw.ok || !benchRaw.ok || !gpuStatsRaw.ok || !gpuDevice.ok || !evidenceDirectory.ok || !contextTokens.ok) return usage("invalid preflight arguments");
	const manifestPath = resolve(manifestRaw.value);
	const campaignPlan = await planCampaignPair({ manifestPath, pairId: pairId.value });
	if (!campaignPlan.ok) return { ok: false, error: { kind: "process", message: campaignPlan.error.message } };
	const pairRow = plan.value.matrix.find((row) => row.pairId === pairId.value);
	if (pairRow === undefined || pairRow.disposition === "skip" || pairRow.endpoint !== campaignPlan.value.pair.endpoint) return usage("manifest pair is absent, skipped, or does not use the matrix endpoint");
	const provisional = planPairPreflight(plan.value, {
		pairId: pairId.value,
		modelPath: resolve(modelRaw.value),
		cliBinary: resolve(cliRaw.value),
		serverBinary: resolve(serverRaw.value),
		benchBinary: resolve(benchRaw.value),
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
	const gpuStats = startManagedProcess({ executable: resolve(gpuStatsRaw.value), args: ["-J", "-m", "-s", "250", "-n", "0", "-d", gpuDevice.value, "-o", "-"] }, MAX_COMMAND_OUTPUT_BYTES);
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
		const warmupBody = JSON.stringify({ model: campaignPlan.value.pair.model.name, messages: firstPrompt.messages, max_tokens: 16, temperature: 0, seed: firstCall.seed, json_schema: campaignPlan.value.manifest.decisionSchema.value });
		const requestUrl = new URL("v1/chat/completions", campaignPlan.value.pair.endpoint.endsWith("/") ? campaignPlan.value.pair.endpoint : `${campaignPlan.value.pair.endpoint}/`).href;
		const latencies: number[] = [];
		const memory: Array<Readonly<{ request: "cold" | "warm"; vmRssKiB: number; vmHwmKiB: number }>> = [];
		for (let index = 0; index < 4; index += 1) {
			const gpuStartupError = gpuStats.value.startupError();
			if (gpuStartupError !== null || gpuStats.value.child.exitCode !== null || gpuStats.value.child.signalCode !== null) return { ok: false, error: { kind: "process", message: gpuStartupError === null ? "GPU sampler exited before request measurements completed" : `could not start GPU sampler: ${gpuStartupError.message}` } };
			const request = await fetchJson(requestUrl, { method: "POST", headers: { "content-type": "application/json" }, body: warmupBody }, PREFLIGHT_REQUEST_TIMEOUT_MS);
			if (!request.ok) return request;
			latencies.push(request.value.elapsedMs);
			const snapshot = await ramSnapshot(server.value.child.pid!);
			if (!snapshot.ok) return snapshot;
			memory.push({ request: index === 0 ? "cold" : "warm", ...snapshot.value });
		}
		await server.value.stop();
		await gpuStats.value.stop();
		const vramSamples = Buffer.concat(gpuStats.value.stdout).toString("utf8");
		if (vramSamples.trim() === "") return { ok: false, error: { kind: "process", message: "GPU sampler produced no VRAM evidence" } };
		const finalPlan = planPairPreflight(plan.value, {
			pairId: pairId.value,
			modelPath: resolve(modelRaw.value),
			cliBinary: resolve(cliRaw.value),
			serverBinary: resolve(serverRaw.value),
			benchBinary: resolve(benchRaw.value),
			endpoint: campaignPlan.value.pair.endpoint,
			contextTokens: contextTokens.value,
			productionPromptDepth,
			cache: campaignPlan.value.pair.cache,
		});
		if (!finalPlan.ok) return finalPlan;
		const benchmarks: Array<Readonly<{ label: string; stdout: string; stderr: string }>> = [];
		for (const benchmark of finalPlan.value.benchmarks) {
			const measured = await runBoundedCommand(benchmark.command, { timeoutMs: PREFLIGHT_BENCH_TIMEOUT_MS, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
			if (!measured.ok) return measured;
			benchmarks.push({ label: benchmark.label, stdout: measured.value.stdout, stderr: measured.value.stderr });
		}
		const evidence = {
			formatVersion: 1,
			pairId: pairId.value,
			endpoint: campaignPlan.value.pair.endpoint,
			serverBinary: resolve(serverRaw.value),
			modelPath: resolve(modelRaw.value),
			cache: campaignPlan.value.pair.cache,
			operation: { passed: true, stdout: operation.value.stdout, stderr: operation.value.stderr },
			server: { passed: true, coldRequestMs: latencies[0], warmRequestMs: latencies.slice(1), log: Buffer.concat(server.value.stderr).toString("utf8") },
			productionPromptDepth: { maximum: productionPromptDepth, prompts: depths },
			performance: { passed: true, benchmarks, ramKiB: memory, vramSampler: vramSamples },
		};
		const evidencePath = join(resolve(evidenceDirectory.value), `preflight-${pairId.value}.json`);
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
	const campaignPlan = await planCampaignPair({ manifestPath: resolve(manifestRaw.value), pairId: pairId.value });
	if (!campaignPlan.ok) return { ok: false, error: { kind: "process", message: campaignPlan.error.message } };
	if (campaignPlan.value.manifest.stage !== "compatibility") return usage("compatibility-gate requires a compatibility manifest");
	const records = await loadCompletePairRecords(campaignPlan.value);
	if (!records.ok) return records;
	const failureCounts = Object.fromEntries(HARD_GATE_FAILURE_KINDS.map((kind) => [kind, 0])) as Record<HardGateFailureKind, number>;
	const postWarmupLatencyMs: number[] = [];
	for (const record of records.value) {
		if (record.timings.warm) postWarmupLatencyMs.push(record.timings.totalMs);
		const kind = record.failure?.kind;
		if (kind !== undefined && HARD_GATE_FAILURE_KINDS.includes(kind as HardGateFailureKind)) failureCounts[kind as HardGateFailureKind] += 1;
	}
	const hardGates = evaluateHardGates({ postWarmupLatencyMs, failureCounts, requestLimitMs: campaignPlan.value.manifest.postWarmupRequestLimitMs });
	const record = {
		formatVersion: 1,
		kind: "compatibility-gate",
		campaignId: campaignPlan.value.manifest.campaignId,
		pairId: pairId.value,
		pairIdentityDigest: pairIdentityDigest(campaignPlan.value.pair),
		pairWorkloadIdentityDigest: pairWorkloadIdentityDigest(campaignPlan.value.pair),
		calls: records.value.length,
		failureCounts,
		hardGates,
	};
	const output = resolve(outputRaw.value);
	await atomicWriteJson(output, record);
	return { ok: true, value: { evidencePath: output, passed: hardGates.passed, failures: hardGates.failures } };
}

async function commandStageCompletion(parsed: ParsedArguments): Promise<OperatorResult<unknown>> {
	const manifestRaw = required(parsed, "--manifest");
	const pairId = required(parsed, "--pair");
	const outputRaw = required(parsed, "--output");
	if (!manifestRaw.ok) return manifestRaw;
	if (!pairId.ok) return pairId;
	if (!outputRaw.ok) return outputRaw;
	const campaignPlan = await planCampaignPair({ manifestPath: resolve(manifestRaw.value), pairId: pairId.value });
	if (!campaignPlan.ok) return { ok: false, error: { kind: "process", message: campaignPlan.error.message } };
	if (campaignPlan.value.manifest.stage !== "quality") return usage("stage-completion requires a quality manifest");
	const records = await loadCompletePairRecords(campaignPlan.value);
	if (!records.ok) return records;
	const record = {
		formatVersion: 1,
		kind: "full-quality-completion",
		campaignId: campaignPlan.value.manifest.campaignId,
		pairId: pairId.value,
		pairIdentityDigest: pairIdentityDigest(campaignPlan.value.pair),
		pairWorkloadIdentityDigest: pairWorkloadIdentityDigest(campaignPlan.value.pair),
		cache: campaignPlan.value.pair.cache,
		calls: records.value.length,
		complete: true,
	};
	const output = resolve(outputRaw.value);
	await atomicWriteJson(output, record);
	return { ok: true, value: { evidencePath: output, calls: records.value.length } };
}

function phaseFromString(value: string): OperatorResult<WorkflowPhase> {
	return value === "compatibility" || value === "quality" || value === "turbo4" || value === "turbo3" ? { ok: true, value } : usage("--phase must be compatibility, quality, turbo4, or turbo3");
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
	const manifestPath = resolve(manifestRaw.value);
	const manifest = await loadCampaignManifest(manifestPath);
	if (!manifest.ok) return { ok: false, error: { kind: "process", message: manifest.error.message } };
	const pair = manifest.value.pairs.find((entry) => entry.pairId === pairId.value);
	if (pair === undefined) return usage(`unknown manifest pair: ${pairId.value}`);
	let compatibilityPassed = phase.value === "compatibility";
	let primaryQualityComplete = false;
	let winnerSelected = false;
	let turbo4QualityComplete = false;
	if (phase.value === "quality") {
		const gatePath = parsed.values.get("--compatibility-gate");
		if (gatePath === undefined) return usage("--compatibility-gate is required for quality");
		const bytes = await readBoundedCampaignFile(resolve(gatePath), MAX_EVIDENCE_BYTES, "compatibility gate evidence");
		if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
		let evidence: unknown;
		try { evidence = JSON.parse(bytes.value.toString("utf8")); } catch { return usage("compatibility gate evidence is not valid JSON"); }
		compatibilityPassed = typeof evidence === "object" && evidence !== null && (evidence as { kind?: unknown }).kind === "compatibility-gate" && (evidence as { pairId?: unknown }).pairId === pairId.value && (evidence as { pairIdentityDigest?: unknown }).pairIdentityDigest === pairIdentityDigest(pair) && (evidence as { hardGates?: { passed?: unknown } }).hardGates?.passed === true;
		if (!compatibilityPassed) return usage("compatibility gate evidence does not prove this exact pair passed all hard gates");
	}
	if (phase.value === "turbo4" || phase.value === "turbo3") {
		const aggregatePath = parsed.values.get("--selection-aggregate");
		if (aggregatePath === undefined) return usage("--selection-aggregate is required for TurboQuant");
		const bytes = await readBoundedCampaignFile(resolve(aggregatePath), MAX_EVIDENCE_BYTES, "selection aggregate");
		if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
		let aggregate: unknown;
		try { aggregate = JSON.parse(bytes.value.toString("utf8")); } catch { return usage("selection aggregate is not valid JSON"); }
		const selectedPair = typeof aggregate === "object" && aggregate !== null && Array.isArray((aggregate as { pairs?: unknown }).pairs)
			? ((aggregate as { pairs: unknown[] }).pairs.find((entry) => typeof entry === "object" && entry !== null && (entry as { pairId?: unknown }).pairId === pairId.value) as Record<string, unknown> | undefined)
			: undefined;
		winnerSelected = typeof aggregate === "object" && aggregate !== null && (aggregate as { selection?: { winnerPairId?: unknown } }).selection?.winnerPairId === pairId.value;
		compatibilityPassed = typeof selectedPair?.compatibility === "object" && selectedPair.compatibility !== null && (selectedPair.compatibility as { hardGates?: { passed?: unknown } }).hardGates?.passed === true;
		const selectedModel = selectedPair?.model as { name?: unknown; sha256?: unknown; ggufQuant?: unknown } | undefined;
		const selectedRuntime = selectedPair?.runtime as { repository?: unknown; commit?: unknown; build?: unknown; backend?: unknown } | undefined;
		const selectionIdentityMatches = selectedModel?.name === pair.model.name && selectedModel.sha256 === pair.model.sha256 && selectedModel.ggufQuant === pair.model.ggufQuant && selectedRuntime?.repository === pair.runtime.repository && selectedRuntime.commit === pair.runtime.commit && selectedRuntime.build === pair.runtime.build && selectedRuntime.backend === pair.runtime.backend;
		primaryQualityComplete = selectionIdentityMatches && typeof selectedPair?.quality === "object" && selectedPair.quality !== null && (selectedPair.quality as { status?: unknown }).status === "measured" && typeof selectedPair.cache === "object" && selectedPair.cache !== null && (selectedPair.cache as { keyType?: unknown }).keyType === "q8_0" && (selectedPair.cache as { valueType?: unknown }).valueType === "f16";
		if (!winnerSelected || !compatibilityPassed || !primaryQualityComplete) return usage("selection aggregate does not prove this pair won after passing compatibility and completing full primary quality");
	}
	if (phase.value === "turbo3") {
		const completionPath = parsed.values.get("--turbo4-completion");
		if (completionPath === undefined) return usage("--turbo4-completion is required for turbo3");
		const bytes = await readBoundedCampaignFile(resolve(completionPath), MAX_EVIDENCE_BYTES, "turbo4 quality completion");
		if (!bytes.ok) return { ok: false, error: { kind: "process", message: bytes.error.message } };
		let completion: unknown;
		try { completion = JSON.parse(bytes.value.toString("utf8")); } catch { return usage("turbo4 quality completion is not valid JSON"); }
		turbo4QualityComplete = typeof completion === "object" && completion !== null && (completion as { kind?: unknown }).kind === "full-quality-completion" && (completion as { pairId?: unknown }).pairId === pairId.value && (completion as { pairWorkloadIdentityDigest?: unknown }).pairWorkloadIdentityDigest === pairWorkloadIdentityDigest(pair) && (completion as { cache?: { keyType?: unknown; valueType?: unknown } }).cache?.keyType === "q8_0" && (completion as { cache?: { valueType?: unknown } }).cache?.valueType === "turbo4" && (completion as { complete?: unknown }).complete === true;
		if (!turbo4QualityComplete) return usage("turbo4 completion evidence does not prove this winner completed a full q8_0/turbo4 quality run");
	}
	const gate = evaluateWorkflowGate(plan.value, { requestedPhase: phase.value, compatibilityPassed, primaryQualityComplete, winnerSelected, turbo4QualityComplete });
	if (!gate.ok) return gate;
	if (pair.cache.keyType !== gate.value.cache.keyType || pair.cache.valueType !== gate.value.cache.valueType) return usage("manifest cache types do not match the gated workflow phase");
	if ((phase.value === "compatibility" && manifest.value.stage !== "compatibility") || (phase.value !== "compatibility" && manifest.value.stage !== "quality")) return usage("manifest stage does not match the gated workflow phase");
	const preflightBytes = await readBoundedCampaignFile(resolve(preflightRaw.value), MAX_EVIDENCE_BYTES, "preflight evidence");
	if (!preflightBytes.ok) return { ok: false, error: { kind: "process", message: preflightBytes.error.message } };
	if (pair.serverConfiguration.preflightEvidence !== resolve(preflightRaw.value)) return usage("manifest preflightEvidence does not name the supplied absolute evidence path");
	let preflight: unknown;
	try { preflight = JSON.parse(preflightBytes.value.toString("utf8")); } catch { return usage("preflight evidence is not valid JSON"); }
	if (typeof preflight !== "object" || preflight === null || (preflight as { pairId?: unknown }).pairId !== pairId.value || (preflight as { endpoint?: unknown }).endpoint !== pair.endpoint || (preflight as { operation?: { passed?: unknown } }).operation?.passed !== true || (preflight as { server?: { passed?: unknown } }).server?.passed !== true || (preflight as { performance?: { passed?: unknown } }).performance?.passed !== true || (preflight as { serverBinary?: unknown }).serverBinary !== pair.serverConfiguration.binary || (preflight as { modelPath?: unknown }).modelPath !== pair.serverConfiguration.modelPath || JSON.stringify((preflight as { cache?: unknown }).cache) !== JSON.stringify(pair.cache)) {
		return usage("preflight evidence does not prove this exact pair endpoint/binary/model/cache passed operation, server, and performance checks");
	}
	const binary = pair.serverConfiguration.binary;
	const modelPath = pair.serverConfiguration.modelPath;
	const contextTokens = pair.serverConfiguration.contextTokens;
	if (typeof binary !== "string" || typeof modelPath !== "string" || !Number.isInteger(contextTokens) || Number(contextTokens) < 1_024) return usage("manifest server configuration lacks an explicit binary, model path, or integer context token limit");
	const lifecyclePlan = planPairPreflight(plan.value, {
		pairId: pairId.value,
		modelPath,
		cliBinary: binary,
		serverBinary: binary,
		benchBinary: binary,
		endpoint: pair.endpoint,
		contextTokens: Number(contextTokens),
		productionPromptDepth: 1,
		cache: pair.cache,
	});
	if (!lifecyclePlan.ok) return lifecyclePlan;
	for (const path of [resolve(runnerBin.value), resolve(runnerScript.value)]) {
		if (!isAbsolute(path)) return usage("runner binary and script must be explicit absolute paths");
	}
	const command = { executable: resolve(runnerBin.value), args: [resolve(runnerScript.value), "--manifest", manifestPath, "--pair", pairId.value] } satisfies CommandSpec;
	const server = startManagedProcess(lifecyclePlan.value.server, MAX_COMMAND_OUTPUT_BYTES);
	if (!server.ok) return server;
	try {
		const health = await waitForHealth(pair.endpoint, server.value);
		if (!health.ok) return health;
		return await runBoundedCommand(command, { timeoutMs: 86_400_000, maximumOutputBytes: MAX_COMMAND_OUTPUT_BYTES });
	} finally {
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

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).then((exitCode) => { process.exitCode = exitCode; });
}
