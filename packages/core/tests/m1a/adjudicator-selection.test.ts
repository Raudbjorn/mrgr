import { describe, expect, it } from "vitest";

import {
	CAMPAIGN_ARMS,
	evaluateHardGates,
	holmAdjust,
	normalizeResponse,
	pairedExactMcNemar,
	parseSourceTags,
	selectWinner,
	summarizePercentiles,
	validateDecision,
	type SelectionCandidate,
} from "../../../../evidence/h0/adjudicator-selection/index.js";

describe("decision contract", () => {
	it("rejects an invalid enum, extra field, and overlong reason", () => {
		expect(validateDecision({ decision: "choose_both", reason: "x" }).ok).toBe(false);
		expect(validateDecision({ decision: "compose", reason: "x", extra: true }).ok).toBe(false);
		expect(validateDecision({ decision: "compose", reason: "x".repeat(801) }).ok).toBe(false);
	});
});

describe("response normalization", () => {
	it("prefers non-empty content over reasoning_content", () => {
		const result = normalizeResponse({
			message: {
				content: '{"decision":"keep_ours","reason":"content"}',
				reasoning_content: '{"decision":"keep_theirs","reason":"ignored"}',
			},
		});
		expect(result).toEqual({
			ok: true,
			value: {
				channel: "content",
				text: '{"decision":"keep_ours","reason":"content"}',
			},
		});
	});

	it("promotes exactly one schema-valid object from reasoning_content, including braces in a JSON string", () => {
		const result = normalizeResponse({
			message: {
				content: "",
				reasoning_content: 'thinking {"decision":"compose","reason":"literal { brace } is fine"} done',
			},
		});
		expect(result).toEqual({
			ok: true,
			value: {
				channel: "reasoning_content",
				text: '{"decision":"compose","reason":"literal { brace } is fine"}',
				decision: { decision: "compose", reason: "literal { brace } is fine" },
			},
		});
	});

	it("finds a valid object after malformed reasoning braces without treating an embedded valid object as a choice", () => {
		const result = normalizeResponse({
			message: {
				reasoning_content: 'broken { not JSON then {"decision":"halt","reason":"the only decision"}',
			},
		});
		expect(result).toMatchObject({
			ok: true,
			value: { channel: "reasoning_content", decision: { decision: "halt" } },
		});
	});

	it("rejects zero and multiple schema-valid reasoning objects", () => {
		expect(
			normalizeResponse({ message: { reasoning_content: '{"decision":"nope","reason":"x"}' } }),
		).toMatchObject({ ok: false, error: { kind: "schema" } });
		expect(
			normalizeResponse({
				message: {
					reasoning_content: '{"decision":"compose","reason":"one"} {"decision":"halt","reason":"two"}',
				},
			}),
		).toMatchObject({ ok: false, error: { kind: "ambiguous-channel" } });
	});

	it("keeps HTTP and transport failures as typed errors", () => {
		const failure = { kind: "http" as const, message: "503 Service Unavailable" };
		expect(
			normalizeResponse({
				transportFailure: failure,
				message: { content: '{"decision":"compose","reason":"must not mask failure"}' },
			}),
		).toEqual({ ok: false, error: failure });
	});
});

describe("source tags", () => {
	it("normalizes comma-separated source tags without loosening tag syntax", () => {
		expect(parseSourceTags("[source: one , two] and [source:three]")).toEqual(["one", "two", "three"]);
		expect(parseSourceTags("[Source:four] [source:]" )).toEqual([]);
	});
});

describe("selection statistics", () => {
	it("calculates paired exact McNemar results from known discordant pairs", () => {
		const result = pairedExactMcNemar(
			[false, false, false, false, false, true],
			[true, true, true, true, true, true],
		);
		expect(result).toMatchObject({ ok: true, value: { challengerOnly: 5, incumbentOnly: 0, discordant: 5 } });
		if (!result.ok) return;
		expect(result.value.pValue).toBeCloseTo(0.0625, 12);
	});

	it("applies Holm adjustment in p-value order while retaining input identities", () => {
		const result = holmAdjust([
			{ id: "middle", pValue: 0.03 },
			{ id: "small", pValue: 0.01 },
			{ id: "large", pValue: 0.04 },
		]);
		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value).toEqual([
			{ id: "middle", pValue: 0.03, adjustedPValue: 0.06, rank: 2 },
			{ id: "small", pValue: 0.01, adjustedPValue: 0.03, rank: 1 },
			{ id: "large", pValue: 0.04, adjustedPValue: 0.06, rank: 3 },
		]);
	});

	it("counts no-discordance nulls as p=1 in the Holm correction family", () => {
		const result = holmAdjust([
			{ id: "no-discordance", pValue: null },
			{ id: "challenger", pValue: 0.04 },
		]);
		expect(result).toEqual({
			ok: true,
			value: [
				{ id: "no-discordance", pValue: null, adjustedPValue: null, rank: null },
				{ id: "challenger", pValue: 0.04, adjustedPValue: 0.08, rank: 1 },
			],
		});
	});

	it("summarizes percentile latencies with a deterministic nearest-rank rule", () => {
		expect(summarizePercentiles([30, 10, 20, 40, 50])).toEqual({
			ok: true,
			value: { count: 5, p50: 30, p95: 50 },
		});
	});

	it("returns typed failures for malformed paired vectors, p-values, and latency samples", () => {
		expect(pairedExactMcNemar([true], [true, false])).toMatchObject({ ok: false, error: { kind: "statistics" } });
		expect(
			pairedExactMcNemar(["not-a-boolean"] as unknown as boolean[], [true]),
		).toMatchObject({ ok: false, error: { kind: "statistics" } });
		expect(holmAdjust([{ id: "bad-p", pValue: 1.01 }])).toMatchObject({ ok: false, error: { kind: "statistics" } });
		expect(summarizePercentiles([Number.NaN])).toMatchObject({ ok: false, error: { kind: "statistics" } });
	});

	it("rejects null Holm entries and sparse statistical arrays as typed failures", () => {
		const sparseMcNemar = new Array<boolean>(1);
		const sparseLatency = new Array<number>(1);
		expect(holmAdjust([null] as unknown as { id: string; pValue: number | null }[])).toMatchObject({
			ok: false,
			error: { kind: "statistics" },
		});
		expect(pairedExactMcNemar(sparseMcNemar, [true])).toMatchObject({ ok: false, error: { kind: "statistics" } });
		expect(summarizePercentiles(sparseLatency)).toMatchObject({ ok: false, error: { kind: "statistics" } });
	});
});

const passingGates = {
	postWarmupLatencyMs: [89_999],
	failureCounts: {
		startup: 0,
		transport: 0,
		timeout: 0,
		http: 0,
		"ambiguous-channel": 0,
		schema: 0,
		"fabricated-citation": 0,
		"response-shape": 0,
	},
} as const;

const exactArmComparisons = CAMPAIGN_ARMS.map((arm) => ({
	arm,
	challengerOnly: 8,
	incumbentOnly: 0,
	pValue: 0.001,
}));

function candidate(
	pairId: string,
	overrides: Partial<SelectionCandidate> = {},
): SelectionCandidate {
	return {
		pairId,
		correct: 10,
		wrong: 5,
		halt: 2,
		warmP95LatencyMs: 10,
		hardGates: evaluateHardGates(passingGates),
		overall: { challengerOnly: 8, incumbentOnly: 0, pValue: 0.001 },
		arms: exactArmComparisons,
		...overrides,
	};
}

describe("winner selection", () => {
	it("requires exactly the three unique campaign arms and integer counts", () => {
		const malformed = [
			candidate("empty-arms", { arms: [] }),
			candidate("missing-arm", { arms: exactArmComparisons.slice(0, 2) }),
			candidate("duplicate-arm", { arms: [exactArmComparisons[0]!, exactArmComparisons[0]!, exactArmComparisons[2]!] }),
			candidate("malformed-arm", { arms: [{ ...exactArmComparisons[0]!, arm: "unknown" }, ...exactArmComparisons.slice(1)] as unknown as SelectionCandidate["arms"] }),
			candidate("negative-count", { wrong: -1 }),
			candidate("fractional-count", { correct: 10.5 }),
			candidate("fractional-discordance", { overall: { challengerOnly: 1.5, incumbentOnly: 0, pValue: 0.5 } }),
		];
		for (const challenger of malformed) {
			expect(selectWinner({ incumbent: candidate("incumbent"), challengers: [challenger] }), challenger.pairId).toMatchObject({
				ok: false,
				error: { kind: "statistics" },
			});
		}
	});

	it("treats response-shape failures as compatibility hard-gate failures", () => {
		const result = evaluateHardGates({
			...passingGates,
			failureCounts: { ...passingGates.failureCounts, "response-shape": 18 },
		});
		expect(result).toEqual({
			passed: false,
			failures: ["response-shape"],
			requestLimitMs: 90_000,
		});
	});

	it("returns a typed failure for sparse challenger input", () => {
		const sparseChallengers = new Array<SelectionCandidate>(1);
		expect(selectWinner({ incumbent: candidate("incumbent"), challengers: sparseChallengers })).toMatchObject({
			ok: false,
			error: { kind: "statistics" },
		});
	});

	it("rejects a malformed hard-gate record before selection", () => {
		const result = selectWinner({
			incumbent: candidate("incumbent"),
			challengers: [candidate("missing-limit", {
				hardGates: { passed: true, failures: [] } as unknown as ReturnType<typeof evaluateHardGates>,
			})],
		});
		expect(result).toMatchObject({ ok: false, error: { kind: "statistics" } });
	});

	it("blocks replacement for an arm regression", () => {
		const result = selectWinner({
			incumbent: candidate("incumbent"),
			challengers: [
				candidate("regresses-selected", {
					arms: exactArmComparisons.map((arm) => arm.arm === "selected"
						? { ...arm, challengerOnly: 0, incumbentOnly: 6, pValue: 0.03125 }
						: arm),
				}),
			],
		});
		expect(result).toMatchObject({ ok: true, value: { winner: { pairId: "incumbent" } } });
		if (!result.ok) return;
		expect(result.value.rejections[0]?.reasons).toContain("significant-arm-regression:selected");
	});

	it("blocks replacement when a hard gate fails", () => {
		const result = selectWinner({
			incumbent: candidate("incumbent"),
			challengers: [
				candidate("has-http-failure", {
					hardGates: evaluateHardGates({
						...passingGates,
						failureCounts: { ...passingGates.failureCounts, http: 1 },
					}),
				}),
			],
		});
		expect(result).toMatchObject({ ok: true, value: { winner: { pairId: "incumbent" } } });
		if (!result.ok) return;
		expect(result.value.rejections[0]?.reasons).toContain("hard-gate:http");
	});

	it("retains the incumbent when no challenger is significantly better", () => {
		const result = selectWinner({
			incumbent: candidate("incumbent"),
			challengers: [candidate("not-significant", { overall: { challengerOnly: 5, incumbentOnly: 0, pValue: 0.0625 } })],
		});
		expect(result).toMatchObject({ ok: true, value: { winner: { pairId: "incumbent" } } });
		if (!result.ok) return;
		expect(result.value.rejections[0]?.reasons).toContain("not-significantly-better-overall");
	});

	it("retains the incumbent when a no-discordance challenger makes 0.04 adjust to 0.08", () => {
		const result = selectWinner({
			incumbent: candidate("incumbent"),
			challengers: [
				candidate("no-discordance", { overall: { challengerOnly: 0, incumbentOnly: 0, pValue: null } }),
				candidate("adjusted-out", { overall: { challengerOnly: 6, incumbentOnly: 0, pValue: 0.04 } }),
			],
		});
		expect(result).toMatchObject({
			ok: true,
			value: { winner: { pairId: "incumbent" }, overallHolm: expect.arrayContaining([
				expect.objectContaining({ id: "adjusted-out", adjustedPValue: 0.08 }),
			]) },
		});
	});

	it("uses correctness, wrong decisions, halts, then warm p95 latency as the tie-break order", () => {
		const result = selectWinner({
			incumbent: candidate("incumbent"),
			challengers: [
				candidate("lower-correct", { correct: 11, wrong: 0, halt: 0, warmP95LatencyMs: 1 }),
				candidate("more-wrong", { correct: 12, wrong: 2, halt: 0, warmP95LatencyMs: 1 }),
				candidate("more-halts", { correct: 12, wrong: 1, halt: 2, warmP95LatencyMs: 1 }),
				candidate("slower", { correct: 12, wrong: 1, halt: 1, warmP95LatencyMs: 20 }),
				candidate("winner", { correct: 12, wrong: 1, halt: 1, warmP95LatencyMs: 10 }),
			],
		});
		expect(result).toMatchObject({ ok: true, value: { winner: { pairId: "winner" } } });
	});

	it("uses a code-unit pair-id fallback when every stated tie-break is equal", () => {
		const result = selectWinner({
			incumbent: candidate("incumbent"),
			challengers: [
				candidate("ä", { correct: 12, wrong: 1, halt: 1, warmP95LatencyMs: 10 }),
				candidate("z", { correct: 12, wrong: 1, halt: 1, warmP95LatencyMs: 10 }),
			],
		});
		expect(result).toMatchObject({ ok: true, value: { winner: { pairId: "z" } } });
	});
});
