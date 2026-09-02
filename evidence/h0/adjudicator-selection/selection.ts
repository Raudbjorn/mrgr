import { CAMPAIGN_ARMS, type CampaignArm, type Result, type TypedFailure } from "./types.js";
import { holmAdjust, isValidPValue, type HolmAdjustedPValue } from "./statistics.js";
import type { HardGateEvaluation } from "./gates.js";

export interface DirectionalComparison {
	readonly challengerOnly: number;
	readonly incumbentOnly: number;
	readonly pValue: number | null;
}

export interface ArmComparison extends DirectionalComparison {
	readonly arm: CampaignArm;
}

export interface SelectionCandidate {
	readonly pairId: string;
	readonly correct: number;
	readonly wrong: number;
	readonly halt: number;
	readonly warmP95LatencyMs: number;
	readonly hardGates: HardGateEvaluation;
	readonly overall: DirectionalComparison;
	readonly arms: readonly ArmComparison[];
}

export interface SelectionRejection {
	readonly pairId: string;
	readonly reasons: readonly string[];
}

export interface SelectionResult {
	readonly winner: SelectionCandidate;
	readonly overallHolm: readonly HolmAdjustedPValue[];
	readonly rejections: readonly SelectionRejection[];
}

export type SelectionTieBreakCriterion = "correct" | "wrong" | "halt" | "warm-p95-latency-ms" | "pair-id";

export interface SelectionTieBreakExplanation {
	readonly criterion: SelectionTieBreakCriterion;
	readonly winnerValue: number | string;
	readonly challengerValue: number | string;
}

interface SelectionTieBreakMeasure {
	readonly criterion: SelectionTieBreakCriterion;
	readonly value: number | string;
	readonly preferred: "higher" | "lower";
}

function isSignificant(pValue: number | null, alpha: number): boolean {
	return pValue !== null && pValue < alpha;
}

function tieBreakMeasures(candidate: SelectionCandidate): readonly SelectionTieBreakMeasure[] {
	return [
		{ criterion: "correct", value: candidate.correct, preferred: "higher" },
		{ criterion: "wrong", value: candidate.wrong, preferred: "lower" },
		{ criterion: "halt", value: candidate.halt, preferred: "lower" },
		{ criterion: "warm-p95-latency-ms", value: candidate.warmP95LatencyMs, preferred: "lower" },
		{ criterion: "pair-id", value: candidate.pairId, preferred: "lower" },
	];
}

function compareTieBreakMeasure(left: SelectionTieBreakMeasure, right: SelectionTieBreakMeasure): number {
	const ascending = typeof left.value === "string" && typeof right.value === "string"
		? compareCodeUnits(left.value, right.value)
		: (left.value as number) - (right.value as number);
	return left.preferred === "higher" ? -ascending : ascending;
}

function compareTieBreak(left: SelectionCandidate, right: SelectionCandidate): number {
	const leftMeasures = tieBreakMeasures(left);
	const rightMeasures = tieBreakMeasures(right);
	for (let index = 0; index < leftMeasures.length; index += 1) {
		const comparison = compareTieBreakMeasure(leftMeasures[index]!, rightMeasures[index]!);
		if (comparison !== 0) return comparison;
	}
	return 0;
}

export function explainSelectionTieBreak(
	winner: SelectionCandidate,
	challenger: SelectionCandidate,
): SelectionTieBreakExplanation | null {
	const winnerMeasures = tieBreakMeasures(winner);
	const challengerMeasures = tieBreakMeasures(challenger);
	for (let index = 0; index < winnerMeasures.length; index += 1) {
		const winnerMeasure = winnerMeasures[index]!;
		const challengerMeasure = challengerMeasures[index]!;
		if (compareTieBreakMeasure(winnerMeasure, challengerMeasure) !== 0) {
			return {
				criterion: winnerMeasure.criterion,
				winnerValue: winnerMeasure.value,
				challengerValue: challengerMeasure.value,
			};
		}
	}
	return null;
}

function compareCodeUnits(left: string, right: string): number {
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index += 1) {
		const difference = left.charCodeAt(index) - right.charCodeAt(index);
		if (difference !== 0) return difference;
	}
	return left.length - right.length;
}

function statisticsFailure(message: string): Result<never, TypedFailure> {
	return { ok: false, error: { kind: "statistics", message } };
}

function isDenseArray(value: unknown): value is unknown[] {
	if (!Array.isArray(value)) return false;
	for (let index = 0; index < value.length; index += 1) {
		if (!(index in value)) return false;
	}
	return true;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
	return isNonNegativeFiniteNumber(value) && Number.isInteger(value);
}

function isDirectionalComparison(value: unknown): value is DirectionalComparison {
	return isObject(value) && isNonNegativeInteger(value.challengerOnly) &&
		isNonNegativeInteger(value.incumbentOnly) && isValidPValue(value.pValue);
}

function isSelectionCandidate(value: unknown): value is SelectionCandidate {
	if (!isObject(value) || typeof value.pairId !== "string" ||
		![value.correct, value.wrong, value.halt].every(isNonNegativeInteger) || !isNonNegativeFiniteNumber(value.warmP95LatencyMs) ||
		!isDirectionalComparison(value.overall) || !isDenseArray(value.arms) || !isObject(value.hardGates) ||
		typeof value.hardGates.passed !== "boolean" || !isDenseArray(value.hardGates.failures) ||
		!value.hardGates.failures.every((failure) => typeof failure === "string") ||
		!isNonNegativeFiniteNumber(value.hardGates.requestLimitMs)) return false;
	if (value.arms.length !== CAMPAIGN_ARMS.length || !value.arms.every((arm) => isObject(arm) && CAMPAIGN_ARMS.includes(arm.arm as CampaignArm) && isDirectionalComparison(arm))) return false;
	return new Set(value.arms.map((arm) => (arm as ArmComparison).arm)).size === CAMPAIGN_ARMS.length;
}

/**
 * Chooses only a statistically superior challenger. Holm applies to the
 * family of overall incumbent comparisons; arm tests are directional guards.
 */
export function selectWinner(input: {
	readonly incumbent: SelectionCandidate;
	readonly challengers: readonly SelectionCandidate[];
	readonly alpha?: number;
}): Result<SelectionResult, TypedFailure> {
	const rawInput: unknown = input;
	if (!isObject(rawInput) || !isSelectionCandidate(rawInput.incumbent) || !isDenseArray(rawInput.challengers) ||
		!rawInput.challengers.every(isSelectionCandidate)) {
		return statisticsFailure("selection input must contain a valid incumbent and dense challenger array");
	}
	const alpha = input.alpha ?? 0.05;
	if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) {
		return statisticsFailure("selection alpha must be a finite number in (0, 1]");
	}
	for (const challenger of input.challengers) {
		for (const arm of challenger.arms) {
			if (!isValidPValue(arm.pValue)) return statisticsFailure(`arm p-value for ${challenger.pairId}/${arm.arm} must be null or a finite number in [0, 1]`);
		}
	}
	const overallHolm = holmAdjust(input.challengers.map((candidate) => ({
		id: candidate.pairId,
		pValue: candidate.overall.pValue,
	})));
	if (!overallHolm.ok) return overallHolm;
	const adjustedByPair = new Map(overallHolm.value.map((result) => [result.id, result]));
	const eligible: SelectionCandidate[] = [];
	const rejections: SelectionRejection[] = [];
	for (const challenger of input.challengers) {
		const reasons: string[] = [];
		if (!challenger.hardGates.passed) {
			for (const failure of challenger.hardGates.failures) reasons.push(`hard-gate:${failure}`);
		}
		const adjusted = adjustedByPair.get(challenger.pairId)?.adjustedPValue ?? null;
		if (challenger.overall.challengerOnly <= challenger.overall.incumbentOnly || !isSignificant(adjusted, alpha)) {
			reasons.push("not-significantly-better-overall");
		}
		for (const arm of challenger.arms) {
			if (arm.incumbentOnly > arm.challengerOnly && isSignificant(arm.pValue, alpha)) {
				reasons.push(`significant-arm-regression:${arm.arm}`);
			}
		}
		if (reasons.length === 0) eligible.push(challenger);
		else rejections.push({ pairId: challenger.pairId, reasons });
	}
	if (eligible.length === 0) return { ok: true, value: { winner: input.incumbent, overallHolm: overallHolm.value, rejections } };
	eligible.sort(compareTieBreak);
	return { ok: true, value: { winner: eligible[0]!, overallHolm: overallHolm.value, rejections } };
}
