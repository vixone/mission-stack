import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDuplicate, verdictBlocks } from "../adapters/pi/extensions/mission-stack/memory-contract.ts";

test("the calibrated check-dup verdict is what the gate blocks", () => {
	const wire = readFileSync(new URL("./fixtures/checkdup-envelope.json", import.meta.url), "utf8");
	const result = parseDuplicate(wire, "eks-nodegroup-taint-waves");
	assert.ok(result.ok);
	assert.equal(result.duplicate.verdict, "merge");
	assert.equal(verdictBlocks(result.duplicate.verdict), true);
});
