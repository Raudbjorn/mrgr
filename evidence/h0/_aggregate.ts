// evidence/h0/_aggregate.ts — derive aggregate.json from one explicit H0_STAMP
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MODEL_ARMS = ["hunk-only", "selected", "full-bundle"] as const;
const BASELINE_ARMS = ["baseline-keep_ours", "baseline-keep_theirs", "baseline-compose"] as const;
type Arm = typeof MODEL_ARMS[number] | typeof BASELINE_ARMS[number];

interface H0Record {
	triple_id: string;
	arm: Arm;
	model: { name: string; sha: string };
	run: number;
	input_tokens: number;
	output_tokens: number;
	decision: "keep_ours" | "keep_theirs" | "compose" | "halt";
	halt_reason: string | null;
	reason_text: string;
	evidence_ids_quoted: string[];
	fabricated_ids: boolean;
	duration_ms: number;
	schema_valid: boolean;
}

interface Triple {
	triple_key: string;
	resolution: string;
	ours: string;
	theirs: string;
}

interface ArmAggregate {
	triples_total: number;
	triples_with_dev_resolution: number;
	correct: number;
	wrong: number;
	halt: number;
	schema_invalid: number;
	fabricated_evidence_ids: number;
	tokens_input: number;
	tokens_output: number;
	tokens_total: number;
	triples_3of3_agree: number;
	triples_2of3_agree: number;
	triples_1of3_agree: number;
}

const loadRecords = (path: string): H0Record[] =>
	readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

const loadResolutionByKey = (paths: string[]): Map<string, string> => {
	const m = new Map<string, string>();
	for (const p of paths) {
		const text = readFileSync(p, "utf8").trim();
		if (text === "") continue;
		for (const line of text.split("\n")) {
			const t = JSON.parse(line) as Triple;
			m.set(t.triple_key, t.resolution);
		}
	}
	return m;
};

export const isHistoricalMatch = (decision: H0Record["decision"], resolution: string, ours: string, theirs: string): boolean => {
	const norm = (s: string) => s.replace(/\s+/g, "").trim();
	const r = norm(resolution);
	const o = norm(ours);
	const t = norm(theirs);
	if (decision === "keep_ours") return r === o;
	if (decision === "keep_theirs") return r === t;
	if (decision === "compose") {
		if (r === o || r === t) return true;
		const overlap = (a: string, b: string) => {
			const set = new Set<string>();
			for (const line of a.split("\n")) if (line.length > 3) set.add(line);
			let hits = 0;
			for (const line of b.split("\n")) if (set.has(line)) hits += 1;
			return hits;
		};
		return overlap(r, o) >= 1 && overlap(r, t) >= 1;
	}
	return false;
};

const aggregate = (records: H0Record[], resolutions: Map<string, string>, triples: Map<string, Triple>): ArmAggregate => {
	const triples_total = new Set(records.map((r) => r.triple_id)).size;
	const triples_with_dev_resolution = records.filter((r) => resolutions.has(r.triple_id)).length;

	let correct = 0;
	let wrong = 0;
	let halt = 0;
	let schema_invalid = 0;
	let fabricated_evidence_ids = 0;
	let tokens_input = 0;
	let tokens_output = 0;

	for (const r of records) {
		if (!r.schema_valid) {
			schema_invalid += 1;
			continue;
		}
		if (r.fabricated_ids) fabricated_evidence_ids += 1;
		tokens_input += r.input_tokens;
		tokens_output += r.output_tokens;
		if (r.decision === "halt") {
			halt += 1;
			continue;
		}
		const resolution = resolutions.get(r.triple_id);
		const triple = triples.get(r.triple_id);
		if (resolution === undefined || triple === undefined) continue;
		if (isHistoricalMatch(r.decision, resolution, triple.ours, triple.theirs)) {
			correct += 1;
		} else {
			wrong += 1;
		}
	}

	const decisionPerTriple = new Map<string, Map<number, H0Record["decision"]>>();
	for (const r of records) {
		if (!decisionPerTriple.has(r.triple_id)) decisionPerTriple.set(r.triple_id, new Map());
		decisionPerTriple.get(r.triple_id)!.set(r.run, r.decision);
	}
	let triples_3of3_agree = 0;
	let triples_2of3_agree = 0;
	let triples_1of3_agree = 0;
	for (const [, runs] of decisionPerTriple) {
		const values = Array.from(runs.values());
		if (values.length < 3) continue;
		const uniq = new Set(values);
		if (uniq.size === 1) triples_3of3_agree += 1;
		else if (uniq.size === 2) triples_2of3_agree += 1;
		else triples_1of3_agree += 1;
	}

	return {
		triples_total,
		triples_with_dev_resolution,
		correct,
		wrong,
		halt,
		schema_invalid,
		fabricated_evidence_ids,
		tokens_input,
		tokens_output,
		tokens_total: tokens_input + tokens_output,
		triples_3of3_agree,
		triples_2of3_agree,
		triples_1of3_agree,
	};
};

const wrongFraction = (arm: ArmAggregate): number => {
	const denominator = arm.correct + arm.wrong + arm.halt;
	return denominator === 0 ? Infinity : arm.wrong / denominator;
};

const sameKeys = (records: H0Record[], expected: Set<string>): boolean => {
	const actual = new Set(records.map((record) => record.triple_id));
	return actual.size === expected.size && [...expected].every((key) => actual.has(key));
};

export const main = (): void => {
	const stamp = process.env.H0_STAMP;
	if (
		stamp === undefined ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(stamp)
	) {
		throw new Error("H0_STAMP must be set to the model-run timestamp");
	}

	const resolutions = loadResolutionByKey([
		"evidence/h0/triples-jq-diff3.jsonl",
		"evidence/h0/triples-cli-diff3.jsonl",
	]);
	const triples = new Map<string, Triple>();
	for (const path of [
		"evidence/h0/triples-jq-diff3.jsonl",
		"evidence/h0/triples-cli-diff3.jsonl",
	]) {
		const text = readFileSync(path, "utf8").trim();
		if (text === "") continue;
		for (const line of text.split("\n")) {
			const triple = JSON.parse(line) as Triple;
			triples.set(triple.triple_key, triple);
		}
	}

	const modelRecords = new Map<typeof MODEL_ARMS[number], H0Record[]>();
	let sampledKeys: Set<string> | undefined;
	for (const arm of MODEL_ARMS) {
		const records = loadRecords(`evidence/h0/runs/${arm}-${stamp}.jsonl`);
		if (records.some((record) => record.arm !== arm)) {
			throw new Error(`${arm}-${stamp}.jsonl contains another arm`);
		}
		if (sampledKeys === undefined) {
			sampledKeys = new Set(records.map((record) => record.triple_id));
		} else if (!sameKeys(records, sampledKeys)) {
			throw new Error(`${arm}-${stamp}.jsonl has a different sampled triple set`);
		}
		modelRecords.set(arm, records);
	}
	if (sampledKeys === undefined || sampledKeys.size === 0) {
		throw new Error("model run has no sampled triples");
	}

	const baselineRecords = loadRecords("evidence/h0/baselines.json");
	const baselineByArm = new Map<typeof BASELINE_ARMS[number], H0Record[]>();
	for (const arm of BASELINE_ARMS) {
		const records = baselineRecords.filter((record) => record.arm === arm);
		if (records.length === 0 || !sameKeys(records, sampledKeys)) {
			throw new Error(`${arm} does not match the model run's sampled triple set`);
		}
		baselineByArm.set(arm, records);
	}

	const byArm: Record<string, ArmAggregate> = {};
	for (const arm of MODEL_ARMS) {
		const records = modelRecords.get(arm) as H0Record[];
		byArm[arm] = aggregate(records, resolutions, triples);
		console.log(`${arm}: ${records.length} records, ${byArm[arm].correct}c/${byArm[arm].wrong}w/${byArm[arm].halt}h tokens=${byArm[arm].tokens_total}`);
	}
	const trivialCeiling: Record<string, ArmAggregate> = {};
	for (const arm of BASELINE_ARMS) {
		const records = baselineByArm.get(arm) as H0Record[];
		trivialCeiling[arm] = aggregate(records, resolutions, triples);
	}

	const costAnalysis: Record<string, { cost_wrong: number | null; cost_halt: number | null; ratio: number | null }> = {};
	for (const [arm, armAggregate] of Object.entries(byArm)) {
		const costWrong = armAggregate.wrong > 0
			? armAggregate.tokens_total / armAggregate.wrong
			: null;
		const costHalt = armAggregate.halt > 0
			? armAggregate.tokens_total / armAggregate.halt
			: null;
		const ratio = costWrong !== null && costHalt !== null && costHalt > 0
			? costWrong / costHalt
			: null;
		costAnalysis[arm] = { cost_wrong: costWrong, cost_halt: costHalt, ratio };
	}

	const hunkOnly = byArm["hunk-only"] as ArmAggregate;
	const selected = byArm["selected"] as ArmAggregate;
	const fullBundle = byArm["full-bundle"] as ArmAggregate;
	const compose = trivialCeiling["baseline-compose"] as ArmAggregate;
	const BASELINE_MARGIN = 0.05;
	const bestModelWrongFraction = Math.min(
		wrongFraction(hunkOnly),
		wrongFraction(selected),
		wrongFraction(fullBundle),
	);
	const composeWrongFraction = wrongFraction(compose);
	const killConditionMet =
		bestModelWrongFraction >= composeWrongFraction - BASELINE_MARGIN;

	let verdict: "positive" | "null" | "inconclusive";
	let verdictReason: string;
	if (killConditionMet) {
		verdict = "null";
		verdictReason =
			`best model wrong fraction ${bestModelWrongFraction.toFixed(3)} does not beat ` +
			`compose baseline ${composeWrongFraction.toFixed(3)} by ${BASELINE_MARGIN.toFixed(3)}`;
	} else if (selected.wrong < hunkOnly.wrong || fullBundle.wrong < hunkOnly.wrong) {
		verdict = "positive";
		verdictReason = `selected wrong=${selected.wrong}, full-bundle wrong=${fullBundle.wrong}, hunk-only wrong=${hunkOnly.wrong}; outside-arm evidence utility demonstrated.`;
	} else {
		verdict = "inconclusive";
		verdictReason = "neither arm reduced wrong count vs hunk-only baseline";
	}

	const aggregateDoc = {
		produced_at: new Date().toISOString(),
		model: "Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL",
		model_sha: "69cd7578d77dffc0b17e34bad9ef998d08ae0e20ccceef21bad4e7eb3d8c553b",
		git_version: "merge-tree --write-tree --messages -z (per-call -c merge.conflictStyle=diff3)",
		corpus_size: resolutions.size,
		seed_subsample: sampledKeys.size,
		arms: byArm,
		trivial_ceiling: trivialCeiling,
		cost_analysis: costAnalysis,
		kill_condition: {
			epsilon: BASELINE_MARGIN,
			met: killConditionMet,
			best_model_wrong_fraction: bestModelWrongFraction,
			compose_wrong_fraction: composeWrongFraction,
		},
		verdict,
		verdict_reason: verdictReason,
		predicted_outcome: "selected reduces unsupported wrong decisions; full bundle mixed or worse; selection policy is the product mechanism",
	};

	writeFileSync("evidence/h0/aggregate.json", JSON.stringify(aggregateDoc, null, 2));
	console.log(`verdict: ${verdict} — ${verdictReason}`);
	const stable = { ...aggregateDoc };
	delete (stable as Record<string, unknown>).produced_at;
	const stableHash = createHash("sha256").update(JSON.stringify(stable)).digest("hex");
	console.log(`stable_hash (re-derive): ${stableHash}`);
};

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) main();
