import type { CampaignArm, Result, TypedFailure } from "./types.js";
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

function isSignificant(pValue: number | null, alpha: number): boolean {
	return pValue !== null && pValue < alpha;
}

function compareTieBreak(left: SelectionCandidate, right: SelectionCandidate): number {
	return right.correct - left.correct || left.wrong - right.wrong || left.halt - right.halt ||
		left.warmP95LatencyMs - right.warmP95LatencyMs || compareCodeUnits(left.pairId, right.pairId);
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

/**
 * Chooses only a statistically superior challenger. Holm applies to the
 * family of overall incumbent comparisons; arm tests are directional guards.
 */
export function selectWinner(input: {
	readonly incumbent: SelectionCandidate;
	readonly challengers: readonly SelectionCandidate[];
	readonly alpha?: number;
}): Result<SelectionResult, TypedFailure> {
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
