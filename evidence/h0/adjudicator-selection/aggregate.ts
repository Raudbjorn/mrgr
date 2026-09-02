import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
	CAMPAIGN_ARMS,
	HARD_GATE_FAILURE_KINDS,
	buildCampaignMessages,
	evaluateHardGates,
	holmAdjust,
	pairedExactMcNemar,
	parseSourceTags,
	planCampaignPair,
	selectWinner,
	summarizePercentiles,
	validateDecision,
	type CampaignArm,
	type CampaignCallRecord,
	type CampaignManifest,
	type CampaignPair,
	type CampaignPlan,
	type HardGateEvaluation,
	type HardGateFailureKind,
	type McNemarResult,
	type PercentileSummary,
	type Result,
	type SelectionCandidate,
} from "./index.js";

const MANIFEST_MAX_BYTES = 1_048_576;
const CORPUS_MAX_BYTES = 134_217_728;
const RECORDS_MAX_BYTES = 33_554_432;
const SELECTION_ALPHA = 0.05;
const SHA256 = /^[a-f0-9]{64}$/;
const RECORD_KEYS = [
	"campaignId", "pairId", "identityDigest", "model", "runtime", "cache", "serverConfiguration",
	"promptId", "tripleId", "arm", "repeat", "temperature", "seed", "timings", "tokens",
	"decision", "citations", "schemaValid", "answerSourceChannel", "failure",
] as const;

interface CorpusResolution {
	readonly triple_key: string;
	readonly ours: string;
	readonly theirs: string;
	readonly resolution: string;
}

export interface OutcomeCounts {
	readonly calls: number;
	readonly correct: number;
	readonly wrong: number;
	readonly halt: number;
	readonly failed: number;
	readonly schemaInvalid: number;
	readonly fabricatedCitation: number;
}

export interface CompatibilityMeasured {
	readonly status: "measured";
	readonly calls: number;
	readonly failureCounts: Readonly<Record<HardGateFailureKind, number>>;
	readonly warmLatencyMs: PercentileSummary;
	readonly hardGates: HardGateEvaluation;
}

export interface QualityMeasured {
	readonly status: "measured";
	readonly overall: OutcomeCounts;
	readonly arms: Readonly<Record<CampaignArm, OutcomeCounts>>;
	readonly warmLatencyMs: PercentileSummary;
}

export interface UnexecutedStage {
	readonly status: "unexecuted";
	readonly reason: string;
}

export interface PairAggregate {
	readonly pairId: string;
	readonly model: CampaignPair["model"];
	readonly runtime: Omit<CampaignPair["runtime"], "dirty">;
	readonly cache: CampaignPair["cache"];
	readonly serverConfiguration: CampaignPair["serverConfiguration"];
	readonly compatibility: CompatibilityMeasured;
	readonly quality: QualityMeasured | UnexecutedStage;
}

export interface ArmPairedComparison extends McNemarResult {
	readonly arm: CampaignArm;
}

export interface ChallengerComparison {
	readonly challengerPairId: string;
	readonly overall: McNemarResult;
	readonly arms: readonly ArmPairedComparison[];
	readonly holmAdjustedPValue: number | null;
	readonly holmRank: number | null;
}

export interface CampaignAggregate {
	readonly formatVersion: 1;
	readonly campaign: Readonly<{
		campaignId: string;
		incumbentPairId: string;
		corpusSha256: string;
		decisionSchemaSha256: string;
		seed: number;
		postWarmupRequestLimitMs: number;
	}>;
	readonly pairs: readonly PairAggregate[];
	readonly comparisons: readonly ChallengerComparison[];
	readonly selection: Readonly<{
		alpha: number;
		winnerPairId: string;
		rejections: readonly { readonly pairId: string; readonly reasons: readonly string[] }[];
		unexecutedPairIds: readonly string[];
	}>;
	readonly stableHashSha256: string;
}

export interface AggregateCampaignOptions {
	readonly campaignRoot: string;
}

interface LoadedStagePair {
	readonly plan: CampaignPlan;
	readonly records: readonly CampaignCallRecord[];
	readonly correctByKey: ReadonlyMap<string, boolean>;
}

interface LoadedStage {
	readonly manifest: CampaignManifest;
	readonly pairs: ReadonlyMap<string, LoadedStagePair>;
	readonly resolutions: ReadonlyMap<string, CorpusResolution>;
}

function failure(message: string, details?: Readonly<Record<string, unknown>>): Result<never> {
	return { ok: false, error: { kind: "startup", message, ...(details === undefined ? {} : { details }) } };
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnits(left: string, right: string): number {
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index += 1) {
		const difference = left.charCodeAt(index) - right.charCodeAt(index);
		if (difference !== 0) return difference;
	}
	return left.length - right.length;
}

function canonicalValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalValue);
	if (!isObject(value)) return value;
	return Object.fromEntries(Object.keys(value).sort(compareCodeUnits).map((key) => [key, canonicalValue(value[key])]));
}

function canonicalJson(value: unknown, pretty = false): string {
	return JSON.stringify(canonicalValue(value), null, pretty ? 2 : undefined);
}

function equalJson(left: unknown, right: unknown): boolean {
	return canonicalJson(left) === canonicalJson(right);
}

function runtimeIdentity(pair: CampaignPair): Omit<CampaignPair["runtime"], "dirty"> {
	return {
		repository: pair.runtime.repository,
		commit: pair.runtime.commit,
		build: pair.runtime.build,
		backend: pair.runtime.backend,
	};
}

async function readBounded(path: string, maximumBytes: number, label: string): Promise<Result<string>> {
	try {
		const metadata = await stat(path);
		if (!metadata.isFile()) return failure(`${label} is not a regular file: ${path}`);
		if (metadata.size > maximumBytes) return failure(`${label} exceeds ${maximumBytes} bytes: ${path}`);
		return { ok: true, value: await readFile(path, "utf8") };
	} catch (error) {
		return failure(`could not read ${label}: ${(error as Error).message}`, { path });
	}
}

function resolveManifestInput(manifestPath: string, inputPath: string): string {
	return resolve(dirname(manifestPath), inputPath);
}

async function loadManifestBounded(manifestPath: string): Promise<Result<CampaignManifest>> {
	const text = await readBounded(manifestPath, MANIFEST_MAX_BYTES, "campaign manifest");
	if (!text.ok) return text;
	try {
		const parsed: unknown = JSON.parse(text.value);
		if (!isObject(parsed) || !isObject(parsed.corpus) || typeof parsed.corpus.path !== "string") {
			return failure(`campaign manifest has no corpus path: ${manifestPath}`);
		}
		const corpusPath = resolveManifestInput(manifestPath, parsed.corpus.path);
		const corpusMetadata = await stat(corpusPath);
		if (!corpusMetadata.isFile() || corpusMetadata.size > CORPUS_MAX_BYTES) {
			return failure(`campaign corpus is not a bounded regular file: ${corpusPath}`);
		}
		return { ok: true, value: parsed as unknown as CampaignManifest };
	} catch (error) {
		return failure(`campaign manifest is not valid JSON: ${(error as Error).message}`, { manifestPath });
	}
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const actual = Object.keys(value).sort(compareCodeUnits);
	const sortedExpected = [...expected].sort(compareCodeUnits);
	return actual.length === sortedExpected.length && actual.every((key, index) => key === sortedExpected[index]);
}

function recordKey(record: Pick<CampaignCallRecord, "tripleId" | "arm" | "repeat">): string {
	return `${record.tripleId}|${record.arm}|${record.repeat}`;
}

function validateFailure(value: unknown): boolean {
	if (!isObject(value) || typeof value.kind !== "string" || typeof value.message !== "string" || value.message === "") return false;
	return ["transport", "timeout", "http", "ambiguous-channel", "schema", "fabricated-citation", "response-shape"].includes(value.kind);
}

function validateRecord(value: unknown, plan: CampaignPlan, callIndex: ReadonlyMap<string, CampaignPlan["calls"][number]>): Result<CampaignCallRecord> {
	if (!isObject(value) || !exactKeys(value, RECORD_KEYS)) return failure("record has an incomplete or unexpected shape");
	if (typeof value.tripleId !== "string" || !CAMPAIGN_ARMS.includes(value.arm as CampaignArm) || !Number.isInteger(value.repeat)) {
		return failure("record has an invalid pairing key");
	}
	const key = recordKey(value as unknown as CampaignCallRecord);
	const call = callIndex.get(key);
	if (call === undefined) return failure(`record key is not in the planned workload: ${key}`);
	if (value.campaignId !== plan.manifest.campaignId || value.pairId !== plan.pair.pairId || value.promptId !== `${call.tripleId}|${call.arm}` ||
		value.tripleId !== call.tripleId || value.arm !== call.arm || value.repeat !== call.repeat || value.temperature !== call.temperature || value.seed !== call.seed) {
		return failure(`record has mixed identity or conditions: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	if (typeof value.identityDigest !== "string" || !SHA256.test(value.identityDigest) ||
		!equalJson(value.model, plan.pair.model) || !equalJson(value.runtime, runtimeIdentity(plan.pair)) ||
		!equalJson(value.cache, plan.pair.cache) || !equalJson(value.serverConfiguration, plan.pair.serverConfiguration)) {
		return failure(`record has mixed identity or conditions: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	if (!isObject(value.timings) || typeof value.timings.totalMs !== "number" || !Number.isFinite(value.timings.totalMs) || value.timings.totalMs < 0 || typeof value.timings.warm !== "boolean" ||
		(value.timings.promptMs !== undefined && (typeof value.timings.promptMs !== "number" || !Number.isFinite(value.timings.promptMs) || value.timings.promptMs < 0)) ||
		(value.timings.generationMs !== undefined && (typeof value.timings.generationMs !== "number" || !Number.isFinite(value.timings.generationMs) || value.timings.generationMs < 0))) {
		return failure(`record has invalid timings: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	if (!isObject(value.tokens) || !Number.isInteger(value.tokens.input) || (value.tokens.input as number) < 0 || !Number.isInteger(value.tokens.output) || (value.tokens.output as number) < 0) {
		return failure(`record has invalid token counts: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	if (!Array.isArray(value.citations) || !value.citations.every((citation) => typeof citation === "string") || typeof value.schemaValid !== "boolean" ||
		(value.answerSourceChannel !== null && value.answerSourceChannel !== "content" && value.answerSourceChannel !== "reasoning_content") ||
		(value.failure !== null && !validateFailure(value.failure))) {
		return failure(`record has invalid response fields: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	const decision = value.decision === null ? null : validateDecision(value.decision);
	if (decision !== null && !decision.ok) return failure(`record has an invalid decision: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	if (decision !== null && !equalJson(value.citations, parseSourceTags(decision.value.reason))) {
		return failure(`record citations do not match its decision: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	const fabricated = (value.citations as string[]).filter((citation) => !buildCampaignMessages(call.triple, call.arm).exposedIds.includes(citation));
	if (value.failure === null && (decision === null || value.schemaValid !== true || value.answerSourceChannel === null)) {
		return failure(`record has inconsistent success state: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	if (value.failure === null && fabricated.length > 0) {
		return failure(`record success has fabricated citations: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
	}
	if (value.failure !== null && isObject(value.failure)) {
		if (value.failure.kind === "fabricated-citation") {
			if (decision === null || value.schemaValid !== true || value.answerSourceChannel === null || fabricated.length === 0 ||
				!isObject(value.failure.details) || !exactKeys(value.failure.details, ["fabricated"]) || !equalJson(value.failure.details.fabricated, fabricated)) {
				return failure(`record has inconsistent fabricated-citation state: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
			}
		} else {
			const channelAllowed = value.failure.kind === "schema" && value.answerSourceChannel === "content";
			if (decision !== null || value.schemaValid !== false || value.citations.length !== 0 || (value.answerSourceChannel !== null && !channelAllowed)) {
				return failure(`record has inconsistent failure state: ${plan.manifest.stage}/${plan.pair.pairId}/${key}`);
			}
		}
	}
	return { ok: true, value: value as unknown as CampaignCallRecord };
}

function historicalDecisionMatch(decision: CampaignCallRecord["decision"], triple: CorpusResolution): boolean {
	if (decision === null || decision.decision === "halt") return false;
	const normalize = (text: string): string => text.replace(/\s+/g, "").trim();
	const resolution = normalize(triple.resolution);
	const ours = normalize(triple.ours);
	const theirs = normalize(triple.theirs);
	if (decision.decision === "keep_ours") return resolution === ours;
	if (decision.decision === "keep_theirs") return resolution === theirs;
	if (resolution === ours || resolution === theirs) return true;
	const overlap = (left: string, right: string): number => {
		const lines = new Set(left.split("\n").filter((line) => line.length > 3));
		return right.split("\n").filter((line) => lines.has(line)).length;
	};
	return overlap(resolution, ours) >= 1 && overlap(resolution, theirs) >= 1;
}

async function loadResolutions(manifestPath: string, manifest: CampaignManifest): Promise<Result<ReadonlyMap<string, CorpusResolution>>> {
	const path = resolveManifestInput(manifestPath, manifest.corpus.path);
	const text = await readBounded(path, CORPUS_MAX_BYTES, "campaign corpus");
	if (!text.ok) return text;
	const resolutions = new Map<string, CorpusResolution>();
	for (const [lineIndex, line] of text.value.split("\n").entries()) {
		if (line === "") continue;
		try {
			const value: unknown = JSON.parse(line);
			if (!isObject(value) || typeof value.triple_key !== "string" || typeof value.ours !== "string" || typeof value.theirs !== "string" || typeof value.resolution !== "string" || resolutions.has(value.triple_key)) {
				return failure(`campaign corpus line ${lineIndex + 1} has no unique frozen developer resolution`);
			}
			resolutions.set(value.triple_key, {
				triple_key: value.triple_key,
				ours: value.ours,
				theirs: value.theirs,
				resolution: value.resolution,
			});
		} catch {
			return failure(`campaign corpus line ${lineIndex + 1} is not valid JSON`);
		}
	}
	return { ok: true, value: resolutions };
}

async function loadStage(root: string, expectedStage: "compatibility" | "quality"): Promise<Result<LoadedStage>> {
	const manifestPath = join(root, expectedStage, "manifest.json");
	const boundedManifest = await loadManifestBounded(manifestPath);
	if (!boundedManifest.ok) return boundedManifest;
	if (boundedManifest.value.stage !== expectedStage) return failure(`${expectedStage}/manifest.json declares stage ${boundedManifest.value.stage}`);
	const resolutions = await loadResolutions(manifestPath, boundedManifest.value);
	if (!resolutions.ok) return resolutions;
	const pairs = new Map<string, LoadedStagePair>();
	for (const declaredPair of boundedManifest.value.pairs) {
		const planned = await planCampaignPair({ manifestPath, pairId: declaredPair.pairId, allowNonLoopback: true });
		if (!planned.ok) return planned;
		const recordPath = join(root, expectedStage, "records", `${declaredPair.pairId}.jsonl`);
		const text = await readBounded(recordPath, RECORDS_MAX_BYTES, `${expectedStage}/${declaredPair.pairId} records`);
		if (!text.ok) return text;
		const lines = text.value.split("\n").filter((line) => line !== "");
		if (lines.length !== planned.value.calls.length) {
			return failure(`${expectedStage}/${declaredPair.pairId} is incomplete: expected ${planned.value.calls.length} records, found ${lines.length}`);
		}
		const callIndex = new Map(planned.value.calls.map((call) => [`${call.tripleId}|${call.arm}|${call.repeat}`, call]));
		const records = new Map<string, CampaignCallRecord>();
		for (const [lineIndex, line] of lines.entries()) {
			let parsed: unknown;
			try { parsed = JSON.parse(line); } catch { return failure(`${expectedStage}/${declaredPair.pairId} record line ${lineIndex + 1} is not valid JSON`); }
			const validated = validateRecord(parsed, planned.value, callIndex);
			if (!validated.ok) return validated;
			const key = recordKey(validated.value);
			if (records.has(key)) return failure(`${expectedStage}/${declaredPair.pairId} has duplicate record key ${key}`);
			records.set(key, validated.value);
		}
		const orderedRecords: CampaignCallRecord[] = [];
		const correctByKey = new Map<string, boolean>();
		for (const call of planned.value.calls) {
			const key = `${call.tripleId}|${call.arm}|${call.repeat}`;
			const record = records.get(key);
			if (record === undefined) return failure(`${expectedStage}/${declaredPair.pairId} is missing planned record ${key}`);
			const triple = resolutions.value.get(call.tripleId);
			if (triple === undefined) return failure(`frozen resolution is missing for ${call.tripleId}`);
			orderedRecords.push(record);
			correctByKey.set(key, record.schemaValid && historicalDecisionMatch(record.decision, triple));
		}
		pairs.set(declaredPair.pairId, { plan: planned.value, records: orderedRecords, correctByKey });
	}
	return { ok: true, value: { manifest: boundedManifest.value, pairs, resolutions: resolutions.value } };
}

function validateCrossStage(compatibility: LoadedStage, quality: LoadedStage): Result<void> {
	const left = compatibility.manifest;
	const right = quality.manifest;
	if (left.campaignId !== right.campaignId || left.incumbentPairId !== right.incumbentPairId || left.corpus.sha256 !== right.corpus.sha256 ||
		left.decisionSchema.sha256 !== right.decisionSchema.sha256 || left.seed !== right.seed || left.postWarmupRequestLimitMs !== right.postWarmupRequestLimitMs) {
		return failure("compatibility and quality manifests have mixed campaign conditions");
	}
	for (const qualityPair of right.pairs) {
		const compatibilityPair = left.pairs.find((pair) => pair.pairId === qualityPair.pairId);
		if (compatibilityPair === undefined) return failure(`quality pair ${qualityPair.pairId} is absent from the compatibility manifest`);
		if (!equalJson(qualityPair.model, compatibilityPair.model) || !equalJson(runtimeIdentity(qualityPair), runtimeIdentity(compatibilityPair)) ||
			!equalJson(qualityPair.cache, compatibilityPair.cache) || !equalJson(qualityPair.serverConfiguration, compatibilityPair.serverConfiguration)) {
			return failure(`pair ${qualityPair.pairId} has mixed identity or conditions across stages`);
		}
	}
	return { ok: true, value: undefined };
}

function failureCounts(records: readonly CampaignCallRecord[]): Record<HardGateFailureKind, number> {
	const counts = Object.fromEntries(HARD_GATE_FAILURE_KINDS.map((kind) => [kind, 0])) as Record<HardGateFailureKind, number>;
	for (const record of records) {
		const kind = record.failure?.kind;
		if (kind !== undefined && HARD_GATE_FAILURE_KINDS.includes(kind as HardGateFailureKind)) counts[kind as HardGateFailureKind] += 1;
	}
	return counts;
}

function measuredCompatibility(pair: LoadedStagePair): Result<CompatibilityMeasured> {
	const warm = pair.records.filter((record) => record.timings.warm).map((record) => record.timings.totalMs);
	const latency = summarizePercentiles(warm);
	if (!latency.ok) return latency;
	const counts = failureCounts(pair.records);
	return {
		ok: true,
		value: {
			status: "measured",
			calls: pair.records.length,
			failureCounts: counts,
			warmLatencyMs: latency.value,
			hardGates: evaluateHardGates({
				postWarmupLatencyMs: warm,
				failureCounts: counts,
				requestLimitMs: pair.plan.manifest.postWarmupRequestLimitMs,
			}),
		},
	};
}

function emptyCounts(): OutcomeCounts {
	return { calls: 0, correct: 0, wrong: 0, halt: 0, failed: 0, schemaInvalid: 0, fabricatedCitation: 0 };
}

function addOutcome(counts: OutcomeCounts, record: CampaignCallRecord, correct: boolean): OutcomeCounts {
	return {
		calls: counts.calls + 1,
		correct: counts.correct + (correct ? 1 : 0),
		wrong: counts.wrong + (record.schemaValid && record.decision !== null && record.decision.decision !== "halt" && !correct ? 1 : 0),
		halt: counts.halt + (record.schemaValid && record.decision?.decision === "halt" ? 1 : 0),
		failed: counts.failed + (record.failure === null ? 0 : 1),
		schemaInvalid: counts.schemaInvalid + (record.schemaValid ? 0 : 1),
		fabricatedCitation: counts.fabricatedCitation + (record.failure?.kind === "fabricated-citation" ? 1 : 0),
	};
}

function measuredQuality(pair: LoadedStagePair): Result<QualityMeasured> {
	let overall = emptyCounts();
	const arms: Record<CampaignArm, OutcomeCounts> = {
		"hunk-only": emptyCounts(),
		selected: emptyCounts(),
		"full-bundle": emptyCounts(),
	};
	for (const record of pair.records) {
		const correct = pair.correctByKey.get(recordKey(record)) ?? false;
		overall = addOutcome(overall, record, correct);
		arms[record.arm] = addOutcome(arms[record.arm], record, correct);
	}
	const latency = summarizePercentiles(pair.records.filter((record) => record.timings.warm).map((record) => record.timings.totalMs));
	if (!latency.ok) return latency;
	if (latency.value.p95 === null) return failure(`quality/${pair.plan.pair.pairId} has no recorded warm calls`);
	return { ok: true, value: { status: "measured", overall, arms, warmLatencyMs: latency.value } };
}

function pairedComparison(incumbent: LoadedStagePair, challenger: LoadedStagePair, arm?: CampaignArm): Result<McNemarResult> {
	const keys = incumbent.plan.calls
		.filter((call) => arm === undefined || call.arm === arm)
		.map((call) => `${call.tripleId}|${call.arm}|${call.repeat}`);
	const challengerKeys = challenger.plan.calls.filter((call) => arm === undefined || call.arm === arm).map((call) => `${call.tripleId}|${call.arm}|${call.repeat}`);
	if (!equalJson(keys, challengerKeys)) return failure(`quality pairing keys differ for ${challenger.plan.pair.pairId}${arm === undefined ? "" : `/${arm}`}`);
	return pairedExactMcNemar(
		keys.map((key) => incumbent.correctByKey.get(key) ?? false),
		keys.map((key) => challenger.correctByKey.get(key) ?? false),
	);
}

function candidateFromPair(pair: PairAggregate, comparison: { overall: McNemarResult; arms: readonly ArmPairedComparison[] }): SelectionCandidate | null {
	if (pair.quality.status !== "measured" || pair.quality.warmLatencyMs.p95 === null) return null;
	return {
		pairId: pair.pairId,
		correct: pair.quality.overall.correct,
		wrong: pair.quality.overall.wrong,
		halt: pair.quality.overall.halt,
		warmP95LatencyMs: pair.quality.warmLatencyMs.p95,
		hardGates: pair.compatibility.hardGates,
		overall: {
			challengerOnly: comparison.overall.challengerOnly,
			incumbentOnly: comparison.overall.incumbentOnly,
			pValue: comparison.overall.pValue,
		},
		arms: comparison.arms.map((arm) => ({
			arm: arm.arm,
			challengerOnly: arm.challengerOnly,
			incumbentOnly: arm.incumbentOnly,
			pValue: arm.pValue,
		})),
	};
}

export async function aggregateCampaign(options: AggregateCampaignOptions): Promise<Result<CampaignAggregate>> {
	const root = resolve(options.campaignRoot);
	const compatibility = await loadStage(root, "compatibility");
	if (!compatibility.ok) return compatibility;
	const quality = await loadStage(root, "quality");
	if (!quality.ok) return quality;
	const crossStage = validateCrossStage(compatibility.value, quality.value);
	if (!crossStage.ok) return crossStage;

	const pairs: PairAggregate[] = [];
	for (const declaredPair of compatibility.value.manifest.pairs) {
		const compatibilityPair = compatibility.value.pairs.get(declaredPair.pairId)!;
		const compatibilityMeasured = measuredCompatibility(compatibilityPair);
		if (!compatibilityMeasured.ok) return compatibilityMeasured;
		const qualityPair = quality.value.pairs.get(declaredPair.pairId);
		let qualityValue: QualityMeasured | UnexecutedStage;
		if (qualityPair === undefined) {
			qualityValue = { status: "unexecuted", reason: "absent-from-quality-manifest" };
		} else {
			if (!compatibilityMeasured.value.hardGates.passed) return failure(`quality pair ${declaredPair.pairId} did not pass its complete compatibility gate`);
			const measured = measuredQuality(qualityPair);
			if (!measured.ok) return measured;
			qualityValue = measured.value;
		}
		pairs.push({
			pairId: declaredPair.pairId,
			model: declaredPair.model,
			runtime: runtimeIdentity(declaredPair),
			cache: declaredPair.cache,
			serverConfiguration: declaredPair.serverConfiguration,
			compatibility: compatibilityMeasured.value,
			quality: qualityValue,
		});
	}
	pairs.sort((left, right) => compareCodeUnits(left.pairId, right.pairId));
	const incumbentId = compatibility.value.manifest.incumbentPairId;
	const incumbentStage = quality.value.pairs.get(incumbentId);
	const incumbentAggregate = pairs.find((pair) => pair.pairId === incumbentId);
	if (incumbentStage === undefined || incumbentAggregate === undefined || incumbentAggregate.quality.status !== "measured") {
		return failure("the incumbent must have a complete measured quality stage");
	}

	const rawComparisons: { challengerPairId: string; overall: McNemarResult; arms: ArmPairedComparison[] }[] = [];
	for (const pair of pairs) {
		if (pair.pairId === incumbentId || pair.quality.status !== "measured") continue;
		const challengerStage = quality.value.pairs.get(pair.pairId)!;
		const overall = pairedComparison(incumbentStage, challengerStage);
		if (!overall.ok) return overall;
		const arms: ArmPairedComparison[] = [];
		for (const arm of CAMPAIGN_ARMS) {
			const compared = pairedComparison(incumbentStage, challengerStage, arm);
			if (!compared.ok) return compared;
			arms.push({ arm, ...compared.value });
		}
		rawComparisons.push({ challengerPairId: pair.pairId, overall: overall.value, arms });
	}
	rawComparisons.sort((left, right) => compareCodeUnits(left.challengerPairId, right.challengerPairId));
	const adjusted = holmAdjust(rawComparisons.map((comparison) => ({ id: comparison.challengerPairId, pValue: comparison.overall.pValue })));
	if (!adjusted.ok) return adjusted;
	const adjustedById = new Map(adjusted.value.map((value) => [value.id, value]));
	const comparisons: ChallengerComparison[] = rawComparisons.map((comparison) => ({
		...comparison,
		holmAdjustedPValue: adjustedById.get(comparison.challengerPairId)?.adjustedPValue ?? null,
		holmRank: adjustedById.get(comparison.challengerPairId)?.rank ?? null,
	}));

	const incumbentSelf = pairedComparison(incumbentStage, incumbentStage);
	if (!incumbentSelf.ok) return incumbentSelf;
	const incumbentCandidate = candidateFromPair(incumbentAggregate, { overall: incumbentSelf.value, arms: [] });
	if (incumbentCandidate === null) return failure("incumbent selection inputs are incomplete");
	const challengers: SelectionCandidate[] = [];
	for (const comparison of rawComparisons) {
		const pair = pairs.find((candidate) => candidate.pairId === comparison.challengerPairId)!;
		const candidate = candidateFromPair(pair, comparison);
		if (candidate === null) return failure(`challenger selection inputs are incomplete: ${pair.pairId}`);
		challengers.push(candidate);
	}
	const selected = selectWinner({ incumbent: incumbentCandidate, challengers, alpha: SELECTION_ALPHA });
	if (!selected.ok) return selected;
	const body = {
		formatVersion: 1 as const,
		campaign: {
			campaignId: compatibility.value.manifest.campaignId,
			incumbentPairId: incumbentId,
			corpusSha256: compatibility.value.manifest.corpus.sha256,
			decisionSchemaSha256: compatibility.value.manifest.decisionSchema.sha256,
			seed: compatibility.value.manifest.seed,
			postWarmupRequestLimitMs: compatibility.value.manifest.postWarmupRequestLimitMs,
		},
		pairs,
		comparisons,
		selection: {
			alpha: SELECTION_ALPHA,
			winnerPairId: selected.value.winner.pairId,
			rejections: [...selected.value.rejections].sort((left, right) => compareCodeUnits(left.pairId, right.pairId)),
			unexecutedPairIds: pairs.filter((pair) => pair.quality.status === "unexecuted").map((pair) => pair.pairId),
		},
	};
	return {
		ok: true,
		value: {
			...body,
			stableHashSha256: createHash("sha256").update(canonicalJson(body)).digest("hex"),
		},
	};
}

export function stableAggregateJson(aggregate: CampaignAggregate): string {
	return `${canonicalJson(aggregate, true)}\n`;
}

function formatPValue(value: number | null): string {
	return value === null ? "n/a" : value.toPrecision(6);
}

export function renderCampaignReport(aggregate: CampaignAggregate): string {
	const rows = aggregate.pairs.map((pair) => {
		const compatibility = `${pair.compatibility.calls} measured; gate ${pair.compatibility.hardGates.passed ? "pass" : "fail"}`;
		const quality = pair.quality.status === "unexecuted"
			? `unexecuted (${pair.quality.reason})`
			: `${pair.quality.overall.calls} measured; ${pair.quality.overall.correct} correct / ${pair.quality.overall.wrong} wrong / ${pair.quality.overall.halt} halt`;
		return `| ${pair.pairId} | ${compatibility} | ${quality} |`;
	});
	const perArmRows = aggregate.pairs.flatMap((pair) => {
		const quality = pair.quality;
		return quality.status === "unexecuted" ? [] : CAMPAIGN_ARMS.map((arm) => {
			const counts = quality.arms[arm];
			return `| ${pair.pairId} | ${arm} | ${counts.calls} | ${counts.correct} | ${counts.wrong} | ${counts.halt} | ${counts.failed} |`;
		});
	});
	const latencyRows = aggregate.pairs.map((pair) => {
		const compatibility = pair.compatibility.warmLatencyMs;
		const quality = pair.quality.status === "measured" ? pair.quality.warmLatencyMs : null;
		return `| ${pair.pairId} | ${compatibility.count} | ${compatibility.p50 ?? "n/a"} | ${compatibility.p95 ?? "n/a"} | ${quality?.count ?? "unexecuted"} | ${quality?.p50 ?? "n/a"} | ${quality?.p95 ?? "n/a"} |`;
	});
	const comparisons = aggregate.comparisons.length === 0
		? "No challenger has complete quality evidence, so no paired comparison was executed."
		: [
			"| challenger | challenger-only | incumbent-only | McNemar exact p | Holm-adjusted p |",
			"| --- | ---: | ---: | ---: | ---: |",
			...aggregate.comparisons.map((comparison) => `| ${comparison.challengerPairId} | ${comparison.overall.challengerOnly} | ${comparison.overall.incumbentOnly} | ${formatPValue(comparison.overall.pValue)} | ${formatPValue(comparison.holmAdjustedPValue)} |`),
		].join("\n");
	return [
		`# H0 adjudicator-selection campaign: ${aggregate.campaign.campaignId}`,
		"",
		`**Selection outcome: ${aggregate.selection.winnerPairId}.**`,
		`Stable aggregate SHA-256: \`${aggregate.stableHashSha256}\`.`,
		"",
		"## Measured and unexecuted evidence",
		"",
		"Compatibility is the complete 18-call gate stage. Selection and correctness ranking use only complete 270-call quality records. An unexecuted row is not a measurement and is never extrapolated.",
		"",
		"| pair | compatibility | quality |",
		"| --- | --- | --- |",
		...rows,
		"",
		"## Per-arm quality counts",
		"",
		"Only measured quality stages appear in this table.",
		"",
		"| pair | arm | calls | correct | wrong | halt | failed |",
		"| --- | --- | ---: | ---: | ---: | ---: | ---: |",
		...perArmRows,
		"",
		"## Warm latency",
		"",
		"Only calls recorded with `timings.warm: true` contribute; cold calls are excluded.",
		"",
		"| pair | compatibility n | compatibility p50 ms | compatibility p95 ms | quality n | quality p50 ms | quality p95 ms |",
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
		...latencyRows,
		"",
		"## Paired quality comparisons",
		"",
		comparisons,
		"",
		"## Historical and downstream boundaries",
		"",
		"The 2026-08-31 result remains historical evidence: it recorded no pin change after its own compatibility probe. This campaign does not rewrite, merge, or reinterpret that artifact as current measured evidence.",
		"",
		"Whole-H0-artifact research tasks are not the merge-adjudicator selection criterion. This campaign ranks the adjudicator on the frozen merge-adjudication contract; broader research usefulness is a separate question.",
		"",
		"Any production pin update and any full H0 rerun are separate work. This aggregation performs neither.",
		"",
	].join("\n");
}
