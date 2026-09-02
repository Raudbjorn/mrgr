/** Pure contracts for the separately stamped adjudicator-selection campaign. */

export const DECISIONS = ["keep_ours", "keep_theirs", "compose", "halt"] as const;
export type DecisionKind = typeof DECISIONS[number];

export const CAMPAIGN_ARMS = ["hunk-only", "selected", "full-bundle"] as const;
export type CampaignArm = typeof CAMPAIGN_ARMS[number];

export type ResponseChannel = "content" | "reasoning_content";

export type FailureKind =
	| "startup"
	| "transport"
	| "timeout"
	| "http"
	| "ambiguous-channel"
	| "schema"
	| "fabricated-citation"
	| "response-shape"
	| "statistics";

export interface TypedFailure {
	readonly kind: FailureKind;
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export type Result<T, E = TypedFailure> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: E };

export interface Decision {
	readonly decision: DecisionKind;
	readonly reason: string;
}

export interface ModelIdentity {
	readonly name: string;
	readonly sha256: string;
	readonly ggufQuant: string;
	readonly ggufMetadata: Readonly<Record<string, unknown>>;
}

export interface RuntimeIdentity {
	readonly repository: string;
	readonly commit: string;
	readonly build: string;
	readonly backend: string;
}

export interface CacheConfig {
	readonly keyType: string;
	readonly valueType: string;
}

export interface CampaignConfig {
	readonly campaignId: string;
	readonly corpusSha256: string;
	readonly decisionSchemaSha256: string;
	readonly arms: readonly CampaignArm[];
	readonly repeats: readonly number[];
	readonly temperatures: readonly number[];
	readonly seed: number;
	readonly postWarmupRequestLimitMs: number;
}

/**
 * One immutable call result. Task 2 owns I/O, but every identity needed to
 * reproduce or reject a record is represented here.
 */
export interface CampaignCallRecord {
	readonly campaignId: string;
	readonly pairId: string;
	/** SHA-256 of canonical campaign/pair identity and this call's conditions. */
	readonly identityDigest: string;
	readonly model: ModelIdentity;
	readonly runtime: RuntimeIdentity;
	readonly cache: CacheConfig;
	readonly serverConfiguration: Readonly<Record<string, unknown>>;
	readonly promptId: string;
	readonly tripleId: string;
	readonly arm: CampaignArm;
	readonly repeat: number;
	readonly temperature: number;
	readonly seed: number;
	readonly timings: Readonly<{ totalMs: number; promptMs?: number; generationMs?: number; warm: boolean }>;
	readonly tokens: Readonly<{ input: number; output: number }>;
	readonly decision: Decision | null;
	readonly citations: readonly string[];
	readonly schemaValid: boolean;
	readonly answerSourceChannel: ResponseChannel | null;
	readonly failure: TypedFailure | null;
}

export interface RawResponse {
	readonly transportFailure?: TypedFailure;
	readonly message?: Readonly<{
		content?: unknown;
		reasoning_content?: unknown;
	}>;
}

export interface NormalizedResponse {
	readonly channel: ResponseChannel;
	readonly text: string;
	/** Present only for a decision promoted from reasoning_content. */
	readonly decision?: Decision;
}
