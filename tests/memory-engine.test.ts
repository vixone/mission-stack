import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { memoryEngine } from "../adapters/pi/extensions/mission-stack/stack-config.ts";

test("Pi no longer runs separate focus enrichment", () => {
	const focus = readFileSync(new URL("../adapters/pi/extensions/mission-stack/focus-land.ts", import.meta.url), "utf8");
	assert.doesNotMatch(focus, /\b(?:fetchPriorArt|fetchBlastRadius)\s*\(/);
});

test("only a private installed marker opts fresh sessions into v2", (t) => {
	const home = mkdtempSync(join(tmpdir(), "memory-marker-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const env = { HOME: home };
	const marker = join(home, ".pi/state/memory-engine");
	mkdirSync(join(home, ".pi/state"), { recursive: true });
	assert.equal(memoryEngine(env), "disabled");
	for (const engine of ["v2", "legacy", "shadow"]) {
		assert.equal(memoryEngine({ ...env, MS_MEMORY_ENGINE: engine }), "disabled", "env cannot activate an unverified profile");
	}
	writeFileSync(marker, "legacy\n", { mode: 0o600 });
	assert.equal(memoryEngine({ ...env, MS_MEMORY_ENGINE: "v2" }), "disabled");
	writeFileSync(marker, "v2\n");
	assert.equal(memoryEngine(env), "v2");
	assert.equal(memoryEngine({ ...env, MS_MEMORY_ENGINE: "disabled" }), "disabled");
	assert.equal(memoryEngine({ ...env, MS_MEMORY_ENGINE: "legacy" }), "disabled");
	assert.equal(memoryEngine({ ...env, MS_MEMORY_ENGINE: "shadow" }), "v2");
	chmodSync(marker, 0o666);
	assert.equal(memoryEngine(env), "disabled");
	rmSync(marker);
	writeFileSync(join(home, "unverified"), "v2\n", { mode: 0o600 });
	symlinkSync(join(home, "unverified"), marker);
	assert.equal(memoryEngine(env), "disabled");
});
