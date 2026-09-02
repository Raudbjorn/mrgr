import { createHash, timingSafeEqual } from "node:crypto";
import { constants, existsSync, fsyncSync, fstatSync, ftruncateSync, openSync, readFileSync, readSync, unlinkSync, writeSync, closeSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { validateDecision } from "./decision.js";
import { decodeCommittedJsonl } from "./journal.js";
import { validateSafeMutationPath } from "./path-safety.js";
import { buildCampaignMessages, type CampaignTriple } from "./prompts.js";
import { normalizeResponse } from "./response.js";
import { parseSourceTags } from "./source-tags.js";
import { CAMPAIGN_ARMS, type CacheConfig, type CampaignArm, type CampaignCallRecord, type FailureKind, type ModelIdentity, type Result, type RuntimeIdentity, type TypedFailure } from "./types.js";

const SHA256 = /^[a-f0-9]{64}$/;
const GIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const PAIR_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const ARMS: readonly CampaignArm[] = CAMPAIGN_ARMS;
const MAX_RESPONSE_BYTES = 1_048_576;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
export const CAMPAIGN_MANIFEST_MAX_BYTES = 1_048_576;
export const CAMPAIGN_DECISION_SCHEMA_MAX_BYTES = 1_048_576;
export const CAMPAIGN_CORPUS_MAX_BYTES = 134_217_728;
export const CAMPAIGN_RECORDS_MAX_BYTES = 33_554_432;
export const CAMPAIGN_SERVER_CONFIGURATION_MAX_BYTES = 65_536;
const CAMPAIGN_RECORD_DYNAMIC_MAX_BYTES = 16_384;
export const CAMPAIGN_WARMUP_EVIDENCE_MAX_BYTES = 65_536;
export const PINNED_RUNTIME_REPOSITORY = "https://github.com/Raudbjorn/ggml-llama.cpp";
export const PINNED_RUNTIME_COMMIT = "ca41ef399ad791c53e17c5bccc92aa5663287bf4";
const CHECKED_IN_CAMPAIGN_PLAN_PATH = fileURLToPath(new URL("./campaign-plan.json", import.meta.url));
const CHECKED_IN_CAMPAIGN_PLAN_SHA256 = "483df37d669cd53074fce1d9cd0ddda4af16a6bc280f3466d56547de21623df7";
const FROZEN_TRIPLE_FILES = [
	{ repoId: "stedolan/jq", name: "triples-jq-diff3.jsonl", sha256: "fa7d989adf5fe357cea27f95d405e59560d2fc4bfe8dbc3ad0af6b6ae0438c9c" },
	{ repoId: "cli/cli", name: "triples-cli-diff3.jsonl", sha256: "deb3431c4f580d759ff4ada010adc7d73b41fb0bf818f8afa7fd543da5973ae6" },
	{ repoId: "redis/redis", name: "triples-redis-diff3.jsonl", sha256: "cc961def85d7c0ac46e097292c31b9f3ce7721e1fb1958a5901a2291b8cfafbb" },
] as const;
const EXACT_ALL_SKIPPED_MATRIX = [
	["incumbent-qwen3-coder-30b-a3b-sycl", "Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL", "sycl"],
	["incumbent-qwen3-coder-30b-a3b-vulkan", "Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL", "vulkan"],
	["incumbent-qwen3-coder-30b-a3b-openvino-stateless", "Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL", "openvino-stateless"],
	["gpt-oss-20b-sycl", "gpt-oss-20b", "sycl"],
	["gpt-oss-20b-vulkan", "gpt-oss-20b", "vulkan"],
	["gpt-oss-20b-openvino-stateless", "gpt-oss-20b", "openvino-stateless"],
	["gemma-4-12b-sycl", "bartowski/gemma-4-12B-it", "sycl"],
	["gemma-4-12b-vulkan", "bartowski/gemma-4-12B-it", "vulkan"],
	["gemma-4-12b-openvino-stateless", "bartowski/gemma-4-12B-it", "openvino-stateless"],
	["qwen3-14b-official-sycl", "Qwen/Qwen3-14B-GGUF", "sycl"],
	["qwen3-14b-official-vulkan", "Qwen/Qwen3-14B-GGUF", "vulkan"],
	["qwen3-14b-official-openvino-stateless", "Qwen/Qwen3-14B-GGUF", "openvino-stateless"],
] as const;
const SECRET_KEY = /(?:api[-_]?key|authorization|password|secret|(?:access|auth|bearer|id|refresh|session)[-_]?token|(?:^|[-_])token(?:$|[-_]))/i;
/** Exhaustive map: adding a Task 1 FailureKind requires an explicit resume policy. */
const FAILURE_KINDS: Readonly<Record<FailureKind, true>> = {
	startup: true,
	transport: true,
	timeout: true,
	http: true,
	"ambiguous-channel": true,
	schema: true,
	"fabricated-citation": true,
	"response-shape": true,
	statistics: true,
};
const RECORD_FAILURE_KINDS = new Set<FailureKind>(["transport", "timeout", "http", "ambiguous-channel", "schema", "fabricated-citation", "response-shape"]);

export interface CampaignPair {
	readonly pairId: string;
	readonly endpoint: string;
	readonly model: ModelIdentity;
	readonly runtime: RuntimeIdentity & { readonly dirty: boolean };
	readonly cache: CacheConfig;
	readonly serverConfiguration: Readonly<Record<string, unknown>>;
}

export interface CampaignSkippedPair {
	readonly pairId: string;
	readonly modelName: string;
	readonly backend: string;
	readonly reason: string;
}

export interface CampaignManifest {
	readonly campaignId: string;
	/** Stable campaign/destination label; not the execution date. */
	readonly artifactStamp: string;
	readonly execution: Readonly<{ date: string; timezone: string }>;
	readonly campaignPlan?: Readonly<{ path: string; sha256: string }>;
	readonly stage: "compatibility" | "quality";
	readonly corpus: Readonly<{ path: string; sha256: string }>;
	readonly decisionSchema: Readonly<{ path: string; sha256: string; value: unknown }>;
	readonly seed: number;
	readonly postWarmupRequestLimitMs: number;
	readonly incumbentPairId: string;
	readonly pairs: readonly CampaignPair[];
	/** Explicit unsupported/unavailable matrix rows; never executable. */
	readonly skippedPairs?: readonly CampaignSkippedPair[];
}

export interface PlannedCall {
	readonly tripleId: string;
	readonly arm: CampaignArm;
	readonly repeat: number;
	readonly temperature: number;
	readonly seed: number;
	readonly triple: CampaignTriple;
}

export interface CampaignPlan {
	readonly manifest: CampaignManifest;
	readonly pair: CampaignPair;
	readonly campaignDirectory: string;
	readonly calls: readonly PlannedCall[];
}

export interface RunCampaignPairOptions {
	readonly manifestPath: string;
	readonly pairId: string;
	readonly dryRun?: boolean;
	readonly allowNonLoopback?: boolean;
	readonly fetchImpl?: typeof fetch;
	/** Injectable only so lock recovery can be verified without host /proc state. */
	readonly processIdentityReader?: ProcessIdentityReader;
	/** One-shot operator evidence that the exact server/pair was warmed. */
	readonly warmupEvidencePath?: string;
	/** Test seams for proving complete append and durability behavior. */
	readonly recordWriteSync?: (fd: number, bytes: Uint8Array, offset: number, length: number) => number;
	readonly recordFsyncSync?: (fd: number) => void;
}

export interface CampaignRunSummary {
	readonly planned: number;
	readonly completed: number;
	readonly skipped: number;
	readonly recordPath: string;
}

interface LockOwner {
	readonly pid: number;
	readonly startTimeTicks: string;
}

/** The only safe outcomes when inspecting the owner of a PID lock. */
export type ProcessIdentity =
	| { readonly state: "absent" }
	| { readonly state: "present"; readonly startTimeTicks: string }
	| { readonly state: "unknown"; readonly message: string };

export type ProcessIdentityReader = (pid: number) => ProcessIdentity;

function failure(kind: TypedFailure["kind"], message: string, details?: Record<string, unknown>): Result<never> {
	return { ok: false, error: { kind, message, ...(details === undefined ? {} : { details }) } };
}

async function validateRunnerMutationPath(path: string, label: string): Promise<Result<string>> {
	const safe = await validateSafeMutationPath(path, label);
	return safe.ok ? safe : failure("startup", safe.message);
}

function resolveManifestPath(manifestPath: string, value: string): string {
	return isAbsolute(value) ? value : resolve(dirname(manifestPath), value);
}

function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function secretKeyPath(value: unknown, path = "$"): string | null {
	if (!isRecord(value) && !Array.isArray(value)) return null;
	for (const [key, child] of Object.entries(value)) {
		const childPath = Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`;
		if (SECRET_KEY.test(key)) return childPath;
		const nested = secretKeyPath(child, childPath);
		if (nested !== null) return nested;
	}
	return null;
}

function cloneJson<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	return JSON.stringify(value);
}

function isCampaignTriple(value: unknown): value is CampaignTriple {
	if (!isRecord(value)) return false;
	return ["triple_key", "repository_id", "merge_sha", "path", "category", "ours", "theirs"].every((key) => typeof value[key] === "string") &&
		GIT_SHA.test(value.merge_sha as string) &&
		(value.dependency_graph === undefined || (Array.isArray(value.dependency_graph) && value.dependency_graph.every((entry) => typeof entry === "string"))) &&
		(value.dependency_graph_status === undefined || value.dependency_graph_status === "derived" || value.dependency_graph_status === "unavailable") &&
		(value.preimage_ours === undefined || value.preimage_ours === null || typeof value.preimage_ours === "string") &&
		(value.preimage_theirs === undefined || value.preimage_theirs === null || typeof value.preimage_theirs === "string");
}

function mulberry32(seed: number): () => number {
	let state = seed;
	return () => {
		state |= 0; state = (state + 0x6D2B79F5) | 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) | 0;
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

function subsample<T>(items: readonly T[], count: number, seed: number): T[] {
	if (items.length <= count) return [...items];
	const random = mulberry32(seed);
	const shuffled = [...items];
	for (let index = shuffled.length - 1; index > 0; index -= 1) {
		const swap = Math.floor(random() * (index + 1));
		[shuffled[index], shuffled[swap]] = [shuffled[swap]!, shuffled[index]!];
	}
	return shuffled.slice(0, count);
}

function hashString(value: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function isSmallTriple(triple: CampaignTriple): boolean {
	const sample = `Repository: ${triple.repository_id}\nMerge: ${triple.merge_sha}\nPath: ${triple.path}\nTriple: ${triple.triple_key}\nCategory: ${triple.category}\n\n<<CONFLICT_HUNK>>\n<<<<<<< ours\n${triple.ours}=======\n${triple.theirs}>>>>>>>\n<<END_HUNK>>\n`;
	return sample.length <= 2400;
}

/** Exact deterministic stratified selection from evidence/h0/_h0_runner.ts. */
function sampleTriples(triples: readonly CampaignTriple[], count: number, seed: number): CampaignTriple[] {
	const byRepository = new Map<string, CampaignTriple[]>();
	for (const triple of triples.filter(isSmallTriple)) {
		const group = byRepository.get(triple.repository_id);
		if (group) group.push(triple);
		else byRepository.set(triple.repository_id, [triple]);
	}
	const repositories = Array.from(byRepository.keys()).sort();
	if (repositories.length === 0) return [];
	const baseQuota = Math.floor(count / repositories.length);
	const remainder = count - baseQuota * repositories.length;
	const quotas = new Map<string, number>(repositories.map((repository) => [repository, baseQuota]));
	const byPoolSizeDescending = [...repositories].sort((left, right) => {
		const difference = (byRepository.get(right)?.length ?? 0) - (byRepository.get(left)?.length ?? 0);
		return difference !== 0 ? difference : left.localeCompare(right);
	});
	for (let index = 0; index < remainder; index += 1) {
		const repository = byPoolSizeDescending[index % byPoolSizeDescending.length]!;
		quotas.set(repository, (quotas.get(repository) ?? 0) + 1);
	}
	const selected: CampaignTriple[] = [];
	for (const repository of repositories) {
		selected.push(...subsample(byRepository.get(repository) ?? [], quotas.get(repository) ?? 0, (seed + hashString(repository)) | 0));
	}
	return selected;
}

export function validateCampaignManifest(manifest: unknown, allowNonLoopback: boolean, allowAllSkipped = false): Result<CampaignManifest> {
	if (!isRecord(manifest)) return failure("startup", "manifest must be an object");
	const secretPath = secretKeyPath(manifest);
	if (secretPath !== null) return failure("startup", `manifest contains a secret-like key at ${secretPath}`);
	const value = manifest as Partial<CampaignManifest>;
	if (typeof value.campaignId !== "string" || value.campaignId.trim() === "") return failure("startup", "manifest campaignId is required");
	if (value.artifactStamp !== "2026-09-01") return failure("startup", "manifest artifactStamp must be the required 2026-09-01 campaign/destination label");
	if (!isRecord(value.execution) || value.execution.date !== "2026-09-02" || value.execution.timezone !== "Atlantic/Reykjavik") return failure("startup", "manifest execution boundary must be 2026-09-02 in Atlantic/Reykjavik");
	if (value.stage !== "compatibility" && value.stage !== "quality") return failure("startup", "manifest stage must be compatibility or quality");
	if (!isRecord(value.corpus) || typeof value.corpus.path !== "string" || !SHA256.test(value.corpus.sha256 ?? "")) return failure("startup", "manifest corpus path and lowercase sha256 are required");
	if (!isRecord(value.decisionSchema) || typeof value.decisionSchema.path !== "string" || !SHA256.test(value.decisionSchema.sha256 ?? "") || value.decisionSchema.value === undefined) return failure("startup", "manifest decisionSchema path, value, and lowercase sha256 are required");
	if (!Number.isInteger(value.seed) || !Number.isFinite(value.seed)) return failure("startup", "manifest seed must be an integer");
	if (typeof value.postWarmupRequestLimitMs !== "number" || !Number.isFinite(value.postWarmupRequestLimitMs) || value.postWarmupRequestLimitMs <= 0) return failure("startup", "manifest postWarmupRequestLimitMs must be positive");
	if (typeof value.incumbentPairId !== "string") return failure("startup", "manifest incumbentPairId is required");
	if (!Array.isArray(value.pairs) || (!allowAllSkipped && value.pairs.length === 0)) return failure("startup", "manifest pairs must be a non-empty array");
	const pairs: CampaignPair[] = [];
	const ids = new Set<string>();
	for (const pair of value.pairs) {
		if (!isRecord(pair) || typeof pair.pairId !== "string" || !PAIR_ID.test(pair.pairId) || ids.has(pair.pairId)) return failure("startup", "manifest pair ids must be unique safe identifiers");
		ids.add(pair.pairId);
		if (typeof pair.endpoint !== "string") return failure("startup", `pair ${pair.pairId} endpoint is required`);
		let endpoint: URL;
		try { endpoint = new URL(pair.endpoint); } catch { return failure("startup", `pair ${pair.pairId} endpoint is not a URL`); }
		if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username !== "" || endpoint.password !== "" || endpoint.search !== "" || endpoint.hash !== "") return failure("startup", `pair ${pair.pairId} endpoint must be a plain HTTP(S) URL`);
		if (!allowNonLoopback && endpoint.hostname !== "127.0.0.1" && endpoint.hostname !== "[::1]") return failure("startup", `pair ${pair.pairId} endpoint must be loopback unless explicitly opted in`);
		if (!isRecord(pair.model) || typeof pair.model.name !== "string" || pair.model.name === "" || !SHA256.test(typeof pair.model.sha256 === "string" ? pair.model.sha256 : "") || typeof pair.model.ggufQuant !== "string" || pair.model.ggufQuant === "" || !isRecord(pair.model.ggufMetadata)) return failure("startup", `pair ${pair.pairId} has incomplete model identity`);
		if (!isRecord(pair.runtime) || pair.runtime.repository !== PINNED_RUNTIME_REPOSITORY || pair.runtime.commit !== PINNED_RUNTIME_COMMIT || typeof pair.runtime.build !== "string" || pair.runtime.build === "" || typeof pair.runtime.backend !== "string" || pair.runtime.backend === "" || pair.runtime.dirty !== false) return failure("startup", `pair ${pair.pairId} has dirty, unpinned, or incomplete runtime identity`);
		if (!isRecord(pair.cache) || typeof pair.cache.keyType !== "string" || pair.cache.keyType === "" || typeof pair.cache.valueType !== "string" || pair.cache.valueType === "") return failure("startup", `pair ${pair.pairId} has incomplete cache identity`);
		if (!isRecord(pair.serverConfiguration)) return failure("startup", `pair ${pair.pairId} serverConfiguration must be an object`);
		if (Buffer.byteLength(canonicalJson(pair.serverConfiguration), "utf8") > CAMPAIGN_SERVER_CONFIGURATION_MAX_BYTES) return failure("startup", `pair ${pair.pairId} serverConfiguration exceeds the ${CAMPAIGN_SERVER_CONFIGURATION_MAX_BYTES} byte canonical limit`);
		pairs.push({
			pairId: pair.pairId,
			endpoint: pair.endpoint,
			model: {
				name: pair.model.name,
				sha256: pair.model.sha256 as string,
				ggufQuant: pair.model.ggufQuant,
				ggufMetadata: cloneJson(pair.model.ggufMetadata),
			},
			runtime: {
				repository: pair.runtime.repository,
				commit: pair.runtime.commit,
				build: pair.runtime.build,
				backend: pair.runtime.backend,
				dirty: false,
			},
			cache: { keyType: pair.cache.keyType, valueType: pair.cache.valueType },
			serverConfiguration: cloneJson(pair.serverConfiguration),
		});
	}
	const runnablePairIds = new Set(ids);
	const skippedPairs: CampaignSkippedPair[] = [];
	if (value.skippedPairs !== undefined) {
		if (!Array.isArray(value.skippedPairs)) return failure("startup", "manifest skippedPairs must be an array");
		for (const skipped of value.skippedPairs) {
			if (!isRecord(skipped) || !exactKeys(skipped, ["pairId", "modelName", "backend", "reason"]) || typeof skipped.pairId !== "string" || !PAIR_ID.test(skipped.pairId) || ids.has(skipped.pairId) || typeof skipped.modelName !== "string" || skipped.modelName.trim() === "" || typeof skipped.backend !== "string" || skipped.backend.trim() === "" || typeof skipped.reason !== "string" || skipped.reason.trim() === "") {
				return failure("startup", "manifest skipped pairs must have unique safe ids, model/backend identity, and a reason");
			}
			ids.add(skipped.pairId);
			skippedPairs.push({ pairId: skipped.pairId, modelName: skipped.modelName, backend: skipped.backend, reason: skipped.reason });
		}
	}
	if (pairs.length === 0 && skippedPairs.length === 0) return failure("startup", "an all-skipped aggregation manifest must contain explicit skippedPairs");
	if (pairs.length === 0 && (!isRecord(value.campaignPlan) || typeof value.campaignPlan.path !== "string" || !SHA256.test(typeof value.campaignPlan.sha256 === "string" ? value.campaignPlan.sha256 : ""))) return failure("startup", "an all-skipped aggregation manifest must bind a campaign plan path and SHA-256");
	if (pairs.length === 0) {
		if (skippedPairs.length !== EXACT_ALL_SKIPPED_MATRIX.length) return failure("startup", "all-skipped aggregation must contain the exact ordered twelve-cell matrix");
		for (const [index, expected] of EXACT_ALL_SKIPPED_MATRIX.entries()) {
			const skipped = skippedPairs[index];
			if (skipped === undefined || skipped.pairId !== expected[0] || skipped.modelName !== expected[1] || skipped.backend !== expected[2]) return failure("startup", `all-skipped aggregation matrix row ${index + 1} does not match the checked-in campaign plan`);
		}
	}
	if ((pairs.length > 0 && !runnablePairIds.has(value.incumbentPairId)) || (pairs.length === 0 && !ids.has(value.incumbentPairId))) return failure("startup", "manifest incumbentPairId must identify a runnable pair, except in an explicitly all-skipped aggregation manifest");
	return {
		ok: true,
		value: {
			campaignId: value.campaignId,
			artifactStamp: value.artifactStamp,
			execution: { date: value.execution.date as string, timezone: value.execution.timezone as string },
			...(value.campaignPlan === undefined ? {} : { campaignPlan: { path: value.campaignPlan.path, sha256: value.campaignPlan.sha256 } }),
			stage: value.stage,
			corpus: { path: value.corpus.path, sha256: value.corpus.sha256 },
			decisionSchema: { path: value.decisionSchema.path, sha256: value.decisionSchema.sha256, value: cloneJson(value.decisionSchema.value) },
			seed: value.seed as number,
			postWarmupRequestLimitMs: value.postWarmupRequestLimitMs,
			incumbentPairId: value.incumbentPairId,
			pairs,
			...(value.skippedPairs === undefined ? {} : { skippedPairs }),
		},
	};
}

/** Reads at most the declared cap plus one sentinel byte, even if the file changes while open. */
export async function readBoundedCampaignFile(path: string, maximumBytes: number, label: string, noFollow = false): Promise<Result<Buffer>> {
	let handle: Awaited<ReturnType<typeof open>>;
	try { handle = await open(path, noFollow ? constants.O_RDONLY | NO_FOLLOW : "r"); } catch (error) { return failure("startup", `could not read ${label}: ${(error as Error).message}`, { path }); }
	let result: Result<Buffer>;
	try {
		const metadata = await handle.stat();
		if (!metadata.isFile()) result = failure("startup", `${label} is not a regular file: ${path}`);
		else if (metadata.size > maximumBytes) result = failure("startup", `${label} exceeds ${maximumBytes} byte limit: ${path}`);
		else {
			const bytes = Buffer.alloc(metadata.size + 1);
			let offset = 0;
			while (offset < bytes.length) {
				const next = await handle.read(bytes, offset, bytes.length - offset, offset);
				if (next.bytesRead === 0) break;
				offset += next.bytesRead;
			}
			result = offset > metadata.size
				? failure("startup", `${label} changed while being read within its ${maximumBytes} byte limit: ${path}`)
				: { ok: true, value: bytes.subarray(0, offset) };
		}
	} catch (error) {
		result = failure("startup", `could not read ${label}: ${(error as Error).message}`, { path });
	}
	try { await handle.close(); } catch (error) { return failure("startup", `could not close ${label}: ${(error as Error).message}`, { path }); }
	return result;
}

export async function loadCampaignManifest(manifestPath: string, allowNonLoopback = false, allowAllSkipped = false): Promise<Result<CampaignManifest>> {
	const bytes = await readBoundedCampaignFile(manifestPath, CAMPAIGN_MANIFEST_MAX_BYTES, "manifest");
	if (!bytes.ok) return bytes;
	let parsed: unknown;
	try { parsed = JSON.parse(bytes.value.toString("utf8")); } catch (error) { return failure("startup", `could not read manifest: ${(error as Error).message}`); }
	const validated = validateCampaignManifest(parsed, allowNonLoopback, allowAllSkipped);
	if (!validated.ok || validated.value.pairs.length > 0) return validated;
	const descriptor = validated.value.campaignPlan!;
	const planPath = resolveManifestPath(manifestPath, descriptor.path);
	if (planPath !== CHECKED_IN_CAMPAIGN_PLAN_PATH || descriptor.sha256 !== CHECKED_IN_CAMPAIGN_PLAN_SHA256) return failure("startup", "all-skipped aggregation must bind the exact checked-in campaign plan path and SHA-256");
	const planBytes = await readBoundedCampaignFile(planPath, CAMPAIGN_MANIFEST_MAX_BYTES, "checked-in campaign plan");
	if (!planBytes.ok) return planBytes;
	if (sha256(planBytes.value) !== descriptor.sha256) return failure("startup", "checked-in campaign plan SHA-256 does not match the all-skipped manifest");
	return validated;
}

async function loadPlan(options: Pick<RunCampaignPairOptions, "manifestPath" | "pairId" | "allowNonLoopback">): Promise<Result<CampaignPlan>> {
	const validated = await loadCampaignManifest(options.manifestPath, options.allowNonLoopback === true);
	if (!validated.ok) return validated;
	const manifest = validated.value;
	const pair = manifest.pairs.find((candidate) => candidate.pairId === options.pairId);
	if (!pair) return failure("startup", `unknown pair id: ${options.pairId}`);
	const corpusRead = await readBoundedCampaignFile(resolveManifestPath(options.manifestPath, manifest.corpus.path), CAMPAIGN_CORPUS_MAX_BYTES, "corpus");
	if (!corpusRead.ok) return corpusRead;
	const schemaRead = await readBoundedCampaignFile(resolveManifestPath(options.manifestPath, manifest.decisionSchema.path), CAMPAIGN_DECISION_SCHEMA_MAX_BYTES, "decision schema");
	if (!schemaRead.ok) return schemaRead;
	const corpusBytes = corpusRead.value;
	const schemaBytes = schemaRead.value;
	if (sha256(corpusBytes) !== manifest.corpus.sha256) return failure("startup", "corpus SHA-256 does not match manifest");
	if (sha256(schemaBytes) !== manifest.decisionSchema.sha256) return failure("startup", "decision schema SHA-256 does not match manifest");
	let schemaFromFile: unknown;
	try { schemaFromFile = JSON.parse(schemaBytes.toString("utf8")); } catch { return failure("startup", "decision schema is not valid JSON"); }
	if (JSON.stringify(schemaFromFile) !== JSON.stringify(manifest.decisionSchema.value)) return failure("startup", "decision schema value does not match manifest");
	const triples = await loadCampaignTriples(resolveManifestPath(options.manifestPath, manifest.corpus.path), corpusBytes);
	if (!triples.ok) return triples;
	const tripleCount = manifest.stage === "compatibility" ? 6 : 30;
	const sampled = sampleTriples(triples.value, tripleCount, manifest.seed);
	if (sampled.length !== tripleCount) return failure("startup", `campaign needs ${tripleCount} triples but corpus has ${triples.value.length}`);
	const repeats = manifest.stage === "compatibility" ? [{ repeat: 1, temperature: 0 }] : [{ repeat: 1, temperature: 0 }, { repeat: 2, temperature: 0.5 }, { repeat: 3, temperature: 0.9 }];
	const calls: PlannedCall[] = [];
	for (const triple of sampled) for (const arm of ARMS) for (const repeat of repeats) calls.push({ tripleId: triple.triple_key, arm, ...repeat, seed: manifest.seed + repeat.repeat, triple });
	const plannedKeys = new Set<string>();
	for (const call of calls) {
		const key = `${call.tripleId}|${call.arm}|${call.repeat}`;
		if (plannedKeys.has(key)) return failure("startup", "planned workload has duplicate record key", { key });
		plannedKeys.add(key);
	}
	const plan = { manifest, pair, campaignDirectory: dirname(resolve(options.manifestPath)), calls } satisfies CampaignPlan;
	const projectedBytes = calls.reduce((total, call) => total + projectedRecordBytes(plan, call), 0);
	if (projectedBytes > CAMPAIGN_RECORDS_MAX_BYTES) return failure("startup", `projected pair journal is ${projectedBytes} bytes and exceeds the ${CAMPAIGN_RECORDS_MAX_BYTES} byte limit`);
	return { ok: true, value: plan };
}

function parseTripleJsonl(bytes: Buffer, label: string): Result<CampaignTriple[]> {
	const triples: CampaignTriple[] = [];
	for (const [lineNumber, line] of bytes.toString("utf8").split("\n").entries()) {
		if (line === "") continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (!isCampaignTriple(parsed)) return failure("startup", `${label} line ${lineNumber + 1} is not a campaign triple`);
			triples.push(parsed);
		} catch { return failure("startup", `${label} line ${lineNumber + 1} is not valid JSON`); }
	}
	return { ok: true, value: triples };
}

async function loadCampaignTriples(corpusPath: string, corpusBytes: Buffer): Promise<Result<CampaignTriple[]>> {
	let index: unknown;
	try { index = JSON.parse(corpusBytes.toString("utf8")); } catch { return parseTripleJsonl(corpusBytes, "corpus"); }
	if (!isRecord(index) || !Array.isArray(index.repos) || !Number.isInteger(index.triples_total)) return parseTripleJsonl(corpusBytes, "corpus");
	if (index.repos.length !== FROZEN_TRIPLE_FILES.length) return failure("startup", "frozen corpus index does not contain the exact three repositories");
	const triples: CampaignTriple[] = [];
	let totalBytes = 0;
	for (const [position, descriptor] of FROZEN_TRIPLE_FILES.entries()) {
		const repo = index.repos[position];
		if (!isRecord(repo) || repo.repo_id !== descriptor.repoId || !Number.isInteger(repo.triples_total) || !Array.isArray(repo.triple_keys) || !repo.triple_keys.every((key) => typeof key === "string")) return failure("startup", `frozen corpus repository ${position + 1} has an invalid identity`);
		const path = join(dirname(corpusPath), descriptor.name);
		const read = await readBoundedCampaignFile(path, CAMPAIGN_CORPUS_MAX_BYTES, descriptor.name, true);
		if (!read.ok) return read;
		totalBytes += read.value.byteLength;
		if (totalBytes > CAMPAIGN_CORPUS_MAX_BYTES) return failure("startup", `frozen triple files exceed ${CAMPAIGN_CORPUS_MAX_BYTES} aggregate bytes`);
		if (sha256(read.value) !== descriptor.sha256) return failure("startup", `${descriptor.name} SHA-256 does not match the reviewed frozen input`);
		const parsed = parseTripleJsonl(read.value, descriptor.name);
		if (!parsed.ok) return parsed;
		const actualKeys = parsed.value.map((triple) => triple.triple_key).sort();
		const expectedKeys = [...repo.triple_keys].sort();
		if (parsed.value.length !== repo.triples_total || canonicalJson(actualKeys) !== canonicalJson(expectedKeys)) return failure("startup", `${descriptor.name} does not match the frozen corpus index keys and count`);
		triples.push(...parsed.value);
	}
	if (triples.length !== index.triples_total) return failure("startup", "frozen triple total does not match the corpus index");
	return { ok: true, value: triples };
}

export async function planCampaignPair(options: Pick<RunCampaignPairOptions, "manifestPath" | "pairId" | "allowNonLoopback">): Promise<Result<CampaignPlan>> {
	return loadPlan(options);
}

export function campaignRecordKey(value: Pick<PlannedCall, "tripleId" | "arm" | "repeat">): string {
	return `${value.tripleId}|${value.arm}|${value.repeat}`;
}

function recordRuntime(pair: CampaignPair): RuntimeIdentity {
	return { repository: pair.runtime.repository, commit: pair.runtime.commit, build: pair.runtime.build, backend: pair.runtime.backend };
}

export function campaignIdentityDigest(plan: CampaignPlan, call: PlannedCall): string {
	return sha256(canonicalJson({
		campaign: {
			campaignId: plan.manifest.campaignId,
			artifactStamp: plan.manifest.artifactStamp,
			execution: plan.manifest.execution,
			...(plan.manifest.campaignPlan === undefined ? {} : { campaignPlan: plan.manifest.campaignPlan }),
			stage: plan.manifest.stage,
			seed: plan.manifest.seed,
			postWarmupRequestLimitMs: plan.manifest.postWarmupRequestLimitMs,
			corpus: { path: plan.manifest.corpus.path, sha256: plan.manifest.corpus.sha256 },
			decisionSchema: { path: plan.manifest.decisionSchema.path, sha256: plan.manifest.decisionSchema.sha256 },
			...(plan.manifest.skippedPairs === undefined ? {} : { skippedPairs: plan.manifest.skippedPairs }),
		},
		pair: {
			pairId: plan.pair.pairId,
			endpoint: plan.pair.endpoint,
			model: plan.pair.model,
			runtime: recordRuntime(plan.pair),
			cache: plan.pair.cache,
			serverConfiguration: plan.pair.serverConfiguration,
		},
		call: { tripleId: call.tripleId, arm: call.arm, repeat: call.repeat, temperature: call.temperature, seed: call.seed },
	}));
}

export function campaignPairIdentityDigest(plan: CampaignPlan): string {
	return sha256(canonicalJson({
		campaign: {
			campaignId: plan.manifest.campaignId,
			artifactStamp: plan.manifest.artifactStamp,
			execution: plan.manifest.execution,
			...(plan.manifest.campaignPlan === undefined ? {} : { campaignPlan: plan.manifest.campaignPlan }),
			stage: plan.manifest.stage,
			seed: plan.manifest.seed,
			postWarmupRequestLimitMs: plan.manifest.postWarmupRequestLimitMs,
			corpus: plan.manifest.corpus,
			decisionSchema: { path: plan.manifest.decisionSchema.path, sha256: plan.manifest.decisionSchema.sha256 },
			...(plan.manifest.skippedPairs === undefined ? {} : { skippedPairs: plan.manifest.skippedPairs }),
		},
		pair: plan.pair,
		calls: plan.calls.map((call) => ({ tripleId: call.tripleId, arm: call.arm, repeat: call.repeat, temperature: call.temperature, seed: call.seed })),
	}));
}

function projectedRecordBytes(plan: CampaignPlan, call: PlannedCall): number {
	const staticRecord = {
		campaignId: plan.manifest.campaignId,
		pairId: plan.pair.pairId,
		identityDigest: campaignIdentityDigest(plan, call),
		model: plan.pair.model,
		runtime: recordRuntime(plan.pair),
		cache: plan.pair.cache,
		serverConfiguration: plan.pair.serverConfiguration,
		promptId: `${call.tripleId}|${call.arm}`,
		tripleId: call.tripleId,
		arm: call.arm,
		repeat: call.repeat,
		temperature: call.temperature,
		seed: call.seed,
	};
	return Buffer.byteLength(JSON.stringify(staticRecord), "utf8") + CAMPAIGN_RECORD_DYNAMIC_MAX_BYTES;
}

interface WarmupEvidence {
	readonly formatVersion: 2;
	readonly kind: "campaign-warmup";
	readonly campaignPairIdentityDigest: string;
	readonly capabilitySha256: string;
	readonly pairId: string;
	readonly endpoint: string;
	readonly createdAtUnixMs: number;
	readonly cold: Readonly<{ valid: true; elapsedMs: number }>;
	readonly warm: Readonly<{ valid: true; elapsedMs: number }>;
}

async function consumeWarmupEvidence(path: string, plan: CampaignPlan): Promise<Result<true>> {
	const capability = process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY;
	delete process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY;
	if (capability === undefined || capability.length < 32 || capability.length > 256) return failure("startup", "a transient operator warmup capability is required");
	if (!isAbsolute(path)) return failure("startup", "warmup evidence path must be absolute");
	const safeRead = await validateRunnerMutationPath(path, "warmup evidence");
	if (!safeRead.ok) return safeRead;
	const bytes = await readBoundedCampaignFile(safeRead.value, CAMPAIGN_WARMUP_EVIDENCE_MAX_BYTES, "warmup evidence", true);
	if (!bytes.ok) return bytes;
	let value: unknown;
	try { value = JSON.parse(bytes.value.toString("utf8")); } catch { return failure("startup", "warmup evidence is not valid JSON"); }
	if (!isRecord(value) || !exactKeys(value, ["formatVersion", "kind", "campaignPairIdentityDigest", "capabilitySha256", "pairId", "endpoint", "createdAtUnixMs", "cold", "warm"]) || value.formatVersion !== 2 || value.kind !== "campaign-warmup" || value.campaignPairIdentityDigest !== campaignPairIdentityDigest(plan) || value.pairId !== plan.pair.pairId || value.endpoint !== plan.pair.endpoint || !Number.isInteger(value.createdAtUnixMs) || typeof value.capabilitySha256 !== "string" || !SHA256.test(value.capabilitySha256)) return failure("startup", "warmup evidence does not identify the exact current campaign pair and capability");
	const suppliedDigest = createHash("sha256").update(capability).digest();
	const recordedDigest = Buffer.from(value.capabilitySha256, "hex");
	if (recordedDigest.byteLength !== suppliedDigest.byteLength || !timingSafeEqual(recordedDigest, suppliedDigest)) return failure("startup", "transient warmup capability does not match the operator evidence");
	const now = Date.now();
	if (Number(value.createdAtUnixMs) > now + 5_000 || now - Number(value.createdAtUnixMs) > 300_000) return failure("startup", "warmup evidence is stale or future-dated");
	for (const [label, sample] of [["cold", value.cold], ["warm", value.warm]] as const) {
		if (!isRecord(sample) || !exactKeys(sample, ["valid", "elapsedMs"]) || sample.valid !== true || typeof sample.elapsedMs !== "number" || !Number.isFinite(sample.elapsedMs) || sample.elapsedMs < 0) return failure("startup", `warmup evidence has an invalid ${label} request`);
	}
	const safeEvidence = await validateRunnerMutationPath(path, "warmup evidence");
	if (!safeEvidence.ok) return safeEvidence;
	try { unlinkSync(safeEvidence.value); } catch (error) { return failure("startup", `could not consume one-shot warmup evidence: ${(error as Error).message}`); }
	return { ok: true, value: true };
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const actual = Object.keys(value).sort();
	return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

function isFailureKind(value: unknown): value is FailureKind {
	return typeof value === "string" && Object.prototype.hasOwnProperty.call(FAILURE_KINDS, value);
}

function isFailure(value: unknown): value is TypedFailure {
	if (!isRecord(value) || !isFailureKind(value.kind) || typeof value.message !== "string" || value.message.trim() === "") return false;
	if (value.kind === "fabricated-citation") {
		return exactKeys(value, ["kind", "message", "details"]) && isRecord(value.details) && exactKeys(value.details, ["fabricated"]) && Array.isArray(value.details.fabricated) && value.details.fabricated.length > 0 && value.details.fabricated.every((identifier) => typeof identifier === "string" && identifier !== "");
	}
	return exactKeys(value, ["kind", "message"]);
}

export function validateCampaignCallRecord(value: unknown, plan: CampaignPlan, call: PlannedCall): Result<CampaignCallRecord> {
	if (!isRecord(value) || !exactKeys(value, ["campaignId", "pairId", "identityDigest", "model", "runtime", "cache", "serverConfiguration", "promptId", "tripleId", "arm", "repeat", "temperature", "seed", "timings", "tokens", "decision", "citations", "schemaValid", "answerSourceChannel", "failure"])) return failure("startup", "existing record has an incomplete or unexpected shape");
	if (value.identityDigest !== campaignIdentityDigest(plan, call)) return failure("startup", "record identity digest does not match current call");
	if (value.campaignId !== plan.manifest.campaignId || value.pairId !== plan.pair.pairId || value.tripleId !== call.tripleId || value.arm !== call.arm || value.repeat !== call.repeat || value.temperature !== call.temperature || value.seed !== call.seed || value.promptId !== `${call.tripleId}|${call.arm}`) return failure("startup", "existing record conditions do not match current call");
	if (canonicalJson(value.model) !== canonicalJson(plan.pair.model) || canonicalJson(value.runtime) !== canonicalJson(recordRuntime(plan.pair)) || canonicalJson(value.cache) !== canonicalJson(plan.pair.cache) || canonicalJson(value.serverConfiguration) !== canonicalJson(plan.pair.serverConfiguration)) return failure("startup", "existing record identity does not match current pair");
	if (!isRecord(value.timings)) return failure("startup", "existing record has invalid timings");
	const timingKeys = Object.keys(value.timings);
	if (!timingKeys.includes("totalMs") || !timingKeys.includes("warm") || timingKeys.some((key) => !["totalMs", "promptMs", "generationMs", "warm"].includes(key)) ||
		typeof value.timings.totalMs !== "number" || !Number.isFinite(value.timings.totalMs) || value.timings.totalMs < 0 || typeof value.timings.warm !== "boolean" ||
		(value.timings.promptMs !== undefined && (typeof value.timings.promptMs !== "number" || !Number.isFinite(value.timings.promptMs) || value.timings.promptMs < 0)) ||
		(value.timings.generationMs !== undefined && (typeof value.timings.generationMs !== "number" || !Number.isFinite(value.timings.generationMs) || value.timings.generationMs < 0))) return failure("startup", "existing record has invalid timings");
	if (!isRecord(value.tokens) || !exactKeys(value.tokens, ["input", "output"]) || typeof value.tokens.input !== "number" || !Number.isFinite(value.tokens.input) || value.tokens.input < 0 || typeof value.tokens.output !== "number" || !Number.isFinite(value.tokens.output) || value.tokens.output < 0) return failure("startup", "existing record has invalid tokens");
	if (!Array.isArray(value.citations) || !value.citations.every((citation) => typeof citation === "string") || typeof value.schemaValid !== "boolean" || (value.answerSourceChannel !== null && value.answerSourceChannel !== "content" && value.answerSourceChannel !== "reasoning_content") || (value.failure !== null && !isFailure(value.failure))) return failure("startup", "existing record has invalid response fields");
	const decision = value.decision === null ? null : validateDecision(value.decision);
	if (decision !== null && !decision.ok) return failure("startup", "existing record has invalid decision");
	if (decision !== null && canonicalJson(value.citations) !== canonicalJson(parseSourceTags(decision.value.reason))) return failure("startup", "existing record citations do not match its decision reason");
	const fabricated = decision === null ? [] : value.citations.filter((citation) => !buildCampaignMessages(call.triple, call.arm).exposedIds.includes(citation));
	if (value.failure === null) {
		if (decision === null || !value.schemaValid || value.answerSourceChannel === null) return failure("startup", "existing record has inconsistent decision schema validity");
		if (fabricated.length > 0) return failure("startup", "existing record success cites identifiers not exposed to its planned prompt");
		return { ok: true, value: value as unknown as CampaignCallRecord };
	}
	if (!RECORD_FAILURE_KINDS.has(value.failure.kind)) return failure("startup", "existing record has an unsupported runner failure kind");
	if (value.failure.kind === "fabricated-citation") {
		if (decision === null || !value.schemaValid || value.answerSourceChannel === null) return failure("startup", "existing record has inconsistent fabricated-citation state");
		if (fabricated.length === 0 || canonicalJson(fabricated) !== canonicalJson(value.failure.details?.fabricated)) return failure("startup", "existing record fabricated-citation details do not match citations");
		return { ok: true, value: value as unknown as CampaignCallRecord };
	}
	if (decision !== null || value.schemaValid || value.citations.length !== 0) return failure("startup", "existing record has inconsistent failure decision state");
	const channelAllowed = value.failure.kind === "schema" && value.answerSourceChannel === "content";
	if (value.answerSourceChannel !== null && !channelAllowed) return failure("startup", "existing record has inconsistent failure response channel");
	return { ok: true, value: value as unknown as CampaignCallRecord };
}

async function readExistingKeys(recordPath: string, plan: CampaignPlan, sync: (fd: number) => void): Promise<Result<Set<string>>> {
	const safeRecord = await validateRunnerMutationPath(recordPath, "campaign record");
	if (!safeRecord.ok) return safeRecord;
	if (!existsSync(safeRecord.value)) return { ok: true, value: new Set() };
	const keys = new Set<string>();
	const calls = new Map(plan.calls.map((call) => [campaignRecordKey(call), call]));
	let fd: number;
	try { fd = openSync(safeRecord.value, constants.O_RDWR | NO_FOLLOW); }
	catch (error) { return failure("startup", `could not open pair records safely: ${(error as Error).message}`); }
	let bytes: Buffer;
	try {
		const metadata = fstatSync(fd);
		if (!metadata.isFile()) return failure("startup", "pair records is not a regular file");
		if (metadata.size > CAMPAIGN_RECORDS_MAX_BYTES) return failure("startup", `pair records exceeds ${CAMPAIGN_RECORDS_MAX_BYTES} byte limit`);
		bytes = Buffer.alloc(metadata.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (count === 0) break;
			offset += count;
		}
		if (offset !== metadata.size || fstatSync(fd).size !== metadata.size) return failure("startup", "pair records changed while being read under its pair lock");
		let decoded = decodeCommittedJsonl(bytes);
		if (!decoded.ok && decoded.error.kind === "incomplete-tail") {
			ftruncateSync(fd, decoded.error.committedByteLength);
			sync(fd);
			fsyncParentDirectory(safeRecord.value);
			bytes = bytes.subarray(0, decoded.error.committedByteLength);
			decoded = decodeCommittedJsonl(bytes);
		}
		if (!decoded.ok) return failure("startup", `pair records ${decoded.error.message}`);
		for (const entry of decoded.records) {
			const record = entry.value as Partial<CampaignCallRecord>;
			if (typeof record.tripleId !== "string" || !ARMS.includes(record.arm as CampaignArm) || typeof record.repeat !== "number" || !Number.isInteger(record.repeat)) return failure("startup", `record line ${entry.lineNumber} does not have a valid record key`);
			const key = campaignRecordKey({ tripleId: record.tripleId, arm: record.arm as CampaignArm, repeat: record.repeat });
			const call = calls.get(key);
			if (call === undefined) return failure("startup", `existing record key is not in this pair workload: ${key}`);
			if (keys.has(key)) return failure("startup", `duplicate record key in existing JSONL: ${key}`);
			const valid = validateCampaignCallRecord(record, plan, call);
			if (!valid.ok) return valid;
			keys.add(key);
		}
	} catch (error) { return failure("startup", `could not read existing pair records: ${(error as Error).message}`); }
	finally { closeSync(fd); }
	return { ok: true, value: keys };
}

function fsyncParentDirectory(path: string): void {
	let directoryFd: number | null = null;
	try {
		directoryFd = openSync(dirname(path), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NO_FOLLOW);
		if (!fstatSync(directoryFd).isDirectory()) throw new Error("campaign records parent is not a directory");
		fsyncSync(directoryFd);
	} finally {
		if (directoryFd !== null) closeSync(directoryFd);
	}
}

async function appendJsonl(recordPath: string, record: CampaignCallRecord, maximumRecordBytes: number, write: (fd: number, bytes: Uint8Array, offset: number, length: number) => number, sync: (fd: number) => void): Promise<Result<true>> {
	const safeRecord = await validateRunnerMutationPath(recordPath, "campaign record");
	if (!safeRecord.ok) return safeRecord;
	let fd: number;
	try { fd = openSync(safeRecord.value, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | NO_FOLLOW, 0o600); }
	catch (error) { return failure("startup", `could not open campaign record safely: ${(error as Error).message}`); }
	try {
		if (!fstatSync(fd).isFile()) return failure("startup", "campaign record must be a regular file");
		const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
		if (bytes.byteLength > maximumRecordBytes) return failure("startup", `campaign record exceeds its ${maximumRecordBytes} byte projected limit`);
		const currentSize = fstatSync(fd).size;
		if (currentSize + bytes.byteLength > CAMPAIGN_RECORDS_MAX_BYTES) return failure("startup", `campaign record append would exceed ${CAMPAIGN_RECORDS_MAX_BYTES} byte pair limit`);
		let offset = 0;
		while (offset < bytes.byteLength) {
			const count = write(fd, bytes, offset, bytes.byteLength - offset);
			if (!Number.isInteger(count) || count <= 0 || count > bytes.byteLength - offset) throw new Error("record writer did not make bounded forward progress");
			offset += count;
		}
		sync(fd);
		fsyncParentDirectory(safeRecord.value);
		return { ok: true, value: true };
	} catch (error) {
		return failure("startup", `could not append campaign record: ${(error as Error).message}`);
	} finally { closeSync(fd); }
}

function readProcessIdentity(pid: number): ProcessIdentity {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const closingParen = stat.lastIndexOf(")");
		if (closingParen === -1) return { state: "unknown", message: "process stat did not contain a command terminator" };
		const startTimeTicks = stat.slice(closingParen + 1).trim().split(/\s+/)[19];
		if (startTimeTicks === undefined || !/^\d+$/.test(startTimeTicks)) return { state: "unknown", message: "process stat did not contain valid start ticks" };
		return { state: "present", startTimeTicks };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
		return { state: "unknown", message: `could not read process identity: ${(error as Error).message}` };
	}
}

function lockOwnerFromFile(lockPath: string): LockOwner | null {
	let fd: number | null = null;
	try {
		fd = openSync(lockPath, constants.O_RDONLY | NO_FOLLOW);
		if (!fstatSync(fd).isFile()) return null;
		const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!isRecord(value) || !exactKeys(value, ["pid", "startTimeTicks"]) || typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0 || typeof value.startTimeTicks !== "string" || !/^\d+$/.test(value.startTimeTicks)) return null;
		return { pid: value.pid, startTimeTicks: value.startTimeTicks };
	} catch { return null; }
	finally { if (fd !== null) closeSync(fd); }
}

async function acquireLock(lockPath: string, processIdentityReader: ProcessIdentityReader): Promise<Result<number>> {
	const self = processIdentityReader(process.pid);
	if (self.state !== "present") return failure("startup", "could not determine process start identity for campaign lock");
	const owner: LockOwner = { pid: process.pid, startTimeTicks: self.startTimeTicks };
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const safeLock = await validateRunnerMutationPath(lockPath, "campaign lock");
		if (!safeLock.ok) return safeLock;
		try {
			const fd = openSync(safeLock.value, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW, 0o600);
			try { writeSync(fd, JSON.stringify(owner) + "\n", undefined, "utf8"); }
			catch (error) {
				closeSync(fd);
				const safeCleanup = await validateRunnerMutationPath(lockPath, "campaign lock cleanup");
				if (safeCleanup.ok) unlinkSync(safeCleanup.value);
				return failure("startup", `could not write campaign lock: ${(error as Error).message}`);
			}
			return { ok: true, value: fd };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return failure("startup", `could not acquire campaign lock: ${(error as Error).message}`);
			const safeExistingLock = await validateRunnerMutationPath(lockPath, "existing campaign lock");
			if (!safeExistingLock.ok) return safeExistingLock;
			const recorded = lockOwnerFromFile(lockPath);
			if (recorded === null) return failure("startup", "campaign lock has invalid ownership metadata; refusing to steal it");
			const observed = processIdentityReader(recorded.pid);
			if (observed.state === "present" && observed.startTimeTicks === recorded.startTimeTicks) return failure("startup", `campaign pair is already locked by live pid ${recorded.pid}`);
			if (observed.state === "unknown") return failure("startup", "campaign lock owner identity is unknown; refusing to steal it");
			const safeConfirmedLock = await validateRunnerMutationPath(lockPath, "existing campaign lock");
			if (!safeConfirmedLock.ok) return safeConfirmedLock;
			const confirmed = lockOwnerFromFile(safeConfirmedLock.value);
			if (confirmed === null || confirmed.pid !== recorded.pid || confirmed.startTimeTicks !== recorded.startTimeTicks) return failure("startup", "campaign lock changed during stale-lock recovery; refusing to steal it");
			const safeStaleLock = await validateRunnerMutationPath(lockPath, "stale campaign lock");
			if (!safeStaleLock.ok) return safeStaleLock;
			try { unlinkSync(safeStaleLock.value); } catch (unlinkError) { return failure("startup", `could not remove proven-stale campaign lock: ${(unlinkError as Error).message}`); }
		}
	}
	return failure("startup", "campaign lock could not be acquired after stale-lock recovery");
}

async function boundedText(response: Response, signal: AbortSignal): Promise<Result<string>> {
	if (response.body === null) return { ok: true, value: "" };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	const cancel = (): void => { void reader.cancel().catch(() => undefined); };
	signal.addEventListener("abort", cancel, { once: true });
	try {
		for (;;) {
			if (signal.aborted) return failure("timeout", "request timed out while consuming response body");
			const next = await reader.read();
			if (next.done) break;
			length += next.value.byteLength;
			if (length > MAX_RESPONSE_BYTES) { await reader.cancel(); return failure("response-shape", "response body exceeded 1048576 byte limit"); }
			chunks.push(next.value);
		}
	} catch (error) {
		if (signal.aborted) return failure("timeout", "request timed out while consuming response body");
		return failure("response-shape", `could not consume response body: ${(error as Error).message}`);
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
	const merged = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
	return { ok: true, value: new TextDecoder().decode(merged) };
}

async function executeCall(plan: CampaignPlan, call: PlannedCall, fetchImpl: typeof fetch, warm: boolean): Promise<CampaignCallRecord> {
	const started = Date.now();
	const prompt = buildCampaignMessages(call.triple, call.arm);
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), plan.manifest.postWarmupRequestLimitMs);
	const base = plan.pair.endpoint.endsWith("/") ? plan.pair.endpoint : `${plan.pair.endpoint}/`;
	let raw: import("./types.js").RawResponse;
	let input = 0;
	let output = 0;
	try {
		const response = await fetchImpl(new URL("v1/chat/completions", base), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: plan.pair.model.name, messages: prompt.messages, max_tokens: 512, temperature: call.temperature, seed: call.seed, json_schema: plan.manifest.decisionSchema.value }),
			signal: controller.signal,
		});
		const text = await boundedText(response, controller.signal);
		if (!text.ok) raw = { transportFailure: text.error };
		else if (!response.ok) raw = { transportFailure: { kind: "http", message: `HTTP ${response.status}` } };
		else {
				try {
					const body = JSON.parse(text.value) as { choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }>; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
					const message = body.choices?.[0]?.message;
					input = typeof body.usage?.prompt_tokens === "number" ? body.usage.prompt_tokens : 0;
					output = typeof body.usage?.completion_tokens === "number" ? body.usage.completion_tokens : 0;
					raw = { message };
				} catch { raw = { transportFailure: { kind: "response-shape", message: "HTTP success body was not JSON" } }; }
		}
	} catch (error) {
		raw = { transportFailure: { kind: controller.signal.aborted ? "timeout" : "transport", message: controller.signal.aborted ? `request exceeded ${plan.manifest.postWarmupRequestLimitMs}ms` : (error as Error).message } };
	} finally { clearTimeout(timeout); }
	const normalized = normalizeResponse(raw);
	let decision: CampaignCallRecord["decision"] = null;
	let citations: string[] = [];
	let schemaValid = false;
	let answerSourceChannel: CampaignCallRecord["answerSourceChannel"] = null;
	let callFailure: TypedFailure | null = null;
	if (!normalized.ok) callFailure = normalized.error;
	else {
		answerSourceChannel = normalized.value.channel;
		let parsed: unknown;
		try { parsed = JSON.parse(normalized.value.text); } catch { callFailure = { kind: "schema", message: "selected response channel was not one decision JSON object" }; }
		if (callFailure === null) {
			const validated = validateDecision(parsed);
			if (!validated.ok) callFailure = validated.error;
			else {
				decision = validated.value;
				schemaValid = true;
				citations = parseSourceTags(decision.reason);
				const fabricated = citations.filter((citation) => !prompt.exposedIds.includes(citation));
				if (fabricated.length > 0) callFailure = { kind: "fabricated-citation", message: "response cited identifiers not exposed to this prompt", details: { fabricated } };
			}
		}
	}
	if (callFailure !== null && callFailure.message.length > 4_096) callFailure = { ...callFailure, message: `${callFailure.message.slice(0, 4_080)} [truncated]` };
	return {
		campaignId: plan.manifest.campaignId, pairId: plan.pair.pairId, identityDigest: campaignIdentityDigest(plan, call), model: plan.pair.model, runtime: recordRuntime(plan.pair), cache: plan.pair.cache, serverConfiguration: plan.pair.serverConfiguration,
		promptId: `${call.tripleId}|${call.arm}`, tripleId: call.tripleId, arm: call.arm, repeat: call.repeat, temperature: call.temperature, seed: call.seed,
		timings: { totalMs: Date.now() - started, warm }, tokens: { input, output }, decision, citations, schemaValid, answerSourceChannel, failure: callFailure,
	};
}

export async function runCampaignPair(options: RunCampaignPairOptions): Promise<Result<CampaignRunSummary>> {
	const planned = await loadPlan(options);
	if (!planned.ok) return planned;
	const plan = planned.value;
	const recordPath = join(plan.campaignDirectory, "records", `${plan.pair.pairId}.jsonl`);
	if (options.dryRun === true) return { ok: true, value: { planned: plan.calls.length, completed: 0, skipped: 0, recordPath } };
	const recordsDirectory = dirname(recordPath);
	const safeRecordsDirectory = await validateRunnerMutationPath(recordsDirectory, "campaign records directory");
	if (!safeRecordsDirectory.ok) return safeRecordsDirectory;
	try { await mkdir(safeRecordsDirectory.value, { recursive: true }); } catch (error) { return failure("startup", `could not create campaign records directory: ${(error as Error).message}`); }
	const safeRecord = await validateRunnerMutationPath(recordPath, "campaign record");
	if (!safeRecord.ok) return safeRecord;
	const lockPath = `${recordPath}.lock`;
	const lock = await acquireLock(lockPath, options.processIdentityReader ?? readProcessIdentity);
	if (!lock.ok) return lock;
	try {
		const recordWrite = options.recordWriteSync ?? ((fd: number, bytes: Uint8Array, offset: number, length: number): number => writeSync(fd, bytes, offset, length));
		const recordSync = options.recordFsyncSync ?? fsyncSync;
		const existing = await readExistingKeys(recordPath, plan, recordSync);
		if (!existing.ok) return existing;
		const plannedKeys = new Set(plan.calls.map(campaignRecordKey));
		for (const key of existing.value) {
			if (!plannedKeys.has(key)) return failure("startup", `existing record key is not in this pair workload: ${key}`);
		}
		let completed = 0;
		let skipped = 0;
		let warm = false;
		if (options.warmupEvidencePath !== undefined) {
			const evidence = await consumeWarmupEvidence(options.warmupEvidencePath, plan);
			if (!evidence.ok) return evidence;
			warm = true;
		}
		const fetchImpl = options.fetchImpl ?? fetch;
		for (const call of plan.calls) {
			if (existing.value.has(campaignRecordKey(call))) { skipped += 1; continue; }
			const record = await executeCall(plan, call, fetchImpl, warm);
			const appended = await appendJsonl(recordPath, record, projectedRecordBytes(plan, call), recordWrite, recordSync);
			if (!appended.ok) return appended;
			completed += 1;
		}
		return { ok: true, value: { planned: plan.calls.length, completed, skipped, recordPath } };
	} finally {
		try { closeSync(lock.value); } catch { /* Lock cleanup is best effort after the operation's result is fixed. */ }
		const safeLockCleanup = await validateRunnerMutationPath(lockPath, "campaign lock cleanup");
		if (safeLockCleanup.ok) {
			try { unlinkSync(safeLockCleanup.value); } catch { /* A stale lock remains explicit rather than silently allowing a second writer. */ }
		}
	}
}
