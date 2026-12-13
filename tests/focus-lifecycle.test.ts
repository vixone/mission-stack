import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MxStore } from "../lib/mx-store.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const { registerFocusLand } = await import(join(repo, "adapters/pi/extensions/mission-stack/focus-land.ts"));

function setup(t: TestContext, initialFocus: string | null = "mission-aaaa") {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	db.exec(readFileSync(join(repo, "mx/src/schema.sql"), "utf8"));
	const insert = db.prepare("insert into issues(id,title,notes,status,priority,issue_type,parent_id,created_at,updated_at) values (?,?,?,'open',2,?,?,?,?)");
	for (const id of ["mission-aaaa", "mission-bbbb", "mission-cccc"]) {
		insert.run(id, `Title ${id}`, `## Context Snapshot\nSaved state ${id}`, "epic", null, "2026-11-14", "2026-11-14");
		insert.run(`${id}.1`, `[action] Next ${id}`, "", "task", id, "2026-11-14", "2026-11-14");
	}
	const store = new MxStore(":memory:", db);
	const entries: unknown[] = initialFocus ? [{ type: "custom", customType: "land-focus", data: { id: initialFocus } }] : [];
	const ctx = { hasUI: false, sessionManager: { getBranch: () => entries } };
	const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const queries: Array<string | null> = [];
	const calls: string[][] = [];
	const pi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { hooks.set(name, handler); },
		registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command.handler); },
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		async exec(_command: string, args: string[]) {
			calls.push(args);
			if (args[0] === "create") return { code: 0, stdout: "mission-cccc", stderr: "" };
			if (args[0] === "update") return { code: 0, stdout: '[{"id":"mission-cccc"}]', stderr: "" };
			throw new Error(`Unexpected exec: ${args.join(" ")}`);
		},
	};
	registerFocusLand(pi, { store: () => store, briefFocus: (query: string | null) => queries.push(query) });
	const emit = async (name: string, event: unknown = {}) => hooks.get(name)?.(event, ctx);
	return {
		queries,
		calls,
		emit,
		async start() { await emit("session_start", { reason: "reload" }); },
		async command(name: string, args: string) {
			const handler = commands.get(name);
			assert.ok(handler);
			await handler(args, ctx);
		},
		async prompt() {
			const result = await emit("before_agent_start", { messageType: "user", prompt: "continue", systemPrompt: "BASE" });
			if (!result) return "BASE";
			assert.ok(typeof result === "object" && "systemPrompt" in result && typeof result.systemPrompt === "string");
			return result.systemPrompt;
		},
	};
}

test("reload restores local mission context and queues a focus signal without running recall", async t => {
	const run = setup(t);
	await run.start();
	assert.match(run.queries.at(-1) ?? "", /Title mission-aaaa/);
	assert.deepEqual(run.calls, []);
	const prompt = await run.prompt();
	assert.match(prompt, /Saved state mission-aaaa/);
	assert.match(prompt, /mission-aaaa\.1: Next mission-aaaa/);
	assert.doesNotMatch(prompt, /Prior Art|Cross-mission graph view/);
});

test("focus change clears the old signal and replaces the local context", async t => {
	const run = setup(t);
	await run.start();
	await run.command("focus", "mission-bbbb");
	assert.equal(run.queries.at(-2), null);
	assert.match(run.queries.at(-1) ?? "", /Title mission-bbbb/);
	const prompt = await run.prompt();
	assert.match(prompt, /Saved state mission-bbbb/);
	assert.doesNotMatch(prompt, /mission-aaaa/);
	assert.deepEqual(run.calls, []);
});

test("clear and shutdown clear the signal and mission context", async t => {
	const run = setup(t);
	await run.start();
	await run.command("focus", "clear");
	assert.equal(run.queries.at(-1), null);
	assert.equal(await run.prompt(), "BASE");
	await run.command("focus", "mission-aaaa");
	await run.emit("session_shutdown");
	await run.emit("session_shutdown");
	assert.equal(run.queries.at(-1), null);
	assert.equal(await run.prompt(), "BASE");
});

test("without focus there is no query or mission context", async t => {
	const run = setup(t, null);
	await run.start();
	assert.deepEqual(run.queries, [null]);
	assert.deepEqual(run.calls, []);
	assert.equal(await run.prompt(), "BASE");
});

test("start queues the full description after creating and focusing the mission", async t => {
	const run = setup(t);
	await run.start();
	const input = "A new mission with a longer description than the title";
	await run.command("start", input);
	assert.deepEqual(run.calls.map(args => args[0]), ["create", "update"]);
	assert.deepEqual(run.queries.slice(-2), [null, input]);
	assert.match(await run.prompt(), /Active Mission: mission-cccc/);
});
