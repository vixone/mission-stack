import assert from "node:assert/strict";
import test from "node:test";
import { isMissionPlanId } from "../adapters/pi/support/mission-id.ts";

test("mission goal accepts exact mx IDs, including children and custom prefixes", () => {
	for (const id of ["mission-abcd", "mission-abcd.1.2", "other-xxxx"]) {
		assert.equal(isMissionPlanId(id), true, id);
	}
	for (const id of [null, "", "--help", "mission-abcd.0", " mission-abcd", "mission-abcd; true", `mission-${"x".repeat(128)}`]) {
		assert.equal(isMissionPlanId(id), false, String(id));
	}
});
