import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { HARD_GATE_FAILURE_KINDS, evaluateHardGates, type HardGateEvaluation, type HardGateFailureKind } from "./gates.js";
import {
	CAMPAIGN_CORPUS_MAX_BYTES,
	CAMPAIGN_DECISION_SCHEMA_MAX_BYTES,
	CAMPAIGN_RECORDS_MAX_BYTES,
	campaignRecordKey,
	loadCampaignManifest,
	planCampaignPair,
	readBoundedCampaignFile,
	validateCampaignCallRecord,
	type CampaignManifest,
	type CampaignPair,
	type CampaignSkippedPair,
	type CampaignPlan,
} from "./runner.js";
import {
	explainSelectionTieBreak,
	selectWinner,
	type SelectionCandidate,
	type SelectionTieBreakExplanation,
} from "./selection.js";
import { holmAdjust, pairedExactMcNemar, summarizePercentiles, type McNemarResult, type PercentileSummary } from "./statistics.js";
import { CAMPAIGN_ARMS, type CampaignArm, type CampaignCallRecord, type Result } from "./types.js";
import { loadOperatorPlan } from "./operator.js";

const SELECTION_ALPHA = 0.05;
const CHECKED_IN_CAMPAIGN_PLAN_PATH = fileURLToPath(new URL("./campaign-plan.json", import.meta.url));
const CHECKED_IN_CAMPAIGN_PLAN_SHA256 = "483df37d669cd53074fce1d9cd0ddda4af16a6bc280f3466d56547de21623df7";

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

export interface SkippedPairAggregate {
	readonly pairId: string;
	readonly modelName: string;
	readonly backend: string;
	readonly compatibility: UnexecutedStage;
	readonly quality: UnexecutedStage;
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

export type ChallengerSelectionDisposition =
	| Readonly<{
		pairId: string;
		disposition: "selected";
		rationale: Readonly<{ kind: "statistically-eligible-winner" }>;
	}>
	| Readonly<{
		pairId: string;
		disposition: "eligible-tie-break-loser";
		rationale: Readonly<{
			kind: "deterministic-tie-break";
			winnerPairId: string;
			criterion: SelectionTieBreakExplanation["criterion"];
			winnerValue: number | string;
			challengerValue: number | string;
		}>;
	}>
	| Readonly<{
		pairId: string;
		disposition: "ineligible";
		rationale: Readonly<{
			kind: "selection-rejection";
			reasons: readonly string[];
		}>;
	}>;

export interface CampaignAggregate {
	readonly formatVersion: 1;
	readonly campaign: Readonly<{
		campaignId: string;
		artifactStamp: string;
		execution: Readonly<{ date: string; timezone: string }>;
		campaignPlan?: Readonly<{ path: string; sha256: string }>;
		incumbentPairId: string;
		corpusSha256: string;
		decisionSchemaSha256: string;
		seed: number;
		postWarmupRequestLimitMs: number;
	}>;
	readonly pairs: readonly PairAggregate[];
	readonly skippedPairs: readonly SkippedPairAggregate[];
	readonly comparisons: readonly ChallengerComparison[];
	readonly selection: Readonly<{
		status: "selected" | "unexecuted";
		alpha: number;
		winnerPairId: string | null;
		reason: string | null;
		rejections: readonly { readonly pairId: string; readonly reasons: readonly string[] }[];
		dispositions: readonly ChallengerSelectionDisposition[];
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

async function pathEntryExists(path: string): Promise<Result<boolean>> {
	try {
		await lstat(path);
		return { ok: true, value: true };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, value: false };
		return failure(`could not inspect possible started evidence: ${(error as Error).message}`, { path });
	}
}

function resolveManifestInput(manifestPath: string, inputPath: string): string {
	return resolve(dirname(manifestPath), inputPath);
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

async function loadResolutions(manifestPath: string, manifest: CampaignManifest, required: boolean): Promise<Result<ReadonlyMap<string, CorpusResolution>>> {
	const path = resolveManifestInput(manifestPath, manifest.corpus.path);
	const bytes = await readBoundedCampaignFile(path, CAMPAIGN_CORPUS_MAX_BYTES, "corpus");
	if (!bytes.ok) return bytes;
	if (createHash("sha256").update(bytes.value).digest("hex") !== manifest.corpus.sha256) return failure("corpus SHA-256 does not match manifest");
	const resolutions = new Map<string, CorpusResolution>();
	if (!required) return { ok: true, value: resolutions };
	for (const [lineIndex, line] of bytes.value.toString("utf8").split("\n").entries()) {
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

async function validateDecisionSchemaInput(manifestPath: string, manifest: CampaignManifest): Promise<Result<void>> {
	const path = resolveManifestInput(manifestPath, manifest.decisionSchema.path);
	const bytes = await readBoundedCampaignFile(path, CAMPAIGN_DECISION_SCHEMA_MAX_BYTES, "decision schema");
	if (!bytes.ok) return bytes;
	if (createHash("sha256").update(bytes.value).digest("hex") !== manifest.decisionSchema.sha256) return failure("decision schema SHA-256 does not match manifest");
	let value: unknown;
	try { value = JSON.parse(bytes.value.toString("utf8")); }
	catch { return failure("decision schema is not valid JSON"); }
	if (!equalJson(value, manifest.decisionSchema.value)) return failure("decision schema value does not match manifest");
	return { ok: true, value: undefined };
}

async function loadStage(root: string, expectedStage: "compatibility" | "quality"): Promise<Result<LoadedStage>> {
	const manifestPath = join(root, expectedStage, "manifest.json");
	const manifest = await loadCampaignManifest(manifestPath, true, true);
	if (!manifest.ok) return manifest;
	if (manifest.value.stage !== expectedStage) return failure(`${expectedStage}/manifest.json declares stage ${manifest.value.stage}`);
	if (manifest.value.pairs.length === 0) {
		const descriptor = manifest.value.campaignPlan!;
		const declaredPath = resolveManifestInput(manifestPath, descriptor.path);
		if (declaredPath !== CHECKED_IN_CAMPAIGN_PLAN_PATH || descriptor.sha256 !== CHECKED_IN_CAMPAIGN_PLAN_SHA256) return failure("all-skipped aggregation must bind the exact checked-in campaign plan path and SHA-256");
		const planBytes = await readBoundedCampaignFile(declaredPath, 1_048_576, "checked-in campaign plan");
		if (!planBytes.ok) return planBytes;
		if (createHash("sha256").update(planBytes.value).digest("hex") !== descriptor.sha256) return failure("checked-in campaign plan SHA-256 does not match the all-skipped manifest");
		const plan = await loadOperatorPlan(declaredPath);
		if (!plan.ok) return failure(plan.error.message);
		const skips = manifest.value.skippedPairs ?? [];
		if (skips.length !== plan.value.matrix.length) return failure("all-skipped aggregation must materialize the exact ordered twelve-cell campaign matrix");
		for (const [index, row] of plan.value.matrix.entries()) {
			const skip = skips[index];
			const candidate = plan.value.candidates.find((entry) => entry.candidateId === row.candidateId);
			if (skip === undefined || candidate === undefined || skip.pairId !== row.pairId || skip.modelName !== candidate.modelName || skip.backend !== row.backend) return failure(`all-skipped campaign matrix row ${index + 1} does not match the checked-in plan`);
		}
	}
	const resolutions = await loadResolutions(manifestPath, manifest.value, manifest.value.pairs.length > 0);
	if (!resolutions.ok) return resolutions;
	const decisionSchema = await validateDecisionSchemaInput(manifestPath, manifest.value);
	if (!decisionSchema.ok) return decisionSchema;
	const pairs = new Map<string, LoadedStagePair>();
	for (const declaredPair of manifest.value.pairs) {
		const planned = await planCampaignPair({ manifestPath, pairId: declaredPair.pairId, allowNonLoopback: true });
		if (!planned.ok) return planned;
		const recordPath = join(root, expectedStage, "records", `${declaredPair.pairId}.jsonl`);
		const bytes = await readBoundedCampaignFile(recordPath, CAMPAIGN_RECORDS_MAX_BYTES, `${expectedStage}/${declaredPair.pairId} records`, true);
		if (!bytes.ok) return bytes;
		const lines = bytes.value.toString("utf8").split("\n").filter((line) => line !== "");
		if (lines.length !== planned.value.calls.length) {
			return failure(`${expectedStage}/${declaredPair.pairId} is incomplete: expected ${planned.value.calls.length} records, found ${lines.length}`);
		}
		const callIndex = new Map(planned.value.calls.map((call) => [`${call.tripleId}|${call.arm}|${call.repeat}`, call]));
		const records = new Map<string, CampaignCallRecord>();
		for (const [lineIndex, line] of lines.entries()) {
			let parsed: unknown;
			try { parsed = JSON.parse(line); } catch { return failure(`${expectedStage}/${declaredPair.pairId} record line ${lineIndex + 1} is not valid JSON`); }
			if (!isObject(parsed) || typeof parsed.tripleId !== "string" || !CAMPAIGN_ARMS.includes(parsed.arm as CampaignArm) || !Number.isInteger(parsed.repeat)) {
				return failure(`record line ${lineIndex + 1} does not have a valid record key`);
			}
			const key = campaignRecordKey({ tripleId: parsed.tripleId, arm: parsed.arm as CampaignArm, repeat: parsed.repeat as number });
			const call = callIndex.get(key);
			if (call === undefined) return failure(`existing record key is not in this pair workload: ${key}`);
			const validated = validateCampaignCallRecord(parsed, planned.value, call);
			if (!validated.ok) return validated;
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
	return { ok: true, value: { manifest: manifest.value, pairs, resolutions: resolutions.value } };
}

function validateCrossStage(compatibility: LoadedStage, quality: LoadedStage): Result<void> {
	const left = compatibility.manifest;
	const right = quality.manifest;
	if (left.campaignId !== right.campaignId || left.artifactStamp !== right.artifactStamp || !equalJson(left.execution, right.execution) || !equalJson(left.campaignPlan, right.campaignPlan) || left.incumbentPairId !== right.incumbentPairId || left.corpus.sha256 !== right.corpus.sha256 ||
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
	const compatibilitySkipped = new Map((left.skippedPairs ?? []).map((pair) => [pair.pairId, pair]));
	const qualitySkipped = new Map((right.skippedPairs ?? []).map((pair) => [pair.pairId, pair]));
	for (const skipped of compatibilitySkipped.values()) {
		const next = qualitySkipped.get(skipped.pairId);
		if (next === undefined || !equalJson(next, skipped)) return failure(`compatibility skip ${skipped.pairId} must remain explicit and identical in the quality manifest`);
	}
	for (const skipped of qualitySkipped.values()) {
		if (compatibilitySkipped.has(skipped.pairId)) continue;
		const compatibilityPair = left.pairs.find((pair) => pair.pairId === skipped.pairId);
		if (compatibilityPair === undefined) return failure(`quality skip ${skipped.pairId} has no compatibility matrix identity`);
		if (skipped.modelName !== compatibilityPair.model.name || skipped.backend !== compatibilityPair.runtime.backend) return failure(`quality skip ${skipped.pairId} does not match its compatibility model/backend identity`);
	}
	for (const compatibilityPair of left.pairs) {
		if (!right.pairs.some((pair) => pair.pairId === compatibilityPair.pairId) && !qualitySkipped.has(compatibilityPair.pairId)) return failure(`quality manifest omits ${compatibilityPair.pairId} without explicit skipped evidence`);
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
	if (pair.records.some((record) => !record.timings.warm)) return failure(`compatibility/${pair.plan.pair.pairId} contains cold or unverified calls`);
	const warm = pair.records.map((record) => record.timings.totalMs);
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
	if (pair.records.some((record) => !record.timings.warm)) return failure(`quality/${pair.plan.pair.pairId} contains cold or unverified calls`);
	let overall = emptyCounts();
	const arms: Record<CampaignArm, OutcomeCounts> = {
		"hunk-only": emptyCounts(),
		selected: emptyCounts(),
		"full-bundle": emptyCounts(),
	};
	for (const record of pair.records) {
		const correct = pair.correctByKey.get(campaignRecordKey(record)) ?? false;
		overall = addOutcome(overall, record, correct);
		arms[record.arm] = addOutcome(arms[record.arm], record, correct);
	}
	const latency = summarizePercentiles(pair.records.map((record) => record.timings.totalMs));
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
	const qualityPairIds = new Set(quality.value.manifest.pairs.map((pair) => pair.pairId));
	for (const pair of compatibility.value.manifest.pairs) {
		if (!qualityPairIds.has(pair.pairId)) {
			const orphan = await pathEntryExists(join(root, "quality", "records", `${pair.pairId}.jsonl`));
			if (!orphan.ok) return orphan;
			if (orphan.value) return failure(`quality record file exists for manifest-absent pair ${pair.pairId}`);
		}
	}
	const crossStage = validateCrossStage(compatibility.value, quality.value);
	if (!crossStage.ok) return crossStage;

	const pairs: PairAggregate[] = [];
	const qualitySkippedById = new Map((quality.value.manifest.skippedPairs ?? []).map((pair) => [pair.pairId, pair]));
	for (const declaredPair of compatibility.value.manifest.pairs) {
		const compatibilityPair = compatibility.value.pairs.get(declaredPair.pairId)!;
		const compatibilityMeasured = measuredCompatibility(compatibilityPair);
		if (!compatibilityMeasured.ok) return compatibilityMeasured;
		const qualityPair = quality.value.pairs.get(declaredPair.pairId);
		let qualityValue: QualityMeasured | UnexecutedStage;
		if (qualityPair === undefined) {
			qualityValue = { status: "unexecuted", reason: qualitySkippedById.get(declaredPair.pairId)!.reason };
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
	const skippedPairs: SkippedPairAggregate[] = (compatibility.value.manifest.skippedPairs ?? []).map((pair: CampaignSkippedPair) => ({
		pairId: pair.pairId,
		modelName: pair.modelName,
		backend: pair.backend,
		compatibility: { status: "unexecuted", reason: pair.reason },
		quality: { status: "unexecuted", reason: pair.reason },
	} satisfies SkippedPairAggregate)).sort((left, right) => compareCodeUnits(left.pairId, right.pairId));
	const incumbentId = compatibility.value.manifest.incumbentPairId;
	if (pairs.length === 0) {
		const body = {
			formatVersion: 1 as const,
			campaign: {
				campaignId: compatibility.value.manifest.campaignId,
				artifactStamp: compatibility.value.manifest.artifactStamp,
				execution: compatibility.value.manifest.execution,
				campaignPlan: compatibility.value.manifest.campaignPlan,
				incumbentPairId: incumbentId,
				corpusSha256: compatibility.value.manifest.corpus.sha256,
				decisionSchemaSha256: compatibility.value.manifest.decisionSchema.sha256,
				seed: compatibility.value.manifest.seed,
				postWarmupRequestLimitMs: compatibility.value.manifest.postWarmupRequestLimitMs,
			},
			pairs,
			skippedPairs,
			comparisons: [] as readonly ChallengerComparison[],
			selection: {
				status: "unexecuted" as const,
				alpha: SELECTION_ALPHA,
				winnerPairId: null,
				reason: "Every matrix pair is explicitly unexecuted; no compatibility or quality measurement exists.",
				rejections: [] as const,
				dispositions: [] as const,
				unexecutedPairIds: skippedPairs.map((pair) => pair.pairId),
			},
		};
		return { ok: true, value: { ...body, stableHashSha256: createHash("sha256").update(canonicalJson(body)).digest("hex") } };
	}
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
	const incumbentSelfArms: ArmPairedComparison[] = [];
	for (const arm of CAMPAIGN_ARMS) {
		const compared = pairedComparison(incumbentStage, incumbentStage, arm);
		if (!compared.ok) return compared;
		incumbentSelfArms.push({ arm, ...compared.value });
	}
	const incumbentCandidate = candidateFromPair(incumbentAggregate, { overall: incumbentSelf.value, arms: incumbentSelfArms });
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
	const rejectionByPairId = new Map(selected.value.rejections.map((rejection) => [rejection.pairId, rejection]));
	const dispositions: ChallengerSelectionDisposition[] = [];
	for (const challenger of challengers) {
		const rejection = rejectionByPairId.get(challenger.pairId);
		if (rejection !== undefined) {
			dispositions.push({
				pairId: challenger.pairId,
				disposition: "ineligible",
				rationale: { kind: "selection-rejection", reasons: rejection.reasons },
			});
			continue;
		}
		if (challenger.pairId === selected.value.winner.pairId) {
			dispositions.push({
				pairId: challenger.pairId,
				disposition: "selected",
				rationale: { kind: "statistically-eligible-winner" },
			});
			continue;
		}
		const tieBreak = explainSelectionTieBreak(selected.value.winner, challenger);
		if (tieBreak === null) return failure(`eligible challengers cannot be distinguished by the deterministic tie-break: ${challenger.pairId}`);
		dispositions.push({
			pairId: challenger.pairId,
			disposition: "eligible-tie-break-loser",
			rationale: {
				kind: "deterministic-tie-break",
				winnerPairId: selected.value.winner.pairId,
				...tieBreak,
			},
		});
	}
	dispositions.sort((left, right) => compareCodeUnits(left.pairId, right.pairId));
	const body = {
		formatVersion: 1 as const,
		campaign: {
			campaignId: compatibility.value.manifest.campaignId,
			artifactStamp: compatibility.value.manifest.artifactStamp,
			execution: compatibility.value.manifest.execution,
			...(compatibility.value.manifest.campaignPlan === undefined ? {} : { campaignPlan: compatibility.value.manifest.campaignPlan }),
			incumbentPairId: incumbentId,
			corpusSha256: compatibility.value.manifest.corpus.sha256,
			decisionSchemaSha256: compatibility.value.manifest.decisionSchema.sha256,
			seed: compatibility.value.manifest.seed,
			postWarmupRequestLimitMs: compatibility.value.manifest.postWarmupRequestLimitMs,
		},
		pairs,
		skippedPairs,
		comparisons,
		selection: {
			status: "selected" as const,
			alpha: SELECTION_ALPHA,
			winnerPairId: selected.value.winner.pairId,
			reason: null,
			rejections: [...selected.value.rejections].sort((left, right) => compareCodeUnits(left.pairId, right.pairId)),
			dispositions,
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

function tieBreakCriterionLabel(criterion: SelectionTieBreakExplanation["criterion"]): string {
	if (criterion === "correct") return "correct decisions";
	if (criterion === "wrong") return "wrong decisions";
	if (criterion === "halt") return "halts";
	if (criterion === "warm-p95-latency-ms") return "warm p95 latency";
	return "pair ID";
}

function selectionDispositionRow(disposition: ChallengerSelectionDisposition): string {
	if (disposition.disposition === "selected") {
		return `| ${disposition.pairId} | selected | statistically eligible; won deterministic tie-break |`;
	}
	if (disposition.disposition === "ineligible") {
		return `| ${disposition.pairId} | ineligible | ${disposition.rationale.reasons.join(", ")} |`;
	}
	const rationale = disposition.rationale;
	const unit = rationale.criterion === "warm-p95-latency-ms" ? " ms" : "";
	return `| ${disposition.pairId} | eligible tie-break loser | ${tieBreakCriterionLabel(rationale.criterion)}: ${rationale.challengerValue}${unit}; selected ${rationale.winnerPairId}: ${rationale.winnerValue}${unit} |`;
}

export function renderCampaignReport(aggregate: CampaignAggregate): string {
	const rows = aggregate.pairs.map((pair) => {
		const compatibility = `${pair.compatibility.calls} measured; gate ${pair.compatibility.hardGates.passed ? "pass" : "fail"}`;
		const quality = pair.quality.status === "unexecuted"
			? `unexecuted (${pair.quality.reason})`
			: `${pair.quality.overall.calls} measured; ${pair.quality.overall.correct} correct / ${pair.quality.overall.wrong} wrong / ${pair.quality.overall.halt} halt`;
		return `| ${pair.pairId} | ${compatibility} | ${quality} |`;
	});
	const skippedRows = aggregate.skippedPairs.map((pair) => `| ${pair.pairId} | ${pair.modelName} | ${pair.backend} | ${pair.compatibility.reason} |`);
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
	const selectionRationale = aggregate.selection.dispositions.length === 0
		? "No challenger has complete quality evidence, so there is no measured challenger disposition."
		: [
			"| pair | disposition | rationale |",
			"| --- | --- | --- |",
			...aggregate.selection.dispositions.map(selectionDispositionRow),
		].join("\n");
	const selectionOutcome = aggregate.selection.status === "unexecuted"
		? "**Selection outcome: unexecuted.**"
		: `**Selection outcome: ${aggregate.selection.winnerPairId}.**`;
	const selectionSummary = aggregate.selection.status === "unexecuted"
		? aggregate.selection.reason!
		: `Winner: **${aggregate.selection.winnerPairId}** at alpha ${aggregate.selection.alpha}.`;
	const turboQuantSummary = aggregate.selection.status === "unexecuted"
		? "q8_0/turbo4 and q8_0/turbo3 are unexecuted because no selected winner exists."
		: `TurboQuant is outside this primary aggregate; only the selected winner ${aggregate.selection.winnerPairId} may proceed through full q8_0/turbo4 quality and then q8_0/turbo3.`;
	return [
		`# H0 adjudicator-selection campaign: ${aggregate.campaign.campaignId}`,
		"",
		`Artifact stamp: ${aggregate.campaign.artifactStamp} (campaign/destination label only; not execution time).`,
		`Execution boundary: ${aggregate.campaign.execution.date} (${aggregate.campaign.execution.timezone}).`,
		"",
		selectionOutcome,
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
		"### Explicit matrix skips",
		"",
		"Unsupported or unavailable matrix cells remain evidence; they are not missing data.",
		"",
		"| pair | model | backend | reason |",
		"| --- | --- | --- | --- |",
		...skippedRows,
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
		"## Selection rationale",
		"",
		selectionSummary,
		"",
		selectionRationale,
		"",
		"## TurboQuant status",
		"",
		turboQuantSummary,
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
