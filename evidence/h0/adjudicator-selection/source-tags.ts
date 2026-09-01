const SOURCE_TAG = /\[source:([^\]\r\n]+)\]/g;

/** Extracts only exact, case-sensitive [source:<id>] tags and normalizes lists. */
export function parseSourceTags(text: string): string[] {
	const tags: string[] = [];
	for (const match of text.matchAll(SOURCE_TAG)) {
		for (const identifier of match[1]!.split(",")) {
			const normalized = identifier.trim();
			if (normalized !== "") tags.push(normalized);
		}
	}
	return tags;
}
