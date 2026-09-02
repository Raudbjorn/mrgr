const LINE_FEED = 0x0a;

export interface DecodedJournalRecord {
	readonly lineNumber: number;
	readonly value: unknown;
}

export type JournalDecodeError = Readonly<{
	kind: "incomplete-tail";
	message: string;
	committedByteLength: number;
}> | Readonly<{
	kind: "blank-line" | "invalid-json";
	message: string;
}>;

export type JournalDecodeResult =
	| Readonly<{ ok: true; records: readonly DecodedJournalRecord[] }>
	| Readonly<{ ok: false; error: JournalDecodeError }>;

/** Decode only records committed by a trailing LF. Callers may recover an incomplete tail only while holding the pair lock. */
export function decodeCommittedJsonl(bytes: Uint8Array): JournalDecodeResult {
	if (bytes.byteLength === 0) return { ok: true, records: [] };
	if (bytes[bytes.byteLength - 1] !== LINE_FEED) {
		return {
			ok: false,
			error: {
				kind: "incomplete-tail",
				message: "journal is not newline-terminated; its final fragment is uncommitted",
				committedByteLength: bytes.lastIndexOf(LINE_FEED) + 1,
			},
		};
	}
	const lines = Buffer.from(bytes).toString("utf8").split("\n");
	lines.pop(); // The required trailing LF produces exactly one framing sentinel.
	const records: DecodedJournalRecord[] = [];
	for (const [index, line] of lines.entries()) {
		const lineNumber = index + 1;
		if (line === "") return { ok: false, error: { kind: "blank-line", message: `journal contains blank line ${lineNumber}` } };
		try { records.push({ lineNumber, value: JSON.parse(line) as unknown }); }
		catch { return { ok: false, error: { kind: "invalid-json", message: `journal line ${lineNumber} is not valid JSON` } }; }
	}
	return { ok: true, records };
}
