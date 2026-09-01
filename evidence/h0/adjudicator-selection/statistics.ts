import type { Result, TypedFailure } from "./types.js";

export interface McNemarResult {
	readonly incumbentOnly: number;
	readonly challengerOnly: number;
	readonly bothCorrect: number;
	readonly neitherCorrect: number;
	readonly discordant: number;
	readonly pValue: number | null;
}

export interface HolmInput {
	readonly id: string;
	readonly pValue: number | null;
}

export interface HolmAdjustedPValue extends HolmInput {
	readonly adjustedPValue: number | null;
	readonly rank: number | null;
}

export interface PercentileSummary {
	readonly count: number;
	readonly p50: number | null;
	readonly p95: number | null;
}

function logChoose(n: number, k: number): number {
	let value = 0;
	const smaller = Math.min(k, n - k);
	for (let index = 1; index <= smaller; index += 1) value += Math.log(n - smaller + index) - Math.log(index);
	return value;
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

export function isValidPValue(value: unknown): value is number | null {
	return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1);
}

/** Exact two-sided binomial p-value for McNemar's discordant pairs. */
export function exactTwoSidedBinomial(successes: number, trials: number): Result<number | null, TypedFailure> {
	if (!Number.isInteger(successes) || !Number.isInteger(trials) || successes < 0 || trials < 0 || successes > trials) {
		return statisticsFailure("successes and trials must be non-negative integers with successes <= trials");
	}
	if (trials === 0) return { ok: true, value: null };
	const observed = logChoose(trials, successes) - trials * Math.LN2;
	let probability = 0;
	for (let value = 0; value <= trials; value += 1) {
		const candidate = logChoose(trials, value) - trials * Math.LN2;
		if (candidate <= observed + 1e-12) probability += Math.exp(candidate);
	}
	return { ok: true, value: Math.min(1, probability) };
}

export function pairedExactMcNemar(
	incumbentCorrect: readonly boolean[],
	challengerCorrect: readonly boolean[],
): Result<McNemarResult, TypedFailure> {
	if (!isDenseArray(incumbentCorrect) || !isDenseArray(challengerCorrect) ||
		incumbentCorrect.some((value) => typeof value !== "boolean") ||
		challengerCorrect.some((value) => typeof value !== "boolean")) {
		return statisticsFailure("paired McNemar vectors must contain only booleans");
	}
	if (incumbentCorrect.length !== challengerCorrect.length) {
		return statisticsFailure("paired McNemar vectors must have equal length");
	}
	let incumbentOnly = 0;
	let challengerOnly = 0;
	let bothCorrect = 0;
	let neitherCorrect = 0;
	for (let index = 0; index < incumbentCorrect.length; index += 1) {
		const incumbent = incumbentCorrect[index]!;
		const challenger = challengerCorrect[index]!;
		if (incumbent && challenger) bothCorrect += 1;
		else if (incumbent) incumbentOnly += 1;
		else if (challenger) challengerOnly += 1;
		else neitherCorrect += 1;
	}
	const discordant = incumbentOnly + challengerOnly;
	const pValue = exactTwoSidedBinomial(challengerOnly, discordant);
	if (!pValue.ok) return pValue;
	return { ok: true, value: {
		incumbentOnly,
		challengerOnly,
		bothCorrect,
		neitherCorrect,
		discordant,
		pValue: pValue.value,
	} };
}

/** Holm-Bonferroni correction; null means the paired test had no discordance. */
export function holmAdjust(values: readonly HolmInput[]): Result<HolmAdjustedPValue[], TypedFailure> {
	if (!isDenseArray(values)) return statisticsFailure("Holm inputs must be a dense array");
	for (let index = 0; index < values.length; index += 1) {
		const value = values[index];
		if (!isObject(value) || typeof value.id !== "string" || !isValidPValue(value.pValue)) {
			return statisticsFailure(`Holm input at index ${index} must contain a string id and a null or finite p-value in [0, 1]`);
		}
	}
	const sortable = values
		.map((value, index) => ({ ...value, index }))
		.map((value) => ({ ...value, correctionPValue: value.pValue ?? 1 }))
		.sort((left, right) => left.correctionPValue - right.correctionPValue || left.index - right.index);
	const adjusted = new Map<number, { adjustedPValue: number; rank: number }>();
	let previous = 0;
	let nonNullRank = 0;
	for (let index = 0; index < sortable.length; index += 1) {
		const value = sortable[index]!;
		const correction = value.correctionPValue * (sortable.length - index);
		const adjustedPValue = Math.min(1, Math.max(previous, correction));
		previous = adjustedPValue;
		if (value.pValue !== null) {
			nonNullRank += 1;
			adjusted.set(value.index, { adjustedPValue, rank: nonNullRank });
		}
	}
	return { ok: true, value: values.map((value, index) => {
		const result = adjusted.get(index);
		return result === undefined
			? { ...value, adjustedPValue: null, rank: null }
			: { ...value, ...result };
	}) };
}

function nearestRank(sorted: readonly number[], percentile: number): number | null {
	if (sorted.length === 0) return null;
	return sorted[Math.ceil(percentile * sorted.length) - 1]!;
}

/** Stable nearest-rank p50/p95 summaries for measured warm latencies. */
export function summarizePercentiles(samples: readonly number[]): Result<PercentileSummary, TypedFailure> {
	if (!isDenseArray(samples) || samples.some((sample) => !Number.isFinite(sample) || sample < 0)) {
		return statisticsFailure("latency samples must be finite non-negative numbers");
	}
	const sorted = [...samples].sort((left, right) => left - right);
	return { ok: true, value: { count: sorted.length, p50: nearestRank(sorted, 0.5), p95: nearestRank(sorted, 0.95) } };
}
