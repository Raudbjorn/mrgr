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

/** Exact two-sided binomial p-value for McNemar's discordant pairs. */
export function exactTwoSidedBinomial(successes: number, trials: number): number | null {
	if (!Number.isInteger(successes) || !Number.isInteger(trials) || successes < 0 || trials < 0 || successes > trials) {
		throw new RangeError("successes and trials must be non-negative integers with successes <= trials");
	}
	if (trials === 0) return null;
	const observed = logChoose(trials, successes) - trials * Math.LN2;
	let probability = 0;
	for (let value = 0; value <= trials; value += 1) {
		const candidate = logChoose(trials, value) - trials * Math.LN2;
		if (candidate <= observed + 1e-12) probability += Math.exp(candidate);
	}
	return Math.min(1, probability);
}

export function pairedExactMcNemar(
	incumbentCorrect: readonly boolean[],
	challengerCorrect: readonly boolean[],
): McNemarResult {
	if (incumbentCorrect.length !== challengerCorrect.length) {
		throw new RangeError("paired McNemar vectors must have equal length");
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
	return {
		incumbentOnly,
		challengerOnly,
		bothCorrect,
		neitherCorrect,
		discordant,
		pValue: exactTwoSidedBinomial(challengerOnly, discordant),
	};
}

/** Holm-Bonferroni correction; null means the paired test had no discordance. */
export function holmAdjust(values: readonly HolmInput[]): HolmAdjustedPValue[] {
	const sortable = values
		.map((value, index) => ({ ...value, index }))
		.filter((value): value is HolmInput & { index: number; pValue: number } => value.pValue !== null)
		.sort((left, right) => left.pValue - right.pValue || left.index - right.index);
	const adjusted = new Map<number, { adjustedPValue: number; rank: number }>();
	let previous = 0;
	for (let index = 0; index < sortable.length; index += 1) {
		const value = sortable[index]!;
		const correction = value.pValue * (sortable.length - index);
		const adjustedPValue = Math.min(1, Math.max(previous, correction));
		previous = adjustedPValue;
		adjusted.set(value.index, { adjustedPValue, rank: index + 1 });
	}
	return values.map((value, index) => {
		const result = adjusted.get(index);
		return result === undefined
			? { ...value, adjustedPValue: null, rank: null }
			: { ...value, ...result };
	});
}

function nearestRank(sorted: readonly number[], percentile: number): number | null {
	if (sorted.length === 0) return null;
	return sorted[Math.ceil(percentile * sorted.length) - 1]!;
}

/** Stable nearest-rank p50/p95 summaries for measured warm latencies. */
export function summarizePercentiles(samples: readonly number[]): PercentileSummary {
	if (samples.some((sample) => !Number.isFinite(sample) || sample < 0)) {
		throw new RangeError("latency samples must be finite non-negative numbers");
	}
	const sorted = [...samples].sort((left, right) => left - right);
	return { count: sorted.length, p50: nearestRank(sorted, 0.5), p95: nearestRank(sorted, 0.95) };
}
