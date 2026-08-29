// evidence/h0/_baselines.ts — emit trivial-baseline records (no LLM call)
//
// PR-B1 / D3 fix: every model arm must beat the trivial baselines
// (`keep_ours`, `keep_theirs`, `compose`) for the result to be honest.
// This script writes those baseline records to `evidence/h0/baselines.json`
// in the same shape as `runs/*.jsonl` so the aggregator can load them
// and report `TRIVIAL_CEILING_*` alongside the model arms.
//
// The same `isHistoricalMatch` rule the aggregator uses (in _aggregate.ts)
// is invoked here per record so the ceiling is computed consistently;
// we do NOT fork the grader.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BASELINES = ["keep_ours", "keep_theirs", "compose"] as const;
const MODEL_ARMS = ["hunk-only", "selected", "full-bundle"] as const;
type Baseline = typeof BASELINES[number];

interface Triple {
	triple_key: string;
	resolution: string;
	ours: string;
	theirs: string;
}

const CORPUS_FILES = [
	"evidence/h0/triples-jq-diff3.jsonl",
	"evidence/h0/triples-cli-diff3.jsonl",
];

const OUT_PATH = "evidence/h0/baselines.json";
const RUNS_DIR = "evidence/h0/runs";
const STAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

const loadTriples = (paths: string[]): Triple[] =>
	paths.flatMap(p =>
		readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as Triple)
	);

// Mirror of _aggregate.ts isHistoricalMatch (kept inline to avoid an import
// cycle and to keep this script runnable as a one-off without compiling the
// aggregator). If the two diverge, STOP — see PR-B1 STOP condition 1.
const norm = (s: string): string => s.replace(/\s+/g, "").trim();
const isMatch = (decision: Baseline, resolution: string, ours: string, theirs: string): boolean => {
	const r = norm(resolution);
	const o = norm(ours);
	const t = norm(theirs);
	if (decision === "keep_ours") return r === o;
	if (decision === "keep_theirs") return r === t;
	// compose: pass if resolution equals ours or theirs OR shares ≥1 line >3 chars
	if (r === o || r === t) return true;
	const overlap = (a: string, b: string): number => {
		const set = new Set<string>();
		for (const line of a.split("\n")) if (line.length > 3) set.add(line);
		let hits = 0;
		for (const line of b.split("\n")) if (set.has(line)) hits += 1;
		return hits;
	};
	return overlap(resolution, ours) > 0 && overlap(resolution, theirs) > 0;
};

interface BaselineRecord {
	triple_id: string;
	arm: `baseline-${Baseline}`;
	model: { name: string; sha: string };
	run: number;
	input_tokens: number;
	output_tokens: number;
	decision: Baseline;
	halt_reason: null;
	reason_text: string;
	evidence_ids_quoted: string[];
	fabricated_ids: false;
	duration_ms: number;
	schema_valid: true;
}

const mkRecord = (triple: Triple, arm: Baseline, run: number): BaselineRecord => ({
	triple_id: triple.triple_key,
	arm: `baseline-${arm}`,
	model: { name: "trivial-baseline", sha: "trivial-baseline-v1" },
	run,
	input_tokens: 0,
	output_tokens: 0,
	decision: arm,
	halt_reason: null,
	reason_text: `trivial baseline: always emit "${arm}"; isHistoricalMatch=${isMatch(arm, triple.resolution, triple.ours, triple.theirs)}`,
	evidence_ids_quoted: [],
	fabricated_ids: false,
	duration_ms: 0,
	schema_valid: true,
});

interface ModelRecord {
	triple_id: string;
	run: number;
}

const selectedTripleKeys = (stamp: string, repeats: number): Set<string> => {
	const expectedKeys = new Set<string>();
	for (const [armIndex, arm] of MODEL_ARMS.entries()) {
		const path = `${RUNS_DIR}/${arm}-${stamp}.jsonl`;
		const records = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as ModelRecord);
		const keys = new Set(records.map((record) => record.triple_id));
		for (const key of keys) {
			const runs = new Set(
				records
					.filter((record) => record.triple_id === key)
					.map((record) => record.run),
			);
			if (runs.size !== repeats) {
				throw new Error(`${path}: triple ${key} has ${runs.size} repeats, expected ${repeats}`);
			}
		}
		if (armIndex === 0) {
			for (const key of keys) expectedKeys.add(key);
			continue;
		}
		if (
			keys.size !== expectedKeys.size ||
			[...expectedKeys].some((key) => !keys.has(key))
		) {
			throw new Error(`${path}: sampled triple set differs from ${MODEL_ARMS[0]}`);
		}
	}
	return expectedKeys;
};

export const main = (): void => {
	const repeatsEnv = process.env.H0_REPEATS;
	if (repeatsEnv === undefined) {
		throw new Error("H0_REPEATS must be set");
	}
	const repeats = Number(repeatsEnv);
	if (!Number.isFinite(repeats) || repeats <= 0 || !Number.isInteger(repeats)) {
		throw new Error(`H0_REPEATS must be a positive integer, got ${repeatsEnv}`);
	}
	const stamp = process.env.H0_STAMP;
	if (stamp === undefined || !STAMP_PATTERN.test(stamp)) {
		throw new Error("H0_STAMP must be set to the model-run timestamp");
	}

	mkdirSync("evidence/h0", { recursive: true });

	const selectedKeys = selectedTripleKeys(stamp, repeats);
	const triples = loadTriples(CORPUS_FILES).filter((triple) =>
		selectedKeys.has(triple.triple_key)
	);
	if (triples.length !== selectedKeys.size) {
		throw new Error(
			`model runs selected ${selectedKeys.size} triples but corpus resolved ${triples.length}`,
		);
	}
	console.log(`loaded ${triples.length} sampled triples from model run ${stamp}`);

	const lines: string[] = [];
	for (const triple of triples) {
		for (const arm of BASELINES) {
			for (let run = 1; run <= repeats; run += 1) {
				lines.push(JSON.stringify(mkRecord(triple, arm, run)));
			}
		}
	}
	writeFileSync(OUT_PATH, lines.join("\n") + "\n");
	console.log(`wrote ${lines.length} baseline records to ${OUT_PATH}`);
};

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) main();
