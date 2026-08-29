import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const STAMP = "2026-08-29T05-51-13-934Z";
const MODEL_ARMS = ["hunk-only", "selected", "full-bundle"] as const;
const BASELINE_ARMS = ["baseline-keep_ours", "baseline-keep_theirs", "baseline-compose"] as const;
interface CorpusRegenModule {
	repositoryPathFor(repositoryId: string): string | undefined;
	fetchBlob(
		cwd: string,
		parent: string,
		path: string,
	): Promise<{
		content: string | null;
		bytes: number | null;
		truncated: boolean;
		reason: string;
	}>;
}

const temporaryDirectories: string[] = [];

function writeJsonl(path: string, rows: readonly unknown[]): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function triple(tripleKey: string): Record<string, unknown> {
	return {
		triple_key: tripleKey,
		resolution: "shared ours\nshared theirs\nresolved\n",
		ours: "shared ours\nours only\n",
		theirs: "shared theirs\ntheirs only\n",
	};
}

function modelRecord(tripleId: string, arm: typeof MODEL_ARMS[number]): Record<string, unknown> {
	return {
		triple_id: tripleId,
		arm,
		model: { name: "fixture-model", sha: "fixture-sha" },
		run: 1,
		input_tokens: 1,
		output_tokens: 1,
		decision: "keep_ours",
		halt_reason: null,
		reason_text: "fixture",
		evidence_ids_quoted: [],
		fabricated_ids: false,
		duration_ms: 1,
		schema_valid: true,
	};
}

function fixtureDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "mrgr-h0-producers-"));
	temporaryDirectories.push(directory);
	writeJsonl(join(directory, "evidence/h0/triples-jq-diff3.jsonl"), [triple("selected-triple")]);
	writeJsonl(join(directory, "evidence/h0/triples-cli-diff3.jsonl"), [triple("unselected-triple")]);
	for (const arm of MODEL_ARMS) {
		writeJsonl(
			join(directory, `evidence/h0/runs/${arm}-${STAMP}.jsonl`),
			[modelRecord("selected-triple", arm)],
		);
	}
	return directory;
}

async function runScript(directory: string, relativePath: string): Promise<void> {
	const previousDirectory = process.cwd();
	const previousRepeats = process.env.H0_REPEATS;
	const previousStamp = process.env.H0_STAMP;
	process.chdir(directory);
	process.env.H0_REPEATS = "1";
	process.env.H0_STAMP = STAMP;
	try {
		const url = `${pathToFileURL(resolve(REPO_ROOT, relativePath)).href}?test=${crypto.randomUUID()}`;
		// Dynamic import is intentional: each test executes the one-off script
		// against an isolated cwd and bypasses the ESM module cache.
		const loaded = await import(url) as { main?: () => void | Promise<void> };
		if (loaded.main) await loaded.main();
	} finally {
		process.chdir(previousDirectory);
		if (previousRepeats === undefined) delete process.env.H0_REPEATS;
		else process.env.H0_REPEATS = previousRepeats;
		if (previousStamp === undefined) delete process.env.H0_STAMP;
		else process.env.H0_STAMP = previousStamp;
	}
}

async function loadCorpusRegenModule(): Promise<CorpusRegenModule> {
	const url = `${pathToFileURL(resolve(REPO_ROOT, "evidence/h0/_corpus_regen.ts")).href}?test=${crypto.randomUUID()}`;
	// Dynamic import is intentional: this test verifies the script's guarded
	// module boundary without executing its top-level regeneration workflow.
	return await import(url) as CorpusRegenModule;
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe.sequential("H0 baseline and aggregate producers", () => {
	it("generates every trivial baseline from the model arms' exact sampled triple set", async () => {
		const directory = fixtureDirectory();
		await runScript(directory, "evidence/h0/_baselines.ts");

		const rows = readFileSync(join(directory, "evidence/h0/baselines.json"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { triple_id: string; arm: string });

		expect(rows).toHaveLength(3);
		expect(new Set(rows.map((row) => row.triple_id))).toEqual(new Set(["selected-triple"]));
		expect(new Set(rows.map((row) => row.arm))).toEqual(new Set(BASELINE_ARMS));
	});

	it("loads aligned trivial baselines into the verdict and applies the baseline kill rule", async () => {
		const directory = fixtureDirectory();
		await runScript(directory, "evidence/h0/_baselines.ts");
		await runScript(directory, "evidence/h0/_aggregate.ts");

		const aggregate = JSON.parse(
			readFileSync(join(directory, "evidence/h0/aggregate.json"), "utf8"),
		) as {
			trivial_ceiling?: Record<string, { triples_total: number; correct: number }>;
			kill_condition: { met: boolean; epsilon: number };
			verdict: string;
		};

		expect(aggregate.trivial_ceiling?.["baseline-compose"]?.triples_total).toBe(1);
		const baselineRows = readFileSync(
			join(directory, "evidence/h0/baselines.json"),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { arm: string; reason_text: string });
		const composeReasonMatches = baselineRows.filter(
			(row) =>
				row.arm === "baseline-compose" &&
				row.reason_text.endsWith("isHistoricalMatch=true"),
		).length;
		expect(composeReasonMatches).toBe(
			aggregate.trivial_ceiling?.["baseline-compose"]?.correct,
		);
		expect(aggregate.kill_condition.epsilon).toBe(0.05);
		expect(aggregate.kill_condition.met).toBe(true);
		expect(aggregate.verdict).toBe("null");
	});
});

describe("H0 corpus regeneration", () => {
	it("resolves known repository ids and truncates oversized blobs without dropping them", async () => {
		const directory = mkdtempSync(join(tmpdir(), "mrgr-h0-corpus-"));
		temporaryDirectories.push(directory);
		const repository = join(directory, "repo");
		mkdirSync(repository);
		execFileSync("git", ["init", "-q"], { cwd: repository });
		execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repository });
		execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repository });
		writeFileSync(join(repository, "large.txt"), Buffer.alloc(2 * 1_048_576, 97));
		execFileSync("git", ["add", "large.txt"], { cwd: repository });
		execFileSync("git", ["commit", "-qm", "large blob"], { cwd: repository });
		const commit = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: repository,
			encoding: "utf8",
		}).trim();

		const regeneration = await loadCorpusRegenModule();
		expect(regeneration.repositoryPathFor("stedolan/jq")).toMatch(/\/jq$/);
		expect(regeneration.repositoryPathFor("unknown/repository")).toBeUndefined();

		const blob = await regeneration.fetchBlob(repository, commit, "large.txt");
		expect(blob.bytes).toBe(2 * 1_048_576);
		expect(blob.truncated).toBe(true);
		expect(blob.content).not.toBeNull();
		expect(Buffer.byteLength(blob.content ?? "", "utf8")).toBe(1_048_576);
	});
});
