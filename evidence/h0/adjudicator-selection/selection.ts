import type { CampaignArm } from "./types.js";
import { holmAdjust, type HolmAdjustedPValue } from "./statistics.js";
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
		left.warmP95LatencyMs - right.warmP95LatencyMs || left.pairId.localeCompare(right.pairId);
}

/**
 * Chooses only a statistically superior challenger. Holm applies to the
 * family of overall incumbent comparisons; arm tests are directional guards.
 */
export function selectWinner(input: {
	readonly incumbent: SelectionCandidate;
	readonly challengers: readonly SelectionCandidate[];
	readonly alpha?: number;
}): SelectionResult {
	const alpha = input.alpha ?? 0.05;
	const overallHolm = holmAdjust(input.challengers.map((candidate) => ({
		id: candidate.pairId,
		pValue: candidate.overall.pValue,
	})));
	const adjustedByPair = new Map(overallHolm.map((result) => [result.id, result]));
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
	if (eligible.length === 0) return { winner: input.incumbent, overallHolm, rejections };
	eligible.sort(compareTieBreak);
	return { winner: eligible[0]!, overallHolm, rejections };
}
