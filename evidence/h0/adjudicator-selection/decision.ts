import { DECISIONS, type Decision, type Result, type TypedFailure } from "./types.js";

const MAX_REASON_CODE_POINTS = 800;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaFailure(message: string): Result<never> {
	return { ok: false, error: { kind: "schema", message } };
}

/** Mirrors evidence/h0/decision-schema.json without accepting extensions. */
export function validateDecision(value: unknown): Result<Decision, TypedFailure> {
	if (!isObject(value)) return schemaFailure("decision response must be an object");
	const keys = Object.keys(value);
	if (keys.length !== 2 || !keys.includes("decision") || !keys.includes("reason")) {
		return schemaFailure("decision response must contain only decision and reason");
	}
	if (typeof value.decision !== "string" || !DECISIONS.includes(value.decision as Decision["decision"])) {
		return schemaFailure("decision must be one of keep_ours, keep_theirs, compose, halt");
	}
	if (typeof value.reason !== "string") return schemaFailure("reason must be a string");
	if (Array.from(value.reason).length > MAX_REASON_CODE_POINTS) {
		return schemaFailure(`reason must contain at most ${MAX_REASON_CODE_POINTS} characters`);
	}
	return { ok: true, value: { decision: value.decision as Decision["decision"], reason: value.reason } };
}
