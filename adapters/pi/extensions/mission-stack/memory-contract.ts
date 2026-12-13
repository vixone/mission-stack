/** Runtime boundary for the mx memory-v2 wire contract used by Pi. */

import Type, { type Static } from "typebox";
import Value from "typebox/value";

export const CONTRACT_VERSION = "memory-v2";

export type RecallHit = {
	id: string;
	revision: number;
	claim: string;
	rationale: string;
	applies_when: string;
	source: string;
	project?: string;
	kind: string;
	title?: string;
};

type VectorStatus = { state: "ready" | "partial" | "unavailable" | "invalid"; present: number; pending: number };
export type RecallStatus = {
	verified: boolean;
	pending: number;
	source: string;
	checked: string;
	vectors?: VectorStatus;
	lesson_vectors?: VectorStatus;
};
export type RecallDiagnostic = { id: string; reason: string; terms?: number; coverage?: number; cosine?: number };
type RecallOutcome = "ok" | "empty" | "degraded" | "unavailable" | "error";
export type RecallResult =
	| { ok: true; outcome: RecallOutcome; hits: RecallHit[]; error?: string; status?: RecallStatus; diagnostics?: RecallDiagnostic[]; semantic?: string }
	| { ok: false; error: string };

export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRecallHit(value: unknown): value is RecallHit {
	return isJsonObject(value) && typeof value.id === "string" && value.id.trim().length > 0 &&
		typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
		typeof value.claim === "string" && typeof value.rationale === "string" &&
		typeof value.applies_when === "string" && typeof value.source === "string" &&
		typeof value.kind === "string" && (value.project === undefined || typeof value.project === "string") &&
		(value.title === undefined || typeof value.title === "string");
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isVectorStatus(value: unknown): value is VectorStatus {
	if (!isJsonObject(value) || !isCount(value.present) || !isCount(value.pending)) return false;
	switch (value.state) {
		case "ready": return value.present > 0 && value.pending === 0;
		case "partial": return value.present > 0 && value.pending > 0;
		case "unavailable": return value.present === 0;
		case "invalid": return true;
		default: return false;
	}
}

function isRecallStatus(value: unknown): value is RecallStatus {
	return isJsonObject(value) && typeof value.verified === "boolean" &&
		isCount(value.pending) && typeof value.source === "string" && typeof value.checked === "string" &&
		(value.vectors === undefined || isVectorStatus(value.vectors)) &&
		(value.lesson_vectors === undefined || isVectorStatus(value.lesson_vectors));
}

function isRecallDiagnostic(value: unknown): value is RecallDiagnostic {
	return isJsonObject(value) && typeof value.id === "string" && typeof value.reason === "string" &&
		[value.terms, value.coverage, value.cosine].every(metric => metric === undefined || (typeof metric === "number" && Number.isFinite(metric)));
}

export function parseRecallV2(stdout: string): RecallResult {
	let value: unknown;
	try {
		value = JSON.parse(stdout);
	} catch {
		return { ok: false, error: "malformed JSON from mx memory" };
	}
	if (!isJsonObject(value) || value.contract_version !== CONTRACT_VERSION) {
		return { ok: false, error: "contract version mismatch: expected memory-v2" };
	}
	const { outcome, hits, error, status, diagnostics, semantic } = value;
	if ((outcome !== "ok" && outcome !== "empty" && outcome !== "degraded" && outcome !== "unavailable" && outcome !== "error") ||
		!Array.isArray(hits) || !hits.every(isRecallHit) || (outcome === "empty" && hits.length !== 0) ||
		(error !== undefined && typeof error !== "string") || (status !== undefined && !isRecallStatus(status)) ||
		(diagnostics !== undefined && (!Array.isArray(diagnostics) || !diagnostics.every(isRecallDiagnostic))) ||
		(semantic !== undefined && typeof semantic !== "string")) {
		return { ok: false, error: "invalid memory-v2 response" };
	}
	return { ok: true, outcome, hits, error, status, diagnostics, semantic };
}

export function recallIdentity(hit: Pick<RecallHit, "id" | "revision">): string {
	return `${encodeURIComponent(hit.id.toWellFormed())}@${hit.revision}`;
}

export function renderRecallHit(hit: RecallHit): string {
	const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
	return `${oneLine(hit.claim)}\nReason: ${oneLine(hit.rationale)}\nApplies when: ${oneLine(hit.applies_when)}\nSource: ${oneLine(hit.source)} [memory:${recallIdentity(hit)}]`;
}

/** Calibrated by mx. Pi validates the wire values but does not rescore lessons. */
export const DUP_TIERS = { merge: 0.96, likely: 0.93, related: 0.9 } as const;

const MatchTier = Type.Union([Type.Literal("merge"), Type.Literal("likely"), Type.Literal("related")]);
const LessonHit = Type.Object({
	type: Type.Literal("lesson"),
	key: Type.String({ minLength: 1 }),
	score: Type.Number({ minimum: 0, maximum: 1 }),
	excerpt: Type.String(),
	provenance: Type.Literal("bd:lesson"),
});
const Match = Type.Object({ ...LessonHit.properties, tier: MatchTier }, { additionalProperties: false });
const Duplicate = Type.Object({
	proposed_key: Type.Optional(Type.String({ minLength: 1 })),
	verdict: Type.Union([MatchTier, Type.Literal("none"), Type.Literal("existing_key")]),
	top_score: Type.Number({ minimum: 0, maximum: 1 }),
	tiers: Type.Object({
		merge: Type.Literal(DUP_TIERS.merge),
		likely: Type.Literal(DUP_TIERS.likely),
		related: Type.Literal(DUP_TIERS.related),
	}),
	matches: Type.Array(Match, { maxItems: 5 }),
	exact_key: Type.Optional(Type.Object({
		...LessonHit.properties, score: Type.Literal(1), tier: Type.Literal("existing_key"),
	}, { additionalProperties: false })),
}, { additionalProperties: false });

export type DuplicateResult = Static<typeof Duplicate>;
export type DuplicateMatch = Static<typeof Match>;
export type DuplicateCheck = { ok: true; duplicate: DuplicateResult } | { ok: false; error: string };

export function parseDuplicate(stdout: string, proposedKey?: string): DuplicateCheck {
	let value: unknown;
	try {
		value = JSON.parse(stdout);
	} catch {
		return { ok: false, error: "malformed JSON from mx memory check-duplicate" };
	}
	if (!isJsonObject(value) || value.contract_version !== CONTRACT_VERSION) {
		return { ok: false, error: "contract version mismatch: expected memory-v2" };
	}
	const { outcome, hits, error, duplicate } = value;
	const invalid = { ok: false, error: "invalid memory-v2 duplicate response" } as const;
	if (!Array.isArray(hits) || hits.length !== 0) return invalid;
	if (outcome === "unavailable" && duplicate === undefined && typeof error === "string" && error.trim()) {
		return { ok: false, error };
	}
	if (outcome !== "ok" || error !== undefined || !Value.Check(Duplicate, duplicate)) return invalid;
	const requestedKey = proposedKey?.trim() || undefined;
	// mx can resolve a default slug to an existing key on an unkeyed write.
	if ((requestedKey || duplicate.verdict !== "existing_key") && duplicate.proposed_key !== requestedKey) return invalid;

	const keys = new Set<string>();
	for (const [i, match] of duplicate.matches.entries()) {
		const expectedTier = match.score >= DUP_TIERS.merge ? "merge"
			: match.score >= DUP_TIERS.likely ? "likely"
			: match.score >= DUP_TIERS.related ? "related" : undefined;
		if (match.tier !== expectedTier || keys.has(match.key) || match.key === duplicate.proposed_key ||
			(i > 0 && (match.score > duplicate.matches[i - 1].score || duplicate.matches[i - 1].score - match.score > 0.05))) return invalid;
		keys.add(match.key);
	}
	const top = duplicate.matches[0];
	if (duplicate.verdict === "existing_key") {
		if (!duplicate.exact_key || duplicate.exact_key.key !== duplicate.proposed_key || duplicate.top_score !== 1) return invalid;
	} else if (duplicate.exact_key || duplicate.verdict !== (top?.tier ?? "none") ||
		duplicate.top_score !== (top?.score ?? 0)) return invalid;

	return { ok: true, duplicate };
}

export function verdictBlocks(verdict: DuplicateResult["verdict"]): boolean {
	return verdict === "merge" || verdict === "likely";
}
