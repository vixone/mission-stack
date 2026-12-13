import test from "node:test";
import assert from "node:assert/strict";
import { parseDuplicate, verdictBlocks, DUP_TIERS } from "../adapters/pi/extensions/mission-stack/memory-contract.ts";

const hit = { type: "lesson", key: "stored", score: 0.97, excerpt: "Stored lesson", provenance: "bd:lesson", tier: "merge" };
const none = { verdict: "none", top_score: 0, tiers: DUP_TIERS, matches: [] };
const merge = { ...none, verdict: "merge", top_score: hit.score, matches: [hit] };
const wire = (duplicate: unknown) => JSON.stringify({ contract_version: "memory-v2", outcome: "ok", hits: [], duplicate });

test("valid duplicate responses distinguish none, merge and exact key", () => {
	assert.deepEqual(parseDuplicate(wire(none)), { ok: true, duplicate: none });
	assert.deepEqual(parseDuplicate(wire(merge)), { ok: true, duplicate: merge });
	const exact = { ...none, verdict: "existing_key", proposed_key: hit.key, top_score: 1,
		exact_key: { ...hit, score: 1, tier: "existing_key" } };
	assert.deepEqual(parseDuplicate(wire(exact), " stored "), { ok: true, duplicate: exact });
	assert.deepEqual(parseDuplicate(wire(exact)), { ok: true, duplicate: exact }, "mx can resolve the unkeyed slug");
	assert.equal(parseDuplicate(wire(exact), "other").ok, false);
});

test("malformed or inconsistent duplicate results never become successful none", () => {
	for (const value of [
		undefined, { ...none, matches: null }, { ...none, matches: [hit] }, { ...none, top_score: 0.01 },
		{ ...merge, matches: [] }, { ...merge, matches: [{ ...hit, tier: "likely" }] },
		{ ...merge, matches: [{ ...hit, provenance: undefined }] },
		{ ...merge, matches: [hit, { ...hit, key: "tail", score: 0.91, tier: "related" }] },
		{ ...merge, matches: Array.from({ length: 6 }, (_, index) => ({ ...hit, key: String(index) })) },
		{ ...none, error: "failed" },
		{ ...merge, proposed_key: hit.key }, { ...merge, matches: [hit, hit] },
		{ ...merge, verdict: "existing_key" }, { ...none, tiers: { ...DUP_TIERS, merge: 0.95 } },
	]) {
		assert.equal(parseDuplicate(wire(value)).ok, false, JSON.stringify(value));
	}
	assert.equal(parseDuplicate(wire({ ...merge, proposed_key: hit.key }), hit.key).ok, false, "self match");
	for (const value of ["", "{not json", wire(none).replace("memory-v2", "memory-v1"),
		wire(none).replace('"hits":[]', '"hits":[{}]'), wire(none).replace('"outcome":"ok"', '"outcome":"empty"')]) {
		assert.equal(parseDuplicate(value).ok, false, value);
	}
});

test("unavailable duplicate response surfaces its error with no verdict", () => {
	assert.deepEqual(parseDuplicate(JSON.stringify({
		contract_version: "memory-v2", outcome: "unavailable", hits: [], error: "index not ready",
	})), { ok: false, error: "index not ready" });
});

test("only merge and likely verdicts block a remember", () => {
	assert.equal(verdictBlocks("merge"), true);
	assert.equal(verdictBlocks("likely"), true);
	assert.equal(verdictBlocks("related"), false);
	assert.equal(verdictBlocks("none"), false);
	assert.equal(verdictBlocks("existing_key"), false);
});
