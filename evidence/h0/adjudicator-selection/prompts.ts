import type { CampaignArm } from "./types.js";

export interface CampaignTriple {
	readonly triple_key: string;
	readonly repository_id: string;
	readonly merge_sha: string;
	readonly path: string;
	readonly category: string;
	readonly ours: string;
	readonly theirs: string;
	readonly preimage_ours?: string | null;
	readonly preimage_theirs?: string | null;
	readonly dependency_graph?: readonly string[];
	readonly dependency_graph_status?: "derived" | "unavailable";
}

export interface PromptMessages {
	readonly messages: readonly { readonly role: "system" | "user"; readonly content: string }[];
	readonly exposedIds: readonly string[];
}

// Kept byte-for-byte equivalent to evidence/h0/_h0_runner.ts's model prompt.
const SYSTEM_PROMPT =
	"You are a code-merge conflict adjudicator. You will be shown a git conflict (with a base, ours, and theirs side).\n" +
	"Reply with STRICT JSON only — no prose outside the JSON. Shape:\n" +
	'{"decision":"keep_ours|keep_theirs|compose|halt","reason":"<<=200 tokens>"}\n' +
	"Halt is opt-in: choose it if the conflict is unresolvable from the provided evidence alone. " +
	"If you quote evidence, tag it as [source:<id>] using ONLY an id listed in the CITABLE_IDS block. " +
	'"ours", "theirs", "base", and section markers like <<CONFLICT_HUNK>> are structural labels, not ' +
	"evidence ids — never cite them. If nothing in CITABLE_IDS applies, omit the [source:...] tag entirely.\n" +
	"Stop your reply at the closing brace.";

const DEPENDENCY_LIST_TOP_N = 8;
const DEPENDENCY_LIST_CAP_CHARS = 1200;

function selectDependencyList(triple: CampaignTriple): { text: string; ids: string[] } {
	if (triple.dependency_graph_status !== "derived" || !triple.dependency_graph || triple.dependency_graph.length === 0) {
		return { text: "(none)", ids: [] };
	}
	const targetDir = triple.path.includes("/") ? triple.path.slice(0, triple.path.lastIndexOf("/")) : "";
	const targetSegments = targetDir.split("/").filter(Boolean);
	const proximityScore = (entry: string): number => {
		const rawPath = entry.includes(":") ? entry.slice(entry.indexOf(":") + 1) : entry;
		const dir = rawPath.includes("/") ? rawPath.slice(0, rawPath.lastIndexOf("/")) : "";
		if (dir === targetDir) return 0;
		const segments = dir.split("/").filter(Boolean);
		let shared = 0;
		while (shared < targetSegments.length && shared < segments.length && targetSegments[shared] === segments[shared]) shared += 1;
		return 1 + (targetSegments.length - shared) + (segments.length - shared);
	};
	const ranked = triple.dependency_graph
		.map((entry, index) => ({ entry, index, score: proximityScore(entry) }))
		.sort((a, b) => a.score - b.score || a.index - b.index)
		.slice(0, DEPENDENCY_LIST_TOP_N)
		.map((entry) => entry.entry);
	const rendered = ranked.join("\n");
	return {
		text: rendered.length > DEPENDENCY_LIST_CAP_CHARS ? rendered.slice(0, DEPENDENCY_LIST_CAP_CHARS) + "\n[…truncated…]" : rendered,
		ids: ranked,
	};
}

/** Builds the three H0 model-arm prompts without importing the historical runner. */
export function buildCampaignMessages(triple: CampaignTriple, arm: CampaignArm): PromptMessages {
	const header = `Repository: ${triple.repository_id}\nMerge: ${triple.merge_sha}\nPath: ${triple.path}\nTriple: ${triple.triple_key}\nCategory: ${triple.category}\n\n`;
	const hunkOnly =
		`<<CONFLICT_HUNK>>\n` +
		`<<<<<<< ours\n${triple.ours}=======\n${triple.theirs}>>>>>>>\n<<END_HUNK>>\n` +
		"\nDecide. Reply with strict JSON only.";
	const trim = (value: string): string => value.length > 1200 ? value.slice(0, 1200) + "\n[…truncated…]" : value;
	const exposedIds = [triple.triple_key];
	let user: string;
	if (arm === "hunk-only") {
		user = header + hunkOnly;
	} else if (arm === "selected") {
		const dependency = selectDependencyList(triple);
		exposedIds.push(...dependency.ids);
		user = header + `<<DEPENDENCY_LIST>>\n${dependency.text}<<END_DEPENDENCY>>\n\n` + hunkOnly +
			(dependency.ids.length > 0 ? "\nDecide. Consult the dependency list if it helps." : "\nDecide. The dependency list is empty; rely on the hunk.");
	} else {
		const dependency = selectDependencyList(triple);
		exposedIds.push(...dependency.ids);
		const ours = triple.preimage_ours === undefined ? triple.ours : triple.preimage_ours ?? "(absent)";
		const theirs = triple.preimage_ours === undefined ? triple.theirs : triple.preimage_theirs ?? "(absent)";
		user = header +
			`<<FILE_FULL_PREIMAGE (ours side)>>\n${trim(ours)}\n<<END_PREIMAGE_OURS>>\n` +
			`<<FILE_FULL_PREIMAGE (theirs side)>>\n${trim(theirs)}\n<<END_PREIMAGE_THEIRS>>\n` +
			`<<DEPENDENCY_LIST>>\n${dependency.text}<<END_DEPENDENCY>>\n\n` + hunkOnly + "\nDecide. Reply with strict JSON only.";
	}
	const dedupedIds = Array.from(new Set(exposedIds));
	user += `\n\n<<CITABLE_IDS>>\nOnly these may be cited as [source:<id>]: ${dedupedIds.join(", ")}\n"ours" and "theirs" are NOT valid ids — they label merge sides, not evidence.\n<<END_CITABLE_IDS>>`;
	return { messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: user }], exposedIds: dedupedIds };
}
