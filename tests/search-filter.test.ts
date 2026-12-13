import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryClient, type ExecFn, type MemoryExecResult } from "../adapters/pi/extensions/mission-stack/memory-client.ts";

const wire = (outcome: string, extra = {}) => JSON.stringify({ contract_version: "memory-v2", outcome, hits: [], ...extra });

test("configured mx receives literal argv and inherited store and model settings", async t => {
	const home = mkdtempSync(join(tmpdir(), "pi-mx-argv-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const env = { HOME: home, MX_BIN: join(home, "custom mx"), MX_DB: join(home, "mx.db"), MEMORY_MODEL_DIR: join(home, "models") };
	for (const [key, value] of Object.entries(env)) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	const calls: string[][] = [];
	const exec: ExecFn = async (command, args, opts) => {
		assert.equal(command, env.MX_BIN);
		assert.equal(process.env.MX_DB, env.MX_DB);
		assert.equal(process.env.MEMORY_MODEL_DIR, env.MEMORY_MODEL_DIR);
		assert.equal(opts?.cwd, home);
		calls.push(args);
		return { code: 0, stdout: wire("empty"), stderr: "" };
	};
	const client = createMemoryClient(exec);
	const result = await client.lookup("--taint 'rollout'; $(literal)", {
		mode: "archive", project: "fixture", domain: "eks", typeFilter: "finding", mission: "mission-x",
		diagnostic: true, noModel: true, cwd: home,
	});
	assert.ok(result.ok && result.outcome === "empty");
	await client.verifyStatus({ cwd: home });
	await client.rebuild({ cwd: home });
	await client.reconcile({ cwd: home, noModel: true });
	assert.deepEqual(calls, [
		["memory", "lookup", "--mode", "archive", "--query=--taint 'rollout'; $(literal)", "--project", "fixture",
			"--domain", "eks", "--kind", "finding", "--mission", "mission-x", "--diagnostic", "--no-model", "--json"],
		["memory", "status", "--verify", "--json"],
		["memory", "rebuild", "--json"],
		["memory", "reconcile", "--no-model", "--json"],
	]);
});

test("native duplicate check forwards a literal passage and proposed key", async () => {
	const duplicate = { proposed_key: "eks-foo", verdict: "none", top_score: 0, tiers: { merge: 0.96, likely: 0.93, related: 0.9 }, matches: [] };
	const client = createMemoryClient(async (_bin, args, opts) => {
		assert.deepEqual(args, ["memory", "check-duplicate", "--text", "some lesson's text", "--key", "eks-foo", "--json"]);
		assert.equal(opts?.timeout, 500);
		return { code: 0, stdout: wire("ok", { duplicate }), stderr: "" };
	});
	assert.deepEqual(await client.checkDuplicateStructured("some lesson's text", { proposedKey: "eks-foo", timeout: 500 }), { ok: true, duplicate });
});

test("nonzero duplicate exits, kills and timeouts cannot yield a none verdict", async () => {
	const duplicate = { verdict: "none", top_score: 0, tiers: { merge: 0.96, likely: 0.93, related: 0.9 }, matches: [] };
	const success = wire("ok", { duplicate });
	const cases: Array<[MemoryExecResult, string]> = [
		[{ code: 1, stdout: success, stderr: "" }, "failed (exit 1)"],
		[{ code: 1, stdout: wire("unavailable", { error: "index not built" }), stderr: "" }, "index not built"],
		[{ code: 0, killed: true, stdout: success, stderr: "" }, "terminated (timeout or cancellation)"],
		[{ code: 0, truncated: true, stdout: success, stderr: "" }, "output exceeded its limit"],
	];
	for (const [res, error] of cases) {
		assert.deepEqual(await createMemoryClient(async () => res).checkDuplicateStructured("fixture"), {
			ok: false, error: error === "index not built" ? error : `mx memory check-duplicate ${error}`,
		});
	}
	const client = createMemoryClient(async () => { throw new Error("deadline exceeded"); });
	assert.deepEqual(await client.checkDuplicateStructured("fixture"), { ok: false, error: "deadline exceeded" });
});

test("native lookup surfaces a nonzero unavailable envelope", async () => {
	const client = createMemoryClient(async () => ({ code: 1, stdout: wire("unavailable", { error: "index not built" }), stderr: "" }));
	const result = await client.lookup("q", { mode: "recall", project: "fixture" });
	assert.ok(result.ok && result.outcome === "unavailable");
	assert.equal(result.error, "index not built");
});
