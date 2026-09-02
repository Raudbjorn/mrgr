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

const temporaryDirectories: string[] = [];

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
	readonly decision?: (stage: "compatibility" | "quality", pairId: string, ordinal: number) => "keep_ours" | "keep_theirs" | "compose" | "halt";
	readonly latencyMs?: (stage: "compatibility" | "quality", pairId: string, ordinal: number) => number;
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
			stage,
			corpus: { path: "../frozen-triples.jsonl", sha256: sha256(corpus) },
			decisionSchema: { path: "../decision-schema.json", sha256: sha256(schema), value: JSON.parse(schema) },
			seed: 12_648_430,
			postWarmupRequestLimitMs: 90_000,
			incumbentPairId: "incumbent",
			pairs: pairIds.map(campaignPair),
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
					timings: { totalMs: options.latencyMs?.(stage, pairId, ordinal) ?? (pairId === "challenger-b" ? 10 : 20), warm: ordinal !== 0 },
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
			warmLatencyMs: { count: 269, p50: 10, p95: 10 },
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
		});

		const result = await aggregateCampaign({ campaignRoot: fixture.root });

		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.pairs.find((pair) => pair.pairId === "challenger-a")?.quality).toEqual({
			status: "unexecuted",
			reason: "absent-from-quality-manifest",
		});
		expect(result.value.comparisons).toHaveLength(0);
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
