export const HARD_GATE_FAILURE_KINDS = [
	"startup",
	"transport",
	"timeout",
	"http",
	"ambiguous-channel",
	"schema",
	"fabricated-citation",
	"response-shape",
] as const;

export type HardGateFailureKind = typeof HARD_GATE_FAILURE_KINDS[number];

export interface CompatibilityGateInput {
	readonly postWarmupLatencyMs: readonly number[];
	readonly failureCounts: Readonly<Record<HardGateFailureKind, number>>;
	readonly requestLimitMs?: number;
}

export interface HardGateEvaluation {
	readonly passed: boolean;
	readonly failures: readonly string[];
	readonly requestLimitMs: number;
}

/** Evaluates the compatibility-only safety gates; 90 seconds is the H0 limit. */
export function evaluateHardGates(input: CompatibilityGateInput): HardGateEvaluation {
	const requestLimitMs = input.requestLimitMs ?? 90_000;
	const failures = HARD_GATE_FAILURE_KINDS
		.filter((kind) => input.failureCounts[kind] > 0)
		.map((kind) => kind as string);
	if (input.postWarmupLatencyMs.length === 0) failures.push("post-warmup-latency-missing");
	else if (input.postWarmupLatencyMs.some((latency) => !Number.isFinite(latency) || latency < 0 || latency > requestLimitMs)) {
		failures.push("post-warmup-latency-limit");
	}
	return { passed: failures.length === 0, failures, requestLimitMs };
}
