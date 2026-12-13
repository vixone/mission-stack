import assert from "node:assert/strict";
import test from "node:test";
import { briefingCounter, planBriefing } from "../adapters/pi/extensions/mission-stack/context-coordinator.ts";
import type { RecallHit } from "../adapters/pi/extensions/mission-stack/memory-contract.ts";

const hit: RecallHit = { id: "fixture", revision: 1, claim: "Use the fixture.", rationale: "No live writes.",
	applies_when: "Testing.", source: "issue:mission-fixture", project: "fixture", kind: "lesson" };
const count = briefingCounter({ provider: "openai", id: "gpt-5.2" }) ?? Buffer.byteLength;

test("retained compaction blocks count toward the automatic briefing budget", () => {
	const summary = `<memory-brief>\n${"x".repeat(420)}\n</memory-brief>\n`;
	assert.equal(planBriefing([hit], [{ role: "compactionSummary", summary }], count, 3), "");
	assert.match(planBriefing([hit], [{ role: "compactionSummary", summary: "x".repeat(600) }], count, 3), /fixture@1/);
});

test("revisions deduplicate against retained citations, not a second ranking pass", () => {
	const messages = [{ role: "branchSummary", summary: "Used [memory:fixture@1]." }];
	const content = planBriefing([hit, { ...hit, revision: 2 }, { ...hit, id: "another" }], messages, count, 1);
	assert.match(content, /fixture@2/);
	assert.doesNotMatch(content, /fixture@1|another@1/);
});
