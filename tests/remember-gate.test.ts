import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createEventBus } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/event-bus.js";
import { createExtensionRuntime, loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { parseMxWrite, registerRememberGate } from "../adapters/pi/extensions/mission-stack/remember-gate.ts";
import { DUP_TIERS } from "../adapters/pi/extensions/mission-stack/memory-contract.ts";
import type { MemoryExecResult } from "../adapters/pi/extensions/mission-stack/memory-client.ts";

const key = "envoy-nginx-header-buffer-annotations-inert";
const body = "Header annotations are inert.\nThe proxy's body limit is 50Mi; preserve its cap.";
const shellQuote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const suffixes = [`--replace --key ${key}`, `--key ${key} --replace`, `--key ${key}`, `--key=${key}`];

for (const suffix of suffixes) {
	test(`escaped apostrophe and literal separators preserve the update key: ${suffix}`, () => {
		const text = body + " Literal && and || operators\nstay in the body.";
		assert.deepEqual(parseMxWrite(`mx remember ${shellQuote(text)} ${suffix}`), { kind: "remember", text, key });
	});
}

test("quoted separators and real compound command boundaries stay distinct", () => {
	const command = `printf 'before; && ||' && mx remember ${shellQuote(body)} --key ${key}; printf after`;
	assert.deepEqual(parseMxWrite(command), { kind: "remember", text: body, key });
});

test("double quotes, escaped quotes, and literal backslashes preserve the key", () => {
	const text = 'The proxy says "retain; && || limits". Path C:\\config.';
	const quoted = '"' + text.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
	assert.deepEqual(parseMxWrite(`mx remember ${quoted} --key ${key}`), { kind: "remember", text, key });
});

test("an escaped separator outside quotes is not a command boundary", () => {
	assert.deepEqual(parseMxWrite(`mx remember cap\\;retain --key ${key}`), { kind: "remember", text: "cap;retain", key });
});

// Use the real Pi hook registration. Stub only the native subprocess.
async function gateHarness(t: TestContext, opts: {
	unenrolled?: boolean;
	duplicate?: MemoryExecResult;
	reconcile?: MemoryExecResult;
} = {}) {
	const home = mkdtempSync(join(tmpdir(), "pi-remember-gate-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	if (!opts.unenrolled) {
		const state = join(home, ".pi", "state");
		mkdirSync(state, { recursive: true });
		writeFileSync(join(state, "memory-engine"), "v2\n", { mode: 0o600 });
	}
	const bin = join(home, "configured-mx");
	for (const [k, v] of Object.entries({
		HOME: home, MX_BIN: bin, MX_DB: join(home, "mx.db"), MS_MEMORY_ENGINE: undefined,
		MS_REMEMBER_GATE_DISABLED: undefined, MS_DEDUP_DISABLED: undefined, MS_KNOWLEDGE_MAINTENANCE_DISABLED: undefined,
	})) {
		const prev = process.env[k];
		if (v === undefined) delete process.env[k]; else process.env[k] = v;
		t.after(() => { if (prev === undefined) delete process.env[k]; else process.env[k] = prev; });
	}
	const calls: string[][] = [];
	const warnings: string[] = [];
	let maintenance = 0;
	const extension = await loadExtensionFromFactory((pi) => {
		registerRememberGate({
			...pi,
			exec: async (command, args, execOpts) => {
				assert.equal(command, bin);
				assert.equal(execOpts?.cwd, home);
				calls.push(args);
				const base = { contract_version: "memory-v2", outcome: "ok", hits: [] };
				const ok = (out: object) => ({ code: 0, stdout: JSON.stringify({ ...base, ...out }), stderr: "" });
				if (args[1] === "reconcile") {
					return { ...(opts.reconcile ?? ok({ status: { verified: true, pending: 0, source: "fixture", checked: "fixture",
						lesson_vectors: { state: "ready", present: 1, pending: 0 } } })), killed: false };
				}
				const proposedKey = args.includes("--key") ? args[args.indexOf("--key") + 1] : undefined;
				const hit = { type: "lesson", key, score: 0.982, excerpt: "Header annotation lesson", provenance: "bd:lesson", tier: "merge" };
				const exact = proposedKey === key;
				return { ...(opts.duplicate ?? ok({
					duplicate: {
						proposed_key: proposedKey, verdict: exact ? "existing_key" : "merge",
						top_score: exact ? 1 : hit.score, tiers: DUP_TIERS,
						matches: exact ? [] : [hit],
						exact_key: exact ? { ...hit, score: 1, tier: "existing_key" } : undefined,
					},
				})), killed: opts.duplicate?.killed ?? false };
			},
		}, () => { maintenance++; });
	}, home, createEventBus(), createExtensionRuntime());
	const handler = extension.handlers.get("tool_call")?.[0];
	assert.ok(handler);
	const resultHandler = extension.handlers.get("tool_result")?.[0];
	assert.ok(resultHandler);
	const ctx = { cwd: home, hasUI: true, ui: { notify: (message: string) => warnings.push(message) } };
	return {
		calls, warnings, maintenance: () => maintenance,
		run: (command: string) => handler({ type: "tool_call", toolName: "bash", toolCallId: "regression", input: { command } }, ctx),
		finish: (command: string, isError = false) => resultHandler(
			{ type: "tool_result", toolName: "bash", toolCallId: "regression", input: { command }, content: [], isError, details: undefined },
			ctx,
		),
	};
}

for (const suffix of suffixes) {
	test(`gate forwards the full lesson and self-exclusion key: ${suffix}`, async t => {
		const gate = await gateHarness(t);
		assert.equal(await gate.run(`mx remember ${shellQuote(body)} ${suffix}`), undefined);
		assert.equal(gate.calls.length, 1);
		const args = gate.calls[0];
		assert.equal(args[args.indexOf("--text") + 1], body);
		assert.equal(args[args.indexOf("--key") + 1], key);
		assert.ok(args.includes("--json"));
	});
}

for (const suffix of ["", "--key new-header-lesson"]) {
	test(`gate still blocks a genuine new duplicate: ${suffix || "auto key"}`, async t => {
		const gate = await gateHarness(t);
		const result = await gate.run(`mx remember ${shellQuote(body)} ${suffix}`);
		assert.ok(result && typeof result === "object" && "block" in result && "reason" in result);
		assert.equal(result.block, true);
		assert.equal(typeof result.reason, "string");
		assert.match(String(result.reason), /merge candidate/);
	});
}

test("bd commands are no longer intercepted", () => {
	assert.equal(parseMxWrite(`bd remember ${shellQuote(body)} --key ${key}`), null);
	assert.equal(parseMxWrite(`bd create 'x' -d 'y'`), null);
});

test("an inline MX_DB is reported so the gate can skip indexing it", () => {
	assert.deepEqual(parseMxWrite(`MX_DB=/tmp/x mx remember ${shellQuote(body)} --key ${key}`), { kind: "remember", text: body, key, db: "/tmp/x" });
	assert.deepEqual(parseMxWrite(`export MX_DB=/tmp/y; mx remember ${shellQuote(body)} --key ${key}`), { kind: "remember", text: body, key, db: "/tmp/y" });
});

for (const kind of ["create", "note mission-ws2", "comment mission-ws2"]) {
	test(`secrets in mx ${kind} are left to mx (exit 3), not blocked here`, async t => {
		const gate = await gateHarness(t);
		// Synthetic PEM marker, no real credential material.
		const result = await gate.run(`mx ${kind} ${shellQuote(body + " -----BEGIN PRIVATE KEY-----")}`);
		assert.equal(result, undefined);
		assert.equal(gate.calls.length, 0, "only remember reaches the mx memory");
	});
}

for (const suffix of ["", ` --key ${key}`]) {
	test(`successful mx remember reconciles once without also starting maintenance${suffix}`, async t => {
		const gate = await gateHarness(t);
		const lesson = "Run `mx memory reconcile` after restoring the model.";
		await gate.finish(`mx remember ${shellQuote(lesson)}${suffix}`);
		assert.deepEqual(gate.calls, [["memory", "reconcile", "--json"]]);
		assert.equal(gate.maintenance(), 0);
		await gate.finish("mx create 'test'");
		assert.equal(gate.maintenance(), 1);
	});
}

test("unavailable duplicate check fails open with a warning", async t => {
	const gate = await gateHarness(t, { duplicate: { code: 143, stdout: "", stderr: "", killed: true } });
	assert.equal(await gate.run(`mx remember ${shellQuote(body)}`), undefined);
	assert.match(gate.warnings[0], /Duplicate check unavailable.*timeout or cancellation/);
});

test("reconcile retries failures and warns when the lesson is saved but the index is pending", async t => {
	const gate = await gateHarness(t, { reconcile: { code: 1, stdout: "", stderr: "storage unavailable" } });
	await gate.finish(`mx remember ${shellQuote(body)}`);
	assert.deepEqual(gate.calls, Array.from({ length: 3 }, () => ["memory", "reconcile", "--json"]));
	assert.match(gate.warnings[0], /Lesson saved in mx.*3 attempts: storage unavailable/);
});

test("a bounded reconcile reports pending lessons without retrying a successful batch", async t => {
	const gate = await gateHarness(t, { reconcile: { code: 0, stderr: "", stdout: JSON.stringify({
		contract_version: "memory-v2", outcome: "ok", hits: [],
		status: { verified: true, pending: 0, source: "fixture", checked: "fixture",
			lesson_vectors: { state: "partial", present: 32, pending: 1 } },
	}) } });
	await gate.finish(`mx remember ${shellQuote(body)}`);
	assert.deepEqual(gate.calls, [["memory", "reconcile", "--json"]]);
	assert.match(gate.warnings[0], /Lesson vectors still pending: 1/);
});

test("other stores and unsuccessful writes are not reconciled", async t => {
	const gate = await gateHarness(t);
	const remember = `mx remember ${shellQuote(body)} --key ${key}`;
	for (const command of [`MX_DB=/tmp/x ${remember}`, `export MX_DB=/tmp/x; ${remember}`, `export MX_DB=$(pwd)/mx.db; ${remember}`,
		`MX_DB=/tmp/x; ${remember}`, `unset MX_DB; ${remember}`, `env -u MX_DB ${remember}`]) {
		await gate.run(command);
		await gate.finish(command);
	}
	await gate.finish(remember, true);
	await gate.finish(`bd remember ${shellQuote(body)} --key ${key}`);
	assert.deepEqual(gate.calls, []);
	assert.equal(gate.maintenance(), 0);
});

test("a maintenance opt-out also suppresses post-write reconciliation", async t => {
	const gate = await gateHarness(t);
	process.env.MS_KNOWLEDGE_MAINTENANCE_DISABLED = "1";
	await gate.finish(`mx remember ${shellQuote(body)}`);
	assert.deepEqual(gate.calls, []);
});

test("unenrolled profiles do not reconcile automatically", async t => {
	const gate = await gateHarness(t, { unenrolled: true });
	await gate.finish(`mx remember ${shellQuote(body)}`);
	assert.deepEqual(gate.calls, []);
});
