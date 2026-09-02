import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
	aggregateCampaign,
	campaignIdentityDigest,
	planCampaignPair,
	renderCampaignReport,
	stableAggregateJson,
	type CampaignCallRecord,
	type CampaignManifest,
} from "../../../../evidence/h0/adjudicator-selection/index.js";
import { main as aggregateMain } from "../../../../evidence/h0/_adjudicator_selection_aggregate.js";
import { canonicalStageCompletion, validateCanonicalSelectionAggregateEvidence, validateCanonicalStageCompletionEvidence } from "../../../../evidence/h0/_adjudicator_selection_operator.js";

const temporaryDirectories: string[] = [];
const CHECKED_IN_PLAN_PATH = fileURLToPath(new URL("../../../../evidence/h0/adjudicator-selection/campaign-plan.json", import.meta.url));
const CHECKED_IN_PLAN_SHA256 = "483df37d669cd53074fce1d9cd0ddda4af16a6bc280f3466d56547de21623df7";

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "mrgr-adjudicator-aggregate-"));
	temporaryDirectories.push(directory);
	return directory;
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function corpusTriple(index: number): Record<string, unknown> {
	return {
		triple_key: `triple-${index.toString().padStart(2, "0")}`,
		repository_id: index % 2 === 0 ? "repo-b" : "repo-a",
		merge_sha: index.toString(16).padStart(40, "0"),
		baseline_id: `base-${index}`,
		path: `src/example-${index}.ts`,
		ordinal: index,
		category: "fixture",
		base: "base\n",
		ours: `const value = ${index};\n`,
		theirs: `const value = ${index + 100};\n`,
		// Whitespace differs intentionally: historical normalization still grades keep_ours/compose correct.
		resolution: ` const   value = ${index}; \n`,
		dependency_graph: [],
		dependency_graph_status: "derived",
	};
}

function campaignPair(pairId: string): CampaignManifest["pairs"][number] {
	return {
		pairId,
		endpoint: "http://127.0.0.1:9999",
		model: {
			name: `${pairId}-model`,
			sha256: sha256(`${pairId}-model`),
			ggufQuant: "Q4_K_M",
			ggufMetadata: { architecture: "fixture", parameters: 12_000_000_000 },
		},
		runtime: {
			repository: "https://github.com/Raudbjorn/ggml-llama.cpp",
			commit: "ca41ef399ad791c53e17c5bccc92aa5663287bf4",
			build: "fixture-release",
			backend: "vulkan",
			dirty: false,
		},
		cache: { keyType: "q8_0", valueType: "f16" },
		serverConfiguration: { contextSize: 8192, parallel: 1 },
	};
}

interface FixtureOptions {
	readonly compatibilityPairs?: readonly string[];
	readonly qualityPairs?: readonly string[];
	readonly compatibilitySkippedPairs?: CampaignManifest["skippedPairs"];
	readonly qualitySkippedPairs?: CampaignManifest["skippedPairs"];
	readonly decision?: (stage: "compatibility" | "quality", pairId: string, ordinal: number) => "keep_ours" | "keep_theirs" | "compose" | "halt";
	readonly latencyMs?: (stage: "compatibility" | "quality", pairId: string, ordinal: number) => number;
	readonly allWarm?: boolean;
	readonly coldRecord?: Readonly<{ stage: "compatibility" | "quality"; pairId: string; ordinal: number }>;
}

async function writeCampaignFixture(options: FixtureOptions = {}): Promise<{
	readonly root: string;
	readonly recordPaths: Readonly<Record<string, string>>;
}> {
	const root = await temporaryDirectory();
	const compatibilityPairs = options.compatibilityPairs ?? ["incumbent", "challenger-a", "challenger-b"];
	const qualityPairs = options.qualityPairs ?? compatibilityPairs;
	const corpus = Array.from({ length: 30 }, (_, index) => JSON.stringify(corpusTriple(index + 1))).join("\n") + "\n";
	const schema = JSON.stringify({ type: "object" }) + "\n";
	await writeFile(join(root, "frozen-triples.jsonl"), corpus);
	await writeFile(join(root, "decision-schema.json"), schema);

	const recordPaths: Record<string, string> = {};
	for (const [stage, pairIds] of [["compatibility", compatibilityPairs], ["quality", qualityPairs]] as const) {
		const directory = join(root, stage);
		await mkdir(join(directory, "records"), { recursive: true });
		const manifest: CampaignManifest = {
			campaignId: "fixture-campaign",
			artifactStamp: "2026-09-01",
			execution: { date: "2026-09-02", timezone: "Atlantic/Reykjavik" },
			stage,
			corpus: { path: "../frozen-triples.jsonl", sha256: sha256(corpus) },
			decisionSchema: { path: "../decision-schema.json", sha256: sha256(schema), value: JSON.parse(schema) },
			seed: 12_648_430,
			postWarmupRequestLimitMs: 90_000,
			incumbentPairId: "incumbent",
			pairs: pairIds.map(campaignPair),
			...((stage === "compatibility" ? options.compatibilitySkippedPairs : options.qualitySkippedPairs) === undefined ? {} : { skippedPairs: stage === "compatibility" ? options.compatibilitySkippedPairs : options.qualitySkippedPairs }),
		};
		const manifestPath = join(directory, "manifest.json");
		await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
		for (const pairId of pairIds) {
			const plan = await planCampaignPair({ manifestPath, pairId });
			if (!plan.ok) throw new Error(plan.error.message);
			const records = plan.value.calls.map((call, ordinal): CampaignCallRecord => {
				const decisionKind = options.decision?.(stage, pairId, ordinal) ?? (pairId === "incumbent" ? "keep_theirs" : pairId === "challenger-b" ? "compose" : "keep_ours");
				return {
					campaignId: manifest.campaignId,
					pairId,
					identityDigest: campaignIdentityDigest(plan.value, call),
					model: plan.value.pair.model,
					runtime: {
						repository: plan.value.pair.runtime.repository,
						commit: plan.value.pair.runtime.commit,
						build: plan.value.pair.runtime.build,
						backend: plan.value.pair.runtime.backend,
					},
					cache: plan.value.pair.cache,
					serverConfiguration: plan.value.pair.serverConfiguration,
					promptId: `${call.tripleId}|${call.arm}`,
					tripleId: call.tripleId,
					arm: call.arm,
					repeat: call.repeat,
					temperature: call.temperature,
					seed: call.seed,
					timings: { totalMs: options.latencyMs?.(stage, pairId, ordinal) ?? (pairId === "challenger-b" ? 10 : 20), warm: options.allWarm !== false && !(options.coldRecord?.stage === stage && options.coldRecord.pairId === pairId && options.coldRecord.ordinal === ordinal) },
					tokens: { input: 100, output: 10 },
					decision: { decision: decisionKind, reason: "fixture" },
					citations: [],
					schemaValid: true,
					answerSourceChannel: "content",
					failure: null,
				};
			});
			const recordPath = join(directory, "records", `${pairId}.jsonl`);
			await writeFile(recordPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
			recordPaths[`${stage}/${pairId}`] = recordPath;
		}
	}
	return { root, recordPaths };
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("adjudicator-selection campaign aggregation", () => {
	it("rejects a valid final record that is not newline-committed", async () => {
		const fixture = await writeCampaignFixture();
		const path = fixture.recordPaths["compatibility/challenger-a"]!;
		const journal = await readFile(path);
		expect(journal.at(-1)).toBe(0x0a);
		await writeFile(path, journal.subarray(0, journal.length - 1));

		expect(await aggregateCampaign({ campaignRoot: fixture.root })).toMatchObject({
			ok: false,
			error: { kind: "startup", message: expect.stringContaining("not newline-terminated") },
		});
	});

	it("rejects a blank interior journal line", async () => {
		const fixture = await writeCampaignFixture();
		const path = fixture.recordPaths["compatibility/challenger-a"]!;
		const journal = await readFile(path, "utf8");
		const firstNewline = journal.indexOf("\n");
		expect(firstNewline).toBeGreaterThan(0);
		await writeFile(path, `${journal.slice(0, firstNewline + 1)}\n${journal.slice(firstNewline + 1)}`);

		expect(await aggregateCampaign({ campaignRoot: fixture.root })).toMatchObject({
			ok: false,
			error: { kind: "startup", message: expect.stringContaining("blank line 2") },
		});
	});

	it("never authorizes quality after a complete response-shape-only compatibility run", async () => {
		const fixture = await writeCampaignFixture();
		const path = fixture.recordPaths["compatibility/challenger-a"]!;
		const records = (await readFile(path, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
		await writeFile(path, `${records.map((record) => JSON.stringify({
			...record,
			decision: null,
			citations: [],
			schemaValid: false,
			answerSourceChannel: null,
			failure: { kind: "response-shape", message: "fixture response shape failure" },
		})).join("\n")}\n`);
		const result = await aggregateCampaign({ campaignRoot: fixture.root });
		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("did not pass") } });
	});

	it("accepts finite nonnegative optional prompt and generation timings during aggregation", async () => {
		const fixture = await writeCampaignFixture();
		for (const path of Object.values(fixture.recordPaths)) {
			const records = (await readFile(path, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			records[0].timings = { ...records[0].timings, promptMs: 3.25, generationMs: 4.5 };
			await writeFile(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
		}
		expect(await aggregateCampaign({ campaignRoot: fixture.root })).toMatchObject({ ok: true });
	});

	it("rejects mixed cold/warm record sets in both compatibility and quality", async () => {
		for (const stage of ["compatibility", "quality"] as const) {
			const fixture = await writeCampaignFixture({ coldRecord: { stage, pairId: "challenger-a", ordinal: 7 } });
			const result = await aggregateCampaign({ campaignRoot: fixture.root });
			expect(result, stage).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining(`${stage}/challenger-a`) } });
		}
	});

	it("preserves the two production-template OpenVINO skips in stable JSON and Markdown", async () => {
		const templatePath = fileURLToPath(new URL("../../../../evidence/h0/adjudicator-selection/manifest.compatibility.template.json", import.meta.url));
		const template = JSON.parse(await readFile(templatePath, "utf8")) as CampaignManifest;
		const fixture = await writeCampaignFixture({ compatibilitySkippedPairs: template.skippedPairs, qualitySkippedPairs: template.skippedPairs });

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		if (!result.ok) throw new Error(result.error.message);
		expect(result.value.skippedPairs).toEqual([
			{
				pairId: "gpt-oss-20b-openvino-stateless",
				modelName: "gpt-oss-20b",
				backend: "openvino-stateless",
				compatibility: { status: "unexecuted", reason: expect.stringContaining("Unsupported") },
				quality: { status: "unexecuted", reason: expect.stringContaining("Unsupported") },
			},
			{
				pairId: "incumbent-qwen3-coder-30b-a3b-openvino-stateless",
				modelName: "Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL",
				backend: "openvino-stateless",
				compatibility: { status: "unexecuted", reason: expect.stringContaining("Unsupported") },
				quality: { status: "unexecuted", reason: expect.stringContaining("Unsupported") },
			},
		]);
		expect(JSON.parse(stableAggregateJson(result.value)).skippedPairs).toHaveLength(2);
		expect(renderCampaignReport(result.value)).toContain("gpt-oss-20b-openvino-stateless");
		expect(renderCampaignReport(result.value)).toContain("incumbent-qwen3-coder-30b-a3b-openvino-stateless");
	});

	it("rejects a compatibility skip that disappears from the quality manifest", async () => {
		const skippedPairs = [{ pairId: "unsupported-openvino", modelName: "unsupported-model", backend: "openvino-stateless", reason: "unsupported by pinned runtime" }];
		const fixture = await writeCampaignFixture({ compatibilitySkippedPairs: skippedPairs, qualitySkippedPairs: [] });

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("unsupported-openvino") } });
	});

	it("rejects stale, fabricated, and cross-campaign Turbo selection aggregates against current records", async () => {
		const fixture = await writeCampaignFixture({ allWarm: true });
		const current = await aggregateCampaign({ campaignRoot: fixture.root });
		if (!current.ok) throw new Error(current.error.message);
		expect(validateCanonicalSelectionAggregateEvidence(Buffer.from(stableAggregateJson(current.value)), current.value)).toMatchObject({ ok: true });
		const variants = [
			{ ...current.value, stableHashSha256: "0".repeat(64) },
			{ ...current.value, campaign: { ...current.value.campaign, campaignId: "stale-other-campaign" } },
			{ ...current.value, selection: { ...current.value.selection, winnerPairId: "fabricated-winner" } },
		];
		for (const variant of variants) expect(validateCanonicalSelectionAggregateEvidence(Buffer.from(stableAggregateJson(variant)), current.value)).toMatchObject({ ok: false });
	});

	it("binds completion authorization to the exact current 270-record quality set", async () => {
		const fixture = await writeCampaignFixture({ allWarm: true });
		const plan = await planCampaignPair({ manifestPath: join(fixture.root, "quality", "manifest.json"), pairId: "challenger-a" });
		if (!plan.ok) throw new Error(plan.error.message);
		const current = await canonicalStageCompletion(plan.value);
		if (!current.ok) throw new Error(current.error.message);
		expect(current.value).toMatchObject({ calls: 270, complete: true, recordSetSha256: expect.stringMatching(/^[a-f0-9]{64}$/), stableHashSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
		expect(validateCanonicalStageCompletionEvidence(current.value, current.value)).toMatchObject({ ok: true });
		for (const stale of [
			{ ...current.value, recordSetSha256: "0".repeat(64) },
			{ ...current.value, stableHashSha256: "0".repeat(64) },
			{ ...current.value, campaign: { ...(current.value.campaign as Record<string, unknown>), campaignId: "other-campaign" } },
		]) expect(validateCanonicalStageCompletionEvidence(stale, current.value)).toMatchObject({ ok: false });
	});

	it("rejects an incomplete started pair instead of labelling it unexecuted", async () => {
		const fixture = await writeCampaignFixture();
		const path = fixture.recordPaths["quality/challenger-a"]!;
		const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
		await writeFile(path, lines.slice(0, -1).join("\n") + "\n");

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup" } });
		if (!result.ok) expect(result.error.message).toContain("quality/challenger-a");
	});

	it("rejects mixed record identity and campaign conditions", async () => {
		const fixture = await writeCampaignFixture();
		const path = fixture.recordPaths["quality/challenger-a"]!;
		const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
		const record = JSON.parse(lines[17]!) as CampaignCallRecord;
		lines[17] = JSON.stringify({ ...record, cache: { keyType: "f16", valueType: "f16" } });
		await writeFile(path, lines.join("\n") + "\n");

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup" } });
		if (!result.ok) expect(result.error.message).toBe("existing record identity does not match current pair");
	});

	it("rejects a cross-stage execution-boundary substitution", async () => {
		const fixture = await writeCampaignFixture();
		const path = join(fixture.root, "quality", "manifest.json");
		const manifest = JSON.parse(await readFile(path, "utf8"));
		await writeFile(path, JSON.stringify({ ...manifest, execution: { date: "2026-09-01", timezone: "Atlantic/Reykjavik" } }) + "\n");
		expect(await aggregateCampaign({ campaignRoot: fixture.root })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("execution boundary") } });
	});

	it("rejects a transplanted canonical digest from another planned call", async () => {
		const fixture = await writeCampaignFixture();
		const path = fixture.recordPaths["quality/challenger-a"]!;
		const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
		const first = JSON.parse(lines[0]!) as CampaignCallRecord;
		const second = JSON.parse(lines[1]!) as CampaignCallRecord;
		lines[0] = JSON.stringify({ ...first, identityDigest: second.identityDigest });
		await writeFile(path, lines.join("\n") + "\n");

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: "record identity digest does not match current call" } });
	});

	it("rejects an orphan quality record file for a manifest-absent pair", async () => {
		const fixture = await writeCampaignFixture({
			compatibilityPairs: ["incumbent", "challenger-a"],
			qualityPairs: ["incumbent"],
		});
		await writeFile(
			join(fixture.root, "quality", "records", "challenger-a.jsonl"),
			await readFile(fixture.recordPaths["compatibility/challenger-a"]!, "utf8"),
		);

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup" } });
		if (!result.ok) expect(result.error.message).toContain("quality record file exists for manifest-absent pair challenger-a");
	});

	it("returns typed failures for malformed manifests through the API and CLI", async () => {
		const fixture = await writeCampaignFixture();
		const manifestPath = join(fixture.root, "quality", "manifest.json");
		const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as CampaignManifest;
		await writeFile(manifestPath, JSON.stringify({ ...manifest, pairs: null }) + "\n");

		const result = await aggregateCampaign({ campaignRoot: fixture.root }).catch((error: unknown) => ({ threw: error }));
		const stderr: string[] = [];
		const exitCode = await aggregateMain(["--campaign-root", fixture.root], {
			stdout: () => undefined,
			stderr: (line) => stderr.push(line),
		}).catch(() => -1);

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: "manifest pairs must be a non-empty array" } });
		expect(exitCode).toBe(1);
		expect(JSON.parse(stderr[0]!)).toMatchObject({ kind: "startup", message: "manifest pairs must be a non-empty array" });
	});

	it("rejects a decision schema that exceeds the bounded planning input limit", async () => {
		const fixture = await writeCampaignFixture();
		const oversizedSchema = `${" ".repeat(1_048_577)}{}\n`;
		await writeFile(join(fixture.root, "decision-schema.json"), oversizedSchema);
		for (const stage of ["compatibility", "quality"] as const) {
			const manifestPath = join(fixture.root, stage, "manifest.json");
			const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as CampaignManifest;
			await writeFile(manifestPath, JSON.stringify({
				...manifest,
				decisionSchema: { ...manifest.decisionSchema, sha256: sha256(oversizedSchema) },
			}) + "\n");
		}

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("decision schema exceeds") } });
	});

	it("rejects malformed fabricated-citation state in a started compatibility pair", async () => {
		const fixture = await writeCampaignFixture({
			compatibilityPairs: ["incumbent", "challenger-a"],
			qualityPairs: ["incumbent"],
		});
		const path = fixture.recordPaths["compatibility/challenger-a"]!;
		const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
		const record = JSON.parse(lines[0]!) as CampaignCallRecord;
		lines[0] = JSON.stringify({
			...record,
			failure: { kind: "fabricated-citation", message: "fixture malformed failure" },
		});
		await writeFile(path, lines.join("\n") + "\n");

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup" } });
		if (!result.ok) expect(result.error.message).toBe("existing record has invalid response fields");
	});

	it("rejects whitespace-only failure messages with the runner's strict record contract", async () => {
		const fixture = await writeCampaignFixture({
			compatibilityPairs: ["incumbent", "challenger-a"],
			qualityPairs: ["incumbent"],
		});
		const path = fixture.recordPaths["compatibility/challenger-a"]!;
		const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
		const record = JSON.parse(lines[0]!) as CampaignCallRecord;
		lines[0] = JSON.stringify({
			...record,
			decision: null,
			citations: [],
			schemaValid: false,
			answerSourceChannel: null,
			failure: { kind: "transport", message: "   " },
		});
		await writeFile(path, lines.join("\n") + "\n");

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: "existing record has invalid response fields" } });
	});

	it("derives exact paired outcomes, Holm results, warm latency, and a deterministic winner across challengers", async () => {
		const fixture = await writeCampaignFixture();

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.selection.winnerPairId).toBe("challenger-b");
		expect(result.value.selection.alpha).toBe(0.05);
		expect(result.value.pairs.map((pair) => pair.pairId)).toEqual(["challenger-a", "challenger-b", "incumbent"]);
		expect(result.value.pairs.find((pair) => pair.pairId === "incumbent")?.quality).toMatchObject({
			status: "measured",
			overall: { calls: 270, correct: 0, wrong: 270, halt: 0 },
		});
		expect(result.value.pairs.find((pair) => pair.pairId === "challenger-b")?.quality).toMatchObject({
			status: "measured",
			overall: { calls: 270, correct: 270, wrong: 0, halt: 0 },
			warmLatencyMs: { count: 270, p50: 10, p95: 10 },
		});
		expect(result.value.pairs.find((pair) => pair.pairId === "challenger-b")?.serverConfiguration).toEqual({ contextSize: 8192, parallel: 1 });
		const comparison = result.value.comparisons.find((value) => value.challengerPairId === "challenger-a");
		expect(comparison?.overall).toMatchObject({
			incumbentOnly: 0,
			challengerOnly: 270,
			bothCorrect: 0,
			neitherCorrect: 0,
			discordant: 270,
		});
		expect(comparison?.arms).toHaveLength(3);
		expect(comparison?.arms[0]).toMatchObject({ arm: "hunk-only", incumbentOnly: 0, challengerOnly: 90, discordant: 90 });
		expect(result.value.comparisons.map((value) => value.holmAdjustedPValue)).toEqual([
			expect.any(Number),
			expect.any(Number),
		]);
		expect(result.value.pairs.every((pair) => pair.compatibility.status === "measured")).toBe(true);
		expect(result.value.pairs.every((pair) => pair.compatibility.status !== "measured" || pair.compatibility.hardGates.passed)).toBe(true);
	});

	it("retains the exact disposition of an eligible challenger that loses the deterministic tie-break", async () => {
		const fixture = await writeCampaignFixture();

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		if (!result.ok) throw new Error(result.error.message);
		const aggregateJson = JSON.parse(stableAggregateJson(result.value)) as typeof result.value;
		expect(aggregateJson.selection.dispositions).toEqual([
			{
				pairId: "challenger-a",
				disposition: "eligible-tie-break-loser",
				rationale: {
					kind: "deterministic-tie-break",
					criterion: "warm-p95-latency-ms",
					winnerPairId: "challenger-b",
					winnerValue: 10,
					challengerValue: 20,
				},
			},
			{
				pairId: "challenger-b",
				disposition: "selected",
				rationale: { kind: "statistically-eligible-winner" },
			},
		]);
		const report = renderCampaignReport(result.value);
		expect(report).toContain(
			"| challenger-a | eligible tie-break loser | warm p95 latency: 20 ms; selected challenger-b: 10 ms |",
		);
		expect(report).toContain(
			"| challenger-b | selected | statistically eligible; won deterministic tie-break |",
		);
	});

	it("marks a manifest-designed absent quality pair as unexecuted", async () => {
		const fixture = await writeCampaignFixture({
			compatibilityPairs: ["incumbent", "challenger-a"],
			qualityPairs: ["incumbent"],
			qualitySkippedPairs: [{ pairId: "challenger-a", modelName: "challenger-a-model", backend: "vulkan", reason: "compatibility hard gate failed" }],
		});

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.pairs.find((pair) => pair.pairId === "challenger-a")?.quality).toEqual({
			status: "unexecuted",
			reason: "compatibility hard gate failed",
		});
		expect(result.value.comparisons).toHaveLength(0);
	});

	it("aggregates an all-skipped matrix without inventing a winner or measurements", async () => {
		const checkedInPlan = JSON.parse(await readFile(CHECKED_IN_PLAN_PATH, "utf8")) as { candidates: Array<{ candidateId: string; modelName: string }>; matrix: Array<{ pairId: string; candidateId: string; backend: string }> };
		const skippedPairs = checkedInPlan.matrix.map((row) => ({ pairId: row.pairId, modelName: checkedInPlan.candidates.find((candidate) => candidate.candidateId === row.candidateId)!.modelName, backend: row.backend, reason: "explicit fixture unexecuted reason" }));
		const fixture = await writeCampaignFixture({
			compatibilityPairs: [],
			qualityPairs: [],
			compatibilitySkippedPairs: skippedPairs,
			qualitySkippedPairs: skippedPairs,
		});
		const corpusDescriptor = JSON.stringify({ kind: "frozen-corpus-descriptor", triples: 30 }) + "\n";
		await writeFile(join(fixture.root, "frozen-triples.jsonl"), corpusDescriptor);
		for (const stage of ["compatibility", "quality"] as const) {
			const manifestPath = join(fixture.root, stage, "manifest.json");
			const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as CampaignManifest;
			await writeFile(manifestPath, JSON.stringify({ ...manifest, incumbentPairId: checkedInPlan.matrix[0]!.pairId, campaignPlan: { path: CHECKED_IN_PLAN_PATH, sha256: CHECKED_IN_PLAN_SHA256 }, corpus: { ...manifest.corpus, sha256: sha256(corpusDescriptor) } }, null, 2) + "\n");
		}

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		if (!result.ok) throw new Error(result.error.message);
		expect(result.value.pairs).toEqual([]);
		expect(result.value.skippedPairs).toHaveLength(12);
		expect(result.value.comparisons).toEqual([]);
		expect(result.value.selection).toMatchObject({
			status: "unexecuted",
			winnerPairId: null,
			reason: "Every matrix pair is explicitly unexecuted; no compatibility or quality measurement exists.",
			unexecutedPairIds: expect.arrayContaining(checkedInPlan.matrix.map((row) => row.pairId)),
		});
		const report = renderCampaignReport(result.value);
		expect(report).toContain("**Selection outcome: unexecuted.**");
		expect(report).toContain("Every matrix pair is explicitly unexecuted");
		expect(report).toContain("q8_0/turbo4 and q8_0/turbo3 are unexecuted because no selected winner exists.");
		expect(report).not.toContain("Winner: **null**");
		expect(report).toContain("Artifact stamp: 2026-09-01 (campaign/destination label only; not execution time).");
		expect(report).toContain("Execution boundary: 2026-09-02 (Atlantic/Reykjavik).");
		expect(report).not.toContain("Execution boundary: 2026-09-01");
		await writeFile(join(fixture.root, "frozen-triples.jsonl"), `${corpusDescriptor}changed\n`);
		expect(await aggregateCampaign({ campaignRoot: fixture.root })).toMatchObject({
			ok: false,
			error: { kind: "startup", message: "corpus SHA-256 does not match manifest" },
		});
	});

	it("rejects deleted, substituted, and two-row all-skipped matrices", async () => {
		const plan = JSON.parse(await readFile(CHECKED_IN_PLAN_PATH, "utf8")) as { candidates: Array<{ candidateId: string; modelName: string }>; matrix: Array<{ pairId: string; candidateId: string; backend: string }> };
		const exact = plan.matrix.map((row) => ({ pairId: row.pairId, modelName: plan.candidates.find((candidate) => candidate.candidateId === row.candidateId)!.modelName, backend: row.backend, reason: "unexecuted" }));
		for (const mutated of [exact.slice(0, -1), exact.map((row, index) => index === 3 ? { ...row, pairId: "substituted-row" } : row), exact.slice(0, 2)]) {
			const fixture = await writeCampaignFixture({ compatibilityPairs: [], qualityPairs: [], compatibilitySkippedPairs: mutated, qualitySkippedPairs: mutated });
			for (const stage of ["compatibility", "quality"] as const) {
				const path = join(fixture.root, stage, "manifest.json");
				const manifest = JSON.parse(await readFile(path, "utf8"));
				await writeFile(path, JSON.stringify({ ...manifest, incumbentPairId: plan.matrix[0]!.pairId, campaignPlan: { path: CHECKED_IN_PLAN_PATH, sha256: CHECKED_IN_PLAN_SHA256 } }) + "\n");
			}
			expect(await aggregateCampaign({ campaignRoot: fixture.root })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringMatching(/twelve-cell|matrix row/) } });
		}
	});

	it("renders byte-identical stable JSON and Markdown without volatile timestamps", async () => {
		const fixture = await writeCampaignFixture();
		const first = await aggregateCampaign({ campaignRoot: fixture.root });
		const second = await aggregateCampaign({ campaignRoot: fixture.root });
		if (!first.ok || !second.ok) throw new Error("fixture aggregation failed");

		expect(stableAggregateJson(first.value)).toBe(stableAggregateJson(second.value));
		expect(renderCampaignReport(first.value)).toBe(renderCampaignReport(second.value));
		expect(stableAggregateJson(first.value)).not.toMatch(/generatedAt|generated_at/);
		const report = renderCampaignReport(first.value);
		expect(report).toContain("Measured and unexecuted evidence");
		expect(report).toContain("## Per-arm quality counts");
		expect(report).toContain("| challenger-b | hunk-only | 90 | 90 | 0 | 0 | 0 |");
		expect(report).toContain("## Warm latency");
		expect(report).toContain("The 2026-08-31 result remains historical evidence");
		expect(report).toContain("Whole-H0-artifact research tasks are not the merge-adjudicator selection criterion");
		expect(report).toContain("Any production pin update and any full H0 rerun are separate work");
	});

	it("reports incumbent retention caused by a significant arm regression", async () => {
		const fixture = await writeCampaignFixture({
			compatibilityPairs: ["incumbent", "challenger-a"],
			qualityPairs: ["incumbent", "challenger-a"],
			decision: (stage, pairId, ordinal) => {
				if (stage === "compatibility") return "keep_ours";
				const selectedArm = ordinal % 9 >= 3 && ordinal % 9 <= 5;
				return pairId === "incumbent"
					? (selectedArm ? "keep_ours" : "keep_theirs")
					: (selectedArm ? "keep_theirs" : "keep_ours");
			},
		});
		const result = await aggregateCampaign({ campaignRoot: fixture.root });
		if (!result.ok) throw new Error(result.error.message);

		const report = renderCampaignReport(result.value);

		expect(result.value.selection.winnerPairId).toBe("incumbent");
		expect(result.value.selection.dispositions).toEqual([{
			pairId: "challenger-a",
			disposition: "ineligible",
			rationale: {
				kind: "selection-rejection",
				reasons: ["significant-arm-regression:selected"],
			},
		}]);
		expect(report).toContain("significant-arm-regression:selected");
	});

	it("writes outputs atomically inside the campaign root without modifying the historical report", async () => {
		const fixture = await writeCampaignFixture();
		const historicalPath = fileURLToPath(new URL("../../../../evidence/h0/ADJUDICATOR-SELECTION-2026-08-31.md", import.meta.url));
		const historicalBefore = await readFile(historicalPath);
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await aggregateMain(["--campaign-root", fixture.root], {
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});

		expect(exitCode).toBe(0);
		expect(stderr).toEqual([]);
		expect(JSON.parse(stdout[0]!)).toMatchObject({ winnerPairId: "challenger-b" });
		expect(await readFile(join(fixture.root, "aggregate.json"), "utf8")).toContain('"stableHashSha256"');
		expect(await readFile(join(fixture.root, "report.md"), "utf8")).toContain("# H0 adjudicator-selection campaign");
		expect(sha256(await readFile(historicalPath))).toBe(sha256(historicalBefore));
	});
});
