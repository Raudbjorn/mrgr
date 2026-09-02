import { createHash } from "node:crypto";
import { fsyncSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { mkdtemp, mkdir, readFile, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
	campaignPairIdentityDigest,
	loadCampaignManifest,
	planCampaignPair,
	runCampaignPair,
	type CampaignManifest,
} from "../../../../evidence/h0/adjudicator-selection/runner.js";
import { buildCampaignMessages } from "../../../../evidence/h0/adjudicator-selection/prompts.js";
import { main as campaignRunnerMain } from "../../../../evidence/h0/_adjudicator_selection_runner.js";
import { CAMPAIGN_ARMS, type CampaignCallRecord } from "../../../../evidence/h0/adjudicator-selection/types.js";
import * as operatorCliModule from "../../../../evidence/h0/_adjudicator_selection_operator.js";

const temporaryDirectories: string[] = [];

async function fixtureDirectory(): Promise<string> {
	const directory = await mkdtemp("/tmp/mrgr-adjudicator-campaign-");
	temporaryDirectories.push(directory);
	return directory;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function triple(id: number): Record<string, unknown> {
	return {
		triple_key: `triple-${id}`,
		repository_id: id % 2 === 0 ? "repo-b" : "repo-a",
		merge_sha: id.toString(16).padStart(40, "0"),
		baseline_id: `base-${id}`,
		path: "src/example.ts",
		ordinal: id,
		category: "fixture",
		base: "base",
		ours: `ours ${id}\n`,
		theirs: `theirs ${id}\n`,
		resolution: "resolved\n",
		dependency_graph: ["ours:src/near.ts", "theirs:lib/far.ts"],
		dependency_graph_status: "derived",
	};
}

async function writeFixtureManifest(
	directory: string,
	stage: "compatibility" | "quality",
	endpoint = "http://127.0.0.1:9999",
): Promise<{ manifestPath: string; manifest: CampaignManifest }> {
	const corpus = Array.from({ length: 30 }, (_, index) => JSON.stringify(triple(index + 1))).join("\n") + "\n";
	const schema = JSON.stringify({ type: "object" }) + "\n";
	const corpusPath = join(directory, "frozen-triples.jsonl");
	const schemaPath = join(directory, "decision-schema.json");
	await writeFile(corpusPath, corpus);
	await writeFile(schemaPath, schema);
	const manifest: CampaignManifest = {
		campaignId: "fixture-campaign",
		artifactStamp: "2026-09-01",
		execution: { date: "2026-09-02", timezone: "Atlantic/Reykjavik" },
		stage,
		corpus: { path: "frozen-triples.jsonl", sha256: sha256(corpus) },
		decisionSchema: { path: "decision-schema.json", sha256: sha256(schema), value: JSON.parse(schema) },
		seed: 12_648_430,
		postWarmupRequestLimitMs: 90_000,
		incumbentPairId: "incumbent",
		pairs: ["incumbent", "challenger"].map((pairId) => ({
			pairId,
			endpoint,
			model: { name: `${pairId}-model`, sha256: "a".repeat(64), ggufQuant: "Q4_K_M", ggufMetadata: { architecture: "fixture" } },
			runtime: {
				repository: "https://github.com/Raudbjorn/ggml-llama.cpp",
				commit: "ca41ef399ad791c53e17c5bccc92aa5663287bf4",
				build: "fixture-build",
				backend: "vulkan",
				dirty: false,
			},
			cache: { keyType: "q8_0", valueType: "f16" },
			serverConfiguration: { ctxSize: 8192 },
		})),
	};
	const manifestPath = join(directory, "manifest.json");
	await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
	return { manifestPath, manifest };
}

async function fixtureServer(): Promise<{
	endpoint: string;
	bodies: unknown[];
	close: () => Promise<void>;
}> {
	return fixtureServerResponse();
}

async function fixtureServerResponse(options: {
	status?: number;
	payload?: unknown;
	delayMs?: number;
	endlessBody?: boolean;
} = {}): Promise<{
	endpoint: string;
	bodies: unknown[];
	close: () => Promise<void>;
}> {
	const bodies: unknown[] = [];
	const sockets = new Set<Socket>();
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		if (options.delayMs !== undefined) await new Promise<void>((resolve) => setTimeout(resolve, options.delayMs));
		response.writeHead(options.status ?? 200, { "content-type": "application/json" });
		if (options.endlessBody === true) {
			const interval = setInterval(() => response.write("x"), 1);
			request.on("close", () => clearInterval(interval));
			return;
		}
		response.end(JSON.stringify(options.payload ?? {
			choices: [{ message: { content: '{"decision":"compose","reason":"fixture response"}' } }],
			usage: { prompt_tokens: 12, completion_tokens: 3 },
		}));
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fixture server did not bind a TCP port");
	return {
		endpoint: `http://127.0.0.1:${address.port}`,
		bodies,
		close: async () => {
			for (const socket of sockets) socket.destroy();
			return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		},
	};
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("adjudicator selection campaign runner", () => {
	it("rejects the exact all-skipped campaign manifest for execution while aggregation-only loading accepts it", async () => {
		const manifestPath = fileURLToPath(new URL("../../../../evidence/h0/adjudicator-selection/2026-09-01-local-arc-a770-ca41ef399ad7/compatibility/manifest.json", import.meta.url));
		expect(await loadCampaignManifest(manifestPath)).toMatchObject({ ok: false, error: { kind: "startup", message: "manifest pairs must be a non-empty array" } });
		expect(await loadCampaignManifest(manifestPath, true, true)).toMatchObject({ ok: true, value: { pairs: [], skippedPairs: expect.any(Array) } });
		const directory = await fixtureDirectory();
		for (const campaignPlan of [{ path: "../../campaign-plan.json", sha256: "0".repeat(64) }, { path: "/tmp/substituted-plan.json", sha256: "483df37d669cd53074fce1d9cd0ddda4af16a6bc280f3466d56547de21623df7" }]) {
			const path = join(directory, "manifest.json");
			const exact = JSON.parse(await readFile(manifestPath, "utf8"));
			await writeFile(path, JSON.stringify({ ...exact, campaignPlan }) + "\n");
			expect(await loadCampaignManifest(path, true, true)).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("exact checked-in campaign plan") } });
		}
	});
	it("rejects a symlinked records directory before direct-runner lock or record mutation", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "compatibility");
		await symlink("/usr", join(directory, "records"));

		const result = await runCampaignPair({ manifestPath, pairId: "challenger" });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringMatching(/symbolic|protected/i) } });
		await expect(readFile("/usr/challenger.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
		await expect(readFile("/usr/challenger.jsonl.lock")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects a record-file symlink inserted after locking and before append", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "compatibility");
		const protectedTarget = `/usr/mrgr-adjudicator-must-not-write-${process.pid}`;
		let replaced = false;
		const result = await runCampaignPair({
			manifestPath,
			pairId: "challenger",
			fetchImpl: async () => {
				if (!replaced) {
					replaced = true;
					await symlink(protectedTarget, join(directory, "records", "challenger.jsonl"));
				}
				return new Response(JSON.stringify({ choices: [{ message: { content: '{"decision":"halt","reason":"fixture"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
			},
		});

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringMatching(/symbolic|protected/i) } });
		await expect(readFile(protectedTarget)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects a records-directory component replaced after locking and before append", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "compatibility");
		const recordsDirectory = join(directory, "records");
		let replaced = false;
		const result = await runCampaignPair({
			manifestPath,
			pairId: "challenger",
			fetchImpl: async () => {
				if (!replaced) {
					replaced = true;
					await rename(recordsDirectory, `${recordsDirectory}-held`);
					await symlink("/usr", recordsDirectory);
				}
				return new Response(JSON.stringify({ choices: [{ message: { content: '{"decision":"halt","reason":"fixture"}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
			},
		});

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringMatching(/symbolic|protected/i) } });
		await expect(readFile("/usr/challenger.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("plans the exact deterministic 18-call compatibility workload without contacting the endpoint", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "compatibility");

		const result = await planCampaignPair({ manifestPath, pairId: "challenger" });

		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.calls).toHaveLength(18);
		expect(new Set(result.value.calls.map((call) => call.tripleId)).size).toBe(6);
		expect(Array.from(new Set(result.value.calls.map((call) => call.tripleId)))).toEqual([
			"triple-21", "triple-9", "triple-23", "triple-18", "triple-30", "triple-16",
		]);
		expect(result.value.calls.map((call) => call.temperature)).toEqual(Array(18).fill(0));
	});

	it("plans the exact 270-call quality workload", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "quality");

		const result = await runCampaignPair({ manifestPath, pairId: "challenger", dryRun: true });
		const plan = await planCampaignPair({ manifestPath, pairId: "challenger" });

		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		if (!plan.ok) return;
		expect(result.value.planned).toBe(270);
		expect(result.value.completed).toBe(0);
		expect(result.value.skipped).toBe(0);
		const triples = ["triple-1", "triple-3", "triple-5", "triple-7", "triple-9", "triple-11", "triple-13", "triple-15", "triple-17", "triple-19", "triple-21", "triple-23", "triple-25", "triple-27", "triple-29", "triple-2", "triple-4", "triple-6", "triple-8", "triple-10", "triple-12", "triple-14", "triple-16", "triple-18", "triple-20", "triple-22", "triple-24", "triple-26", "triple-28", "triple-30"];
		const expected = triples.flatMap((tripleId) => CAMPAIGN_ARMS.flatMap((arm) => [
			{ tripleId, arm, repeat: 1, temperature: 0, seed: 12_648_431 },
			{ tripleId, arm, repeat: 2, temperature: 0.5, seed: 12_648_432 },
			{ tripleId, arm, repeat: 3, temperature: 0.9, seed: 12_648_433 },
		]));
		expect(result.value.planned).toBe(expected.length);
		expect(plan.value.calls.map(({ tripleId, arm, repeat, temperature, seed }) => ({ tripleId, arm, repeat, temperature, seed }))).toEqual(expected);
	});

	it("matches the historical prompt bytes for every model arm", () => {
		const promptTriple = {
			triple_key: "prompt-triple",
			repository_id: "fixture-repository",
			merge_sha: "a".repeat(40),
			path: "src/prompt.ts",
			category: "fixture",
			ours: "ours hunk\n",
			theirs: "theirs hunk\n",
			preimage_ours: "whole ours\n",
			preimage_theirs: "whole theirs\n",
			dependency_graph: ["ours:src/near.ts", "theirs:lib/far.ts"],
			dependency_graph_status: "derived" as const,
		};
		const system = "You are a code-merge conflict adjudicator. You will be shown a git conflict (with a base, ours, and theirs side).\n" +
			"Reply with STRICT JSON only — no prose outside the JSON. Shape:\n" +
			'{"decision":"keep_ours|keep_theirs|compose|halt","reason":"<<=200 tokens>"}\n' +
			"Halt is opt-in: choose it if the conflict is unresolvable from the provided evidence alone. " +
			"If you quote evidence, tag it as [source:<id>] using ONLY an id listed in the CITABLE_IDS block. " +
			'"ours", "theirs", "base", and section markers like <<CONFLICT_HUNK>> are structural labels, not ' +
			"evidence ids — never cite them. If nothing in CITABLE_IDS applies, omit the [source:...] tag entirely.\n" +
			"Stop your reply at the closing brace.";
		const header = "Repository: fixture-repository\nMerge: " + "a".repeat(40) + "\nPath: src/prompt.ts\nTriple: prompt-triple\nCategory: fixture\n\n";
		const hunk = "<<CONFLICT_HUNK>>\n<<<<<<< ours\nours hunk\n=======\ntheirs hunk\n>>>>>>>\n<<END_HUNK>>\n\nDecide. Reply with strict JSON only.";
		const citable = "\n\n<<CITABLE_IDS>>\nOnly these may be cited as [source:<id>]: prompt-triple, ours:src/near.ts, theirs:lib/far.ts\n\"ours\" and \"theirs\" are NOT valid ids — they label merge sides, not evidence.\n<<END_CITABLE_IDS>>";
		const expectedUsers = {
			"hunk-only": header + hunk.replace("\n\nDecide", "\n\nDecide") + citable.replace(", ours:src/near.ts, theirs:lib/far.ts", ""),
			selected: header + "<<DEPENDENCY_LIST>>\nours:src/near.ts\ntheirs:lib/far.ts<<END_DEPENDENCY>>\n\n" + hunk + "\nDecide. Consult the dependency list if it helps." + citable,
			"full-bundle": header + "<<FILE_FULL_PREIMAGE (ours side)>>\nwhole ours\n\n<<END_PREIMAGE_OURS>>\n<<FILE_FULL_PREIMAGE (theirs side)>>\nwhole theirs\n\n<<END_PREIMAGE_THEIRS>>\n<<DEPENDENCY_LIST>>\nours:src/near.ts\ntheirs:lib/far.ts<<END_DEPENDENCY>>\n\n" + hunk + "\nDecide. Reply with strict JSON only." + citable,
		} as const;
		for (const arm of CAMPAIGN_ARMS) {
			expect(buildCampaignMessages(promptTriple, arm).messages).toEqual([
				{ role: "system", content: system },
				{ role: "user", content: expectedUsers[arm] },
			]);
		}
	});

	it("refuses a workload whose planned record keys are duplicates", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath, manifest } = await writeFixtureManifest(directory, "compatibility");
		const duplicateCorpus = Array.from({ length: 30 }, (_, index) => JSON.stringify({ ...triple(index + 1), triple_key: "duplicate" })).join("\n") + "\n";
		await writeFile(join(directory, "frozen-triples.jsonl"), duplicateCorpus);
		await writeFile(manifestPath, JSON.stringify({ ...manifest, corpus: { ...manifest.corpus, sha256: sha256(duplicateCorpus) } }) + "\n");

		const result = await planCampaignPair({ manifestPath, pairId: "challenger" });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: "planned workload has duplicate record key" } });
	});

	it("refuses missing or dirty identities, a non-loopback endpoint, an unknown pair, and a missing incumbent", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath, manifest } = await writeFixtureManifest(directory, "compatibility");
		const invalidManifests: CampaignManifest[] = [
			{ ...manifest, incumbentPairId: "absent" },
			{ ...manifest, incumbentPairId: "skipped-incumbent", skippedPairs: [{ pairId: "skipped-incumbent", modelName: "unavailable", backend: "sycl", reason: "fixture unavailable" }] },
			{ ...manifest, pairs: manifest.pairs.map((pair, index) => index === 0 ? { ...pair, endpoint: "http://192.0.2.1:8080" } : pair) },
			{ ...manifest, pairs: manifest.pairs.map((pair, index) => index === 0 ? { ...pair, model: { ...pair.model, sha256: "" } } : pair) },
			{ ...manifest, pairs: manifest.pairs.map((pair, index) => index === 0 ? { ...pair, runtime: { ...pair.runtime, dirty: true } } : pair) },
		];
		for (const invalid of invalidManifests) {
			await writeFile(manifestPath, JSON.stringify(invalid) + "\n");
			expect(await planCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup" } });
		}
		await writeFile(manifestPath, JSON.stringify(manifest) + "\n");
		expect(await planCampaignPair({ manifestPath, pairId: "absent" })).toMatchObject({ ok: false, error: { kind: "startup", message: "unknown pair id: absent" } });
	});

	it("bounds manifest and decision-schema reads before planning", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath, manifest } = await writeFixtureManifest(directory, "compatibility");
		await writeFile(manifestPath, `${JSON.stringify(manifest)}${" ".repeat(1_048_577)}`);

		expect(await planCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({
			ok: false,
			error: { kind: "startup", message: expect.stringContaining("manifest exceeds") },
		});

		const oversizedSchema = `${" ".repeat(1_048_577)}{}\n`;
		await writeFile(join(directory, "decision-schema.json"), oversizedSchema);
		await writeFile(manifestPath, JSON.stringify({
			...manifest,
			decisionSchema: { ...manifest.decisionSchema, sha256: sha256(oversizedSchema) },
		}) + "\n");

		expect(await planCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({
			ok: false,
			error: { kind: "startup", message: expect.stringContaining("decision schema exceeds") },
		});
	});

	it("sends the model request schema and atomically records one isolated compatibility pair", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);

			const result = await runCampaignPair({ manifestPath, pairId: "challenger" });

			expect(result).toMatchObject({ ok: true });
			if (!result.ok) return;
			expect(result.value).toMatchObject({ planned: 18, completed: 18, skipped: 0 });
			expect(server.bodies).toHaveLength(18);
			expect(server.bodies[0]).toMatchObject({
			model: "challenger-model",
			max_tokens: 512,
			temperature: 0,
			seed: 12_648_431,
			json_schema: { type: "object" },
			messages: expect.arrayContaining([expect.objectContaining({ role: "system" }), expect.objectContaining({ role: "user" })]),
		});
			const records = (await readFile(result.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			expect(records).toHaveLength(18);
			expect(records[0]).toMatchObject({
				campaignId: "fixture-campaign", pairId: "challenger", schemaValid: true,
				answerSourceChannel: "content", decision: { decision: "compose" }, citations: [], failure: null,
			});
		} finally {
			await server.close();
		}
	});

	it("resumes only the selected pair record file", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			expect(first).toMatchObject({ ok: true, value: { completed: 18, skipped: 0 } });
			const resumed = await runCampaignPair({ manifestPath, pairId: "challenger" });
			expect(resumed).toMatchObject({ ok: true, value: { completed: 0, skipped: 18 } });
			expect(server.bodies).toHaveLength(18);
			const incumbent = await runCampaignPair({ manifestPath, pairId: "incumbent" });
			expect(incumbent).toMatchObject({ ok: true, value: { completed: 18, skipped: 0 } });
			if (!first.ok || !incumbent.ok) return;
			expect(first.value.recordPath).not.toBe(incumbent.value.recordPath);
			expect(server.bodies).toHaveLength(36);
		} finally {
			await server.close();
		}
	});

	it("never labels direct runner calls warm without consumed operator warmup evidence", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const result = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!result.ok) throw new Error(result.error.message);
			const records = (await readFile(result.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as CampaignCallRecord);
			expect(records).toHaveLength(18);
			expect(records.every((record) => record.timings.warm === false)).toBe(true);
		} finally {
			await server.close();
		}
	});

	it("requires the exact prompt id/arm/digest set and a valid response for every stage shape", async () => {
		const validate = (operatorCliModule as unknown as { validatePromptPreflightEvidence?: (plan: unknown, evidence: unknown) => { ok: boolean } }).validatePromptPreflightEvidence;
		expect(validate).toBeTypeOf("function");
		if (validate === undefined) return;
		for (const stage of ["compatibility", "quality"] as const) {
			const directory = await fixtureDirectory();
			const { manifestPath } = await writeFixtureManifest(directory, stage, "http://127.0.0.1:19999");
			const planned = await planCampaignPair({ manifestPath, pairId: "challenger" });
			if (!planned.ok) throw new Error(planned.error.message);
			const calls = Array.from(new Map(planned.value.calls.map((call) => [`${call.tripleId}|${call.arm}`, call])).values());
			const evidence = calls.map((call) => {
				const prompt = buildCampaignMessages(call.triple, call.arm);
				return {
					promptId: `${call.tripleId}|${call.arm}`,
					tripleId: call.tripleId,
					arm: call.arm,
					promptSha256: sha256(JSON.stringify(prompt.messages)),
					inputTokens: 100,
					response: { channel: "content", decision: { decision: "halt", reason: "fixture" }, inputTokens: 100, outputTokens: 7, elapsedMs: 2 },
				};
			});
			expect(validate(planned.value, evidence), stage).toMatchObject({ ok: true });
			expect(validate(planned.value, evidence.map((entry, index) => index === 1 ? { ...entry, promptId: evidence[0]!.promptId, tripleId: evidence[0]!.tripleId, arm: evidence[0]!.arm, promptSha256: evidence[0]!.promptSha256 } : entry)), `${stage} duplicate`).toMatchObject({ ok: false });
			expect(validate(planned.value, evidence.map((entry, index) => index === 2 ? { ...entry, promptId: "substituted|hunk-only", tripleId: "substituted" } : entry)), `${stage} substitution`).toMatchObject({ ok: false });
		if (stage === "quality") expect(validate(planned.value, evidence.map((entry, index) => index === 17 ? { ...entry, response: { ...entry.response, decision: { decision: "not-a-decision", reason: "fixture" } } } : entry))).toMatchObject({ ok: false });
		}
	});

	it("labels calls warm only after consuming fresh exact cold/warm operator evidence", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const planned = await planCampaignPair({ manifestPath, pairId: "challenger" });
			if (!planned.ok) throw new Error(planned.error.message);
			const warmupEvidencePath = join(directory, "warmup.json");
			const replayEvidencePath = join(directory, "warmup-replay.json");
			const capability = "fixture-transient-capability-not-for-evidence";
			const evidence = {
				formatVersion: 2,
				kind: "campaign-warmup",
				campaignPairIdentityDigest: campaignPairIdentityDigest(planned.value),
				capabilitySha256: sha256(capability),
				pairId: "challenger",
				endpoint: server.endpoint,
				createdAtUnixMs: Date.now(),
				cold: { valid: true, elapsedMs: 10 },
				warm: { valid: true, elapsedMs: 5 },
			};
			await writeFile(warmupEvidencePath, `${JSON.stringify(evidence)}\n`);
			await writeFile(replayEvidencePath, `${JSON.stringify(evidence)}\n`);
			expect(await runCampaignPair({ manifestPath, pairId: "challenger", warmupEvidencePath })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("capability") } });
			process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY = capability;
			const result = await runCampaignPair({ manifestPath, pairId: "challenger", warmupEvidencePath });
			delete process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY;
			if (!result.ok) throw new Error(result.error.message);
			const records = (await readFile(result.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as CampaignCallRecord);
			expect(records.every((record) => record.timings.warm === true)).toBe(true);
			expect(JSON.stringify(evidence)).not.toContain(capability);
			expect(await readFile(result.value.recordPath, "utf8")).not.toContain(capability);
			await expect(readFile(warmupEvidencePath)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await runCampaignPair({ manifestPath, pairId: "challenger", warmupEvidencePath: replayEvidencePath })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("capability") } });

			await writeFile(warmupEvidencePath, `${JSON.stringify({ ...evidence, createdAtUnixMs: Date.now() - 300_001 })}\n`);
			process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY = capability;
			expect(await runCampaignPair({ manifestPath, pairId: "incumbent", warmupEvidencePath })).toMatchObject({ ok: false, error: { kind: "startup" } });
			delete process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY;
		} finally {
			delete process.env.MRGR_ADJUDICATOR_WARMUP_CAPABILITY;
			await server.close();
		}
	});

	it("refuses to resume records after the selected pair identity changes", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath, manifest } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: true, value: { completed: 18 } });
			const changed = {
				...manifest,
				pairs: manifest.pairs.map((pair) => pair.pairId === "challenger"
					? { ...pair, model: { ...pair.model, sha256: "b".repeat(64) } }
					: pair),
			};
			await writeFile(manifestPath, JSON.stringify(changed) + "\n");

			const resumed = await runCampaignPair({ manifestPath, pairId: "challenger" });

			expect(resumed).toMatchObject({ ok: false, error: { kind: "startup", message: "record identity digest does not match current call" } });
			expect(server.bodies).toHaveLength(18);
		} finally {
			await server.close();
		}
	});

	it("rejects malformed resumed records and persists only whitelisted identity fields", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath, manifest } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const widened = {
				...manifest,
				operatorNote: "must-not-persist",
				pairs: manifest.pairs.map((pair) => pair.pairId === "challenger" ? {
					...pair,
					untrackedPairValue: "must-not-persist",
					model: { ...pair.model, untrackedModelValue: "must-not-persist" },
					runtime: { ...pair.runtime, untrackedRuntimeValue: "must-not-persist" },
					cache: { ...pair.cache, untrackedCacheValue: "must-not-persist" },
				} : pair),
			};
			await writeFile(manifestPath, JSON.stringify(widened) + "\n");
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			expect(first).toMatchObject({ ok: true, value: { completed: 18 } });
			if (!first.ok) return;
			const records = (await readFile(first.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			expect(records[0]).toMatchObject({
				model: { name: "challenger-model", sha256: "a".repeat(64), ggufQuant: "Q4_K_M", ggufMetadata: { architecture: "fixture" } },
				runtime: { repository: "https://github.com/Raudbjorn/ggml-llama.cpp", commit: "ca41ef399ad791c53e17c5bccc92aa5663287bf4", build: "fixture-build", backend: "vulkan" },
				cache: { keyType: "q8_0", valueType: "f16" },
			});
			expect(JSON.stringify(records[0])).not.toContain("must-not-persist");
			records[0].tokens = { input: 1 };
			await writeFile(first.value.recordPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: "existing record has invalid tokens" } });
		} finally {
			await server.close();
		}
	});

	it("rejects an unknown failure kind before skipping a resumed row", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const records = (await readFile(first.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			records[0].failure = { kind: "invented-failure", message: "not part of the contract" };
			await writeFile(first.value.recordPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");

			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: "existing record has invalid response fields" } });
		} finally {
			await server.close();
		}
	});

	it("rejects schema-valid rows that omit their decision", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const records = (await readFile(first.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			records[0].decision = null;
			await writeFile(first.value.recordPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");

			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: "existing record has inconsistent decision schema validity" } });
		} finally {
			await server.close();
		}
	});

	it("rejects a forged successful row that cites an identifier outside its planned prompt", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const records = (await readFile(first.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			records[0].decision.reason = "[source:not-exposed]";
			records[0].citations = ["not-exposed"];
			await writeFile(first.value.recordPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");

			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: "existing record success cites identifiers not exposed to its planned prompt" } });
		} finally {
			await server.close();
		}
	});

	it("rejects fabricated-citation details that do not equal the unexposed citation set", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServerResponse({ payload: {
			choices: [{ message: { reasoning_content: 'analysis {"decision":"keep_ours","reason":"[source:not-exposed]"}' } }],
			usage: { prompt_tokens: 1, completion_tokens: 1 },
		} });
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const records = (await readFile(first.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			records[0].failure.details.fabricated = ["wrong-identifier"];
			await writeFile(first.value.recordPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");

			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: "existing record fabricated-citation details do not match citations" } });
		} finally {
			await server.close();
		}
	});

	it("recovers a lock only when its recorded process is provably stale", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			await mkdir(join(directory, "records"), { recursive: true });
			await writeFile(join(directory, "records", "challenger.jsonl.lock"), JSON.stringify({ pid: 999_999_999, startTimeTicks: "0" }) + "\n");

			const result = await runCampaignPair({ manifestPath, pairId: "challenger" });

			expect(result).toMatchObject({ ok: true, value: { completed: 18 } });
		} finally {
			await server.close();
		}
	});

	it("refuses a lock owned by the current live process identity", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "compatibility");
		const stat = await readFile(`/proc/${process.pid}/stat`, "utf8");
		const startTimeTicks = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
		await mkdir(join(directory, "records"), { recursive: true });
		await writeFile(join(directory, "records", "challenger.jsonl.lock"), JSON.stringify({ pid: process.pid, startTimeTicks }) + "\n");

		const result = await runCampaignPair({ manifestPath, pairId: "challenger" });

		expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: `campaign pair is already locked by live pid ${process.pid}` } });
	});

	it("fails closed when the stale-lock owner identity cannot be read", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			await mkdir(join(directory, "records"), { recursive: true });
			const lockPath = join(directory, "records", "challenger.jsonl.lock");
			await writeFile(lockPath, JSON.stringify({ pid: 42, startTimeTicks: "100" }) + "\n");
			const processIdentityReader = (pid: number) => pid === process.pid
				? { state: "present" as const, startTimeTicks: "self" }
				: { state: "unknown" as const, message: "fixture permission denied" };

			const result = await runCampaignPair({ manifestPath, pairId: "challenger", processIdentityReader });

			expect(result).toMatchObject({ ok: false, error: { kind: "startup", message: "campaign lock owner identity is unknown; refusing to steal it" } });
			expect(await readFile(lockPath, "utf8")).toBe(JSON.stringify({ pid: 42, startTimeTicks: "100" }) + "\n");
		} finally {
			await server.close();
		}
	});

	it("recovers locks only for an absent owner or a reused PID", async () => {
		const server = await fixtureServer();
		try {
			for (const observedOwner of [
				{ state: "absent" as const },
				{ state: "present" as const, startTimeTicks: "200" },
			]) {
				const directory = await fixtureDirectory();
				const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
				await mkdir(join(directory, "records"), { recursive: true });
				await writeFile(join(directory, "records", "challenger.jsonl.lock"), JSON.stringify({ pid: 42, startTimeTicks: "100" }) + "\n");
				const processIdentityReader = (pid: number) => pid === process.pid
					? { state: "present" as const, startTimeTicks: "self-start" }
					: observedOwner;

				const result = await runCampaignPair({ manifestPath, pairId: "challenger", processIdentityReader });

				if (!result.ok) throw new Error(result.error.message);
				expect(result).toMatchObject({ ok: true, value: { completed: 18 } });
			}
		} finally {
			await server.close();
		}
	});

	it("rejects a secret-like key anywhere in the raw manifest and invalid merge SHAs", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath, manifest } = await writeFixtureManifest(directory, "compatibility");
		await writeFile(manifestPath, JSON.stringify({ ...manifest, diagnostics: { bearerToken: "must-not-persist" } }) + "\n");
		expect(await planCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("secret-like key") } });
		const invalidCorpus = Array.from({ length: 30 }, (_, index) => JSON.stringify({ ...triple(index + 1), merge_sha: "not-a-git-sha" })).join("\n") + "\n";
		await writeFile(join(directory, "frozen-triples.jsonl"), invalidCorpus);
		await writeFile(manifestPath, JSON.stringify({ ...manifest, corpus: { ...manifest.corpus, sha256: sha256(invalidCorpus) } }) + "\n");
		expect(await planCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: "corpus line 1 is not a campaign triple" } });
	});

	it("CLI dry-run returns the exact plan without creating records", async () => {
		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "compatibility");
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await campaignRunnerMain(
			["--manifest", manifestPath, "--pair", "challenger", "--dry-run"],
			{ stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
		);

		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout[0] ?? "")).toMatchObject({ planned: 18, completed: 0, skipped: 0 });
		expect(stderr).toEqual([]);
		expect(await readFile(join(directory, "records", "challenger.jsonl"), "utf8").catch(() => "")).toBe("");
	});

	it("records typed HTTP failures without losing the planned record identity", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServerResponse({ status: 503, payload: { error: "unavailable" } });
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const result = await runCampaignPair({ manifestPath, pairId: "challenger" });
			expect(result).toMatchObject({ ok: true, value: { completed: 18 } });
			if (!result.ok) return;
			const records = (await readFile(result.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			expect(records).toHaveLength(18);
			expect(records[0]).toMatchObject({ tripleId: expect.any(String), arm: "hunk-only", repeat: 1, decision: null, schemaValid: false, answerSourceChannel: null, failure: { kind: "http", message: "HTTP 503" } });
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: true, value: { completed: 0, skipped: 18 } });
		} finally {
			await server.close();
		}
	});

	it("times out and cancels an endless non-success response body", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServerResponse({ status: 503, endlessBody: true });
		try {
			const { manifestPath, manifest } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			await writeFile(manifestPath, JSON.stringify({ ...manifest, postWarmupRequestLimitMs: 10 }) + "\n");

			const result = await runCampaignPair({ manifestPath, pairId: "challenger" });

			expect(result).toMatchObject({ ok: true, value: { completed: 18 } });
			if (!result.ok) return;
			const records = (await readFile(result.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			expect(records).toHaveLength(18);
			expect(records.every((record) => record.failure?.kind === "timeout")).toBe(true);
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: true, value: { completed: 0, skipped: 18 } });
		} finally {
			await server.close();
		}
	});

	it("records timeout failures and promotes a single reasoning-channel decision with citation validation", async () => {
		const timeoutDirectory = await fixtureDirectory();
		const timeoutServer = await fixtureServerResponse({ delayMs: 40 });
		try {
			const { manifestPath, manifest } = await writeFixtureManifest(timeoutDirectory, "compatibility", timeoutServer.endpoint);
			await writeFile(manifestPath, JSON.stringify({ ...manifest, postWarmupRequestLimitMs: 5 }) + "\n");
			const timeoutResult = await runCampaignPair({ manifestPath, pairId: "challenger" });
			expect(timeoutResult).toMatchObject({ ok: true, value: { completed: 18 } });
			if (!timeoutResult.ok) return;
			const timeouts = (await readFile(timeoutResult.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			expect(timeouts[0]).toMatchObject({ failure: { kind: "timeout" }, decision: null, answerSourceChannel: null });
		} finally {
			await timeoutServer.close();
		}

		const reasoningDirectory = await fixtureDirectory();
		const reasoningServer = await fixtureServerResponse({ payload: {
			choices: [{ message: { reasoning_content: 'analysis {"decision":"keep_ours","reason":"[source:not-exposed]"}' } }],
			usage: { prompt_tokens: 1, completion_tokens: 1 },
		} });
		try {
			const { manifestPath } = await writeFixtureManifest(reasoningDirectory, "compatibility", reasoningServer.endpoint);
			const result = await runCampaignPair({ manifestPath, pairId: "challenger" });
			expect(result).toMatchObject({ ok: true, value: { completed: 18 } });
			if (!result.ok) return;
			const records = (await readFile(result.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			expect(records[0]).toMatchObject({
				decision: { decision: "keep_ours" }, schemaValid: true, answerSourceChannel: "reasoning_content", citations: ["not-exposed"],
				failure: { kind: "fabricated-citation" },
			});
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: true, value: { completed: 0, skipped: 18 } });
		} finally {
			await reasoningServer.close();
		}
	});

	it("resumes every remaining coherent response state the runner emits", async () => {
		const cases: ReadonlyArray<{ name: string; payload: unknown; expected: Record<string, unknown> }> = [
			{
				name: "a valid reasoning-channel decision",
				payload: { choices: [{ message: { reasoning_content: 'analysis {"decision":"keep_ours","reason":"fixture response"}' } }], usage: {} },
				expected: { decision: { decision: "keep_ours" }, schemaValid: true, answerSourceChannel: "reasoning_content", citations: [], failure: null },
			},
			{
				name: "a schema-invalid content response",
				payload: { choices: [{ message: { content: '{"decision":"not-a-decision","reason":"fixture response"}' } }], usage: {} },
				expected: { decision: null, schemaValid: false, answerSourceChannel: "content", citations: [], failure: { kind: "schema" } },
			},
			{
				name: "a schema-invalid reasoning response",
				payload: { choices: [{ message: { reasoning_content: "analysis without a decision" } }], usage: {} },
				expected: { decision: null, schemaValid: false, answerSourceChannel: null, citations: [], failure: { kind: "schema" } },
			},
			{
				name: "an ambiguous reasoning response",
				payload: { choices: [{ message: { reasoning_content: '{"decision":"keep_ours","reason":"one"} {"decision":"keep_theirs","reason":"two"}' } }], usage: {} },
				expected: { decision: null, schemaValid: false, answerSourceChannel: null, citations: [], failure: { kind: "ambiguous-channel" } },
			},
			{
				name: "a response-shape failure",
				payload: { choices: [{ message: {} }], usage: {} },
				expected: { decision: null, schemaValid: false, answerSourceChannel: null, citations: [], failure: { kind: "response-shape" } },
			},
		];
		for (const testCase of cases) {
			const directory = await fixtureDirectory();
			const server = await fixtureServerResponse({ payload: testCase.payload });
			try {
				const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
				const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
				expect(first, testCase.name).toMatchObject({ ok: true, value: { completed: 18 } });
				if (!first.ok) continue;
				const firstRecord = JSON.parse((await readFile(first.value.recordPath, "utf8")).split("\n")[0] ?? "");
				expect(firstRecord, testCase.name).toMatchObject(testCase.expected);
				expect(await runCampaignPair({ manifestPath, pairId: "challenger" }), testCase.name).toMatchObject({ ok: true, value: { completed: 0, skipped: 18 } });
			} finally {
				await server.close();
			}
		}

		const directory = await fixtureDirectory();
		const { manifestPath } = await writeFixtureManifest(directory, "compatibility");
		const fetchImpl: typeof fetch = async () => { throw new Error("fixture transport failure"); };
		const first = await runCampaignPair({ manifestPath, pairId: "challenger", fetchImpl });
		expect(first).toMatchObject({ ok: true, value: { completed: 18 } });
		if (!first.ok) return;
		const firstRecord = JSON.parse((await readFile(first.value.recordPath, "utf8")).split("\n")[0] ?? "");
		expect(firstRecord).toMatchObject({ decision: null, schemaValid: false, answerSourceChannel: null, citations: [], failure: { kind: "transport" } });
		expect(await runCampaignPair({ manifestPath, pairId: "challenger", fetchImpl })).toMatchObject({ ok: true, value: { completed: 0, skipped: 18 } });
	});

	it("finishes every JSONL append through injected short writes and fsyncs each record", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			let writes = 0;
			let syncs = 0;
			const result = await runCampaignPair({
				manifestPath,
				pairId: "challenger",
				recordWriteSync: (fd, bytes, offset, length) => {
					writes += 1;
					return writeSync(fd, bytes, offset, Math.min(length, 7));
				},
				recordFsyncSync: (fd) => { syncs += 1; fsyncSync(fd); },
			} as Parameters<typeof runCampaignPair>[0]);
			expect(result).toMatchObject({ ok: true, value: { completed: 18 } });
			if (!result.ok) return;
			expect(writes).toBeGreaterThan(18);
			expect(syncs).toBe(18);
			expect((await readFile(result.value.recordPath, "utf8")).trimEnd().split("\n")).toHaveLength(18);
		} finally { await server.close(); }
	});

	it("recovers one interrupted trailing JSONL record but rejects newline-terminated interior corruption", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const before = await stat(first.value.recordPath);
			await truncate(first.value.recordPath, before.size - 10);
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: true, value: { completed: 1, skipped: 17 } });
			const lines = (await readFile(first.value.recordPath, "utf8")).trimEnd().split("\n");
			expect(lines).toHaveLength(18);
			lines[5] = "{";
			await writeFile(first.value.recordPath, `${lines.join("\n")}\n`);
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("line 6") } });
		} finally { await server.close(); }
	});

	it("reissues exactly the valid final JSON record whose commit newline was interrupted", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const journal = await readFile(first.value.recordPath);
			expect(journal.at(-1)).toBe(0x0a);
			await writeFile(first.value.recordPath, journal.subarray(0, journal.length - 1));
			const requestsBeforeRecovery = server.bodies.length;

			const recovered = await runCampaignPair({ manifestPath, pairId: "challenger" });

			expect(recovered).toMatchObject({ ok: true, value: { completed: 1, skipped: 17 } });
			expect(server.bodies).toHaveLength(requestsBeforeRecovery + 1);
			const repaired = await readFile(first.value.recordPath, "utf8");
			expect(repaired.endsWith("\n")).toBe(true);
			const lines = repaired.slice(0, -1).split("\n");
			expect(lines).toHaveLength(18);
			expect(lines.every((line) => line !== "" && JSON.parse(line) !== null)).toBe(true);
		} finally { await server.close(); }
	});

	it("rejects a blank interior journal line instead of treating it as resumable", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const journal = await readFile(first.value.recordPath, "utf8");
			const firstNewline = journal.indexOf("\n");
			await writeFile(first.value.recordPath, `${journal.slice(0, firstNewline + 1)}\n${journal.slice(firstNewline + 1)}`);

			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({
				ok: false,
				error: { kind: "startup", message: expect.stringContaining("blank line 2") },
			});
		} finally { await server.close(); }
	});

	it("rejects oversized canonical server configuration and a workload whose projected journal cannot fit", async () => {
		const directory = await fixtureDirectory();
		const fixture = await writeFixtureManifest(directory, "quality");
		const oversizedConfig = {
			...fixture.manifest,
			pairs: fixture.manifest.pairs.map((pair, index) => index === 0 ? { ...pair, serverConfiguration: { padding: "x".repeat(70_000) } } : pair),
		};
		await writeFile(fixture.manifestPath, JSON.stringify(oversizedConfig));
		expect(await loadCampaignManifest(fixture.manifestPath)).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("serverConfiguration") } });

		const projected = {
			...fixture.manifest,
			pairs: fixture.manifest.pairs.map((pair, index) => index === 0 ? { ...pair, model: { ...pair.model, ggufMetadata: { padding: "x".repeat(130_000) } } } : pair),
		};
		await writeFile(fixture.manifestPath, JSON.stringify(projected));
		expect(await planCampaignPair({ manifestPath: fixture.manifestPath, pairId: "incumbent" })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("projected") } });
	});

	it("accepts exact optional prompt and generation timing fields on resume and rejects negative values", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const first = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!first.ok) throw new Error(first.error.message);
			const lines = (await readFile(first.value.recordPath, "utf8")).trimEnd().split("\n");
			const record = JSON.parse(lines[0]!);
			lines[0] = JSON.stringify({ ...record, timings: { ...record.timings, promptMs: 1.25, generationMs: 2.5 } });
			await writeFile(first.value.recordPath, `${lines.join("\n")}\n`);
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: true, value: { completed: 0, skipped: 18 } });
			lines[0] = JSON.stringify({ ...record, timings: { ...record.timings, promptMs: -1 } });
			await writeFile(first.value.recordPath, `${lines.join("\n")}\n`);
			expect(await runCampaignPair({ manifestPath, pairId: "challenger" })).toMatchObject({ ok: false, error: { kind: "startup", message: expect.stringContaining("timings") } });
		} finally { await server.close(); }
	});

	it("operator compatibility aggregation hard-fails a complete response-shape-only workload", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServerResponse({ payload: { choices: [{ message: {} }], usage: {} } });
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const run = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!run.ok) throw new Error(run.error.message);
			const records = (await readFile(run.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			await writeFile(run.value.recordPath, `${records.map((record) => JSON.stringify({ ...record, timings: { ...record.timings, warm: true } })).join("\n")}\n`);
			const plan = await planCampaignPair({ manifestPath, pairId: "challenger" });
			if (!plan.ok) throw new Error(plan.error.message);
			const gate = await operatorCliModule.canonicalCompatibilityGate(plan.value);
			expect(gate).toMatchObject({ ok: true, value: { failureCounts: { "response-shape": 18 }, hardGates: { passed: false, failures: ["response-shape"] } } });
		} finally { await server.close(); }
	});

	it("operator compatibility authorization rejects a valid final record without its commit newline", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const run = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!run.ok) throw new Error(run.error.message);
			const records = (await readFile(run.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			await writeFile(run.value.recordPath, records.map((record) => JSON.stringify({ ...record, timings: { ...record.timings, warm: true } })).join("\n"));
			const plan = await planCampaignPair({ manifestPath, pairId: "challenger" });
			if (!plan.ok) throw new Error(plan.error.message);

			expect(await operatorCliModule.canonicalCompatibilityGate(plan.value)).toMatchObject({
				ok: false,
				error: { kind: "usage", message: expect.stringContaining("not newline-terminated") },
			});
		} finally { await server.close(); }
	});

	it("operator compatibility authorization rejects a blank interior journal line", async () => {
		const directory = await fixtureDirectory();
		const server = await fixtureServer();
		try {
			const { manifestPath } = await writeFixtureManifest(directory, "compatibility", server.endpoint);
			const run = await runCampaignPair({ manifestPath, pairId: "challenger" });
			if (!run.ok) throw new Error(run.error.message);
			const records = (await readFile(run.value.recordPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			const committed = `${records.map((record) => JSON.stringify({ ...record, timings: { ...record.timings, warm: true } })).join("\n")}\n`;
			const firstNewline = committed.indexOf("\n");
			await writeFile(run.value.recordPath, `${committed.slice(0, firstNewline + 1)}\n${committed.slice(firstNewline + 1)}`);
			const plan = await planCampaignPair({ manifestPath, pairId: "challenger" });
			if (!plan.ok) throw new Error(plan.error.message);

			expect(await operatorCliModule.canonicalCompatibilityGate(plan.value)).toMatchObject({
				ok: false,
				error: { kind: "usage", message: expect.stringContaining("blank line 2") },
			});
		} finally { await server.close(); }
	});
});
