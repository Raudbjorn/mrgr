import { validateDecision } from "./decision.js";
import type { Decision, NormalizedResponse, RawResponse, Result } from "./types.js";

function completeJsonObjects(text: string): unknown[] {
	const values: unknown[] = [];
	let cursor = 0;
	while (cursor < text.length) {
		const start = text.indexOf("{", cursor);
		if (start === -1) break;
		let depth = 0;
		let inString = false;
		let escaped = false;
		let end = -1;
		for (let index = start; index < text.length; index += 1) {
			const character = text[index]!;
			if (inString) {
				if (escaped) escaped = false;
				else if (character === "\\") escaped = true;
				else if (character === '"') inString = false;
				continue;
			}
			if (character === '"') inString = true;
			else if (character === "{") depth += 1;
			else if (character === "}") {
				depth -= 1;
				if (depth === 0) {
					end = index;
					break;
				}
			}
		}
		if (end === -1) {
			// This opening brace is malformed prose, not a complete JSON object.
			// A later brace can still start the one valid decision object.
			cursor = start + 1;
			continue;
		}
		try {
			values.push(JSON.parse(text.slice(start, end + 1)));
			cursor = end + 1;
		} catch {
			// Invalid outer prose may contain a later complete JSON object. A
			// successfully parsed outer object, by contrast, skips its internals
			// and therefore cannot cause us to cherry-pick a nested object.
			cursor = start + 1;
		}
	}
	return values;
}

/**
 * Applies the generic two-channel contract. Content is deliberately not
 * parsed here: the caller validates the selected response against the schema.
 * reasoning_content is special because a chain may contain prose around JSON.
 */
export function normalizeResponse(response: RawResponse): Result<NormalizedResponse> {
	if (response.transportFailure !== undefined) return { ok: false, error: response.transportFailure };
	const message = response.message;
	if (message === undefined) {
		return { ok: false, error: { kind: "response-shape", message: "response has no message" } };
	}
	if (typeof message.content === "string" && message.content.trim() !== "") {
		return { ok: true, value: { channel: "content", text: message.content } };
	}
	if (typeof message.reasoning_content !== "string") {
		return {
			ok: false,
			error: { kind: "response-shape", message: "response has no usable content or reasoning_content string" },
		};
	}
	const candidates = completeJsonObjects(message.reasoning_content)
		.map((candidate) => ({ candidate, decision: validateDecision(candidate) }))
		.filter((candidate): candidate is { candidate: unknown; decision: { ok: true; value: Decision } } => candidate.decision.ok);
	if (candidates.length === 0) {
		return {
			ok: false,
			error: { kind: "schema", message: "reasoning_content contained zero schema-valid decision objects" },
		};
	}
	if (candidates.length > 1) {
		return {
			ok: false,
			error: { kind: "ambiguous-channel", message: "reasoning_content contained multiple schema-valid decision objects" },
		};
	}
	const decision = candidates[0]!.decision.value;
	return { ok: true, value: { channel: "reasoning_content", text: JSON.stringify(decision), decision } };
}
