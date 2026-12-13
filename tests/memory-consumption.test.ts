import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import missionStack from "../adapters/pi/extensions/mission-stack/index.ts";
import { openStore } from "../lib/mx-store.ts";
import { createMemoryClient, remoteRepoIdentity, type ExecFn } from "../adapters/pi/extensions/mission-stack/memory-client.ts";
import { registerKnowledgeCapture, type KnowledgeWriter } from "../adapters/pi/extensions/mission-stack/capture-workflow.ts";
import { scheduleKnowledgeMaintenance } from "../adapters/pi/extensions/mission-stack/knowledge-maintenance.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { parseRecallV2 } from "../adapters/pi/extensions/mission-stack/memory-contract.ts";
import { BRIEF_TYPE, briefingCounter, fitBriefing, planBriefing } from "../adapters/pi/extensions/mission-stack/context-coordinator.ts";
import { buildCapture, captureStatus, hashSource } from "../adapters/pi/extensions/mission-stack/knowledge-capture.ts";

const wire = (outcome: string, hits: unknown[] = []) => JSON.stringify({ contract_version: "memory-v2", outcome, hits });

test("recall accepts empty and degraded without confusing either with a bad response", () => {
	assert.equal(parseRecallV2(wire("empty")).ok, true);
	assert.equal(parseRecallV2(wire("degraded")).ok, true);
	for (const input of ["not json", '{"contract_version":"memory-v1","hits":[]}', wire("ok", [{}]), wire("invented")]) {
		assert.equal(parseRecallV2(input).ok, false);
	}
});

test("briefing caps whole rendered blocks and skips oversized candidates", () => {
	const count = Buffer.byteLength;
	assert.deepEqual(fitBriefing(["x".repeat(501), "ok"], 0, count), ["ok"]);
	assert.deepEqual(fitBriefing(["é"], 499, count), []);
	assert.deepEqual(fitBriefing(["é", "x"], 498, count), ["é"]);
});

test("capture routing cannot promote guesses or unverified evidence", () => {
	assert.equal(captureStatus("inference", true), "proposed");
	assert.equal(captureStatus("verified-fact", false), "proposed");
	assert.equal(captureStatus("explicit-decision", true), "established");
});

const hit = { id: "notice", revision: 1, claim: "Use the scoped test fixture.", rationale: "No live writes.",
	applies_when: "Testing memory.", source: "issue:mission-aaaa.1", project: "p", kind: "lesson" };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "pi-recall-"));
	const path = join(home, "mx.db");
	const db = new DatabaseSync(path);
	db.exec(readFileSync(new URL("../mx/src/schema.sql", import.meta.url), "utf8"));
	db.exec(readFileSync(new URL("../mx/src/knowledge.sql", import.meta.url), "utf8"));
	db.exec("insert into meta values ('schema_version','2')");
	for (const id of ["mission-aaaa", "mission-bbbb"]) {
		db.prepare("insert into issues (id,title,description,status,issue_type,created_at,updated_at) values (?,?,'scope','open','epic','now','now')").run(id, `Scoped ${id}`);
	}
	t.after(() => {
		openStore(path).close();
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	const state = join(home, ".pi", "state");
	const marker = join(state, "memory-engine");
	const indexDir = `${path}.memory-rust-v1`;
	const index = join(indexDir, "index.db");
	mkdirSync(state, { recursive: true });
	mkdirSync(indexDir, { recursive: true });
	writeFileSync(marker, "v2\n", { mode: 0o600 });
	const indexDb = new DatabaseSync(index);
	indexDb.exec("create table fixture (id integer)");
	indexDb.close();
	for (const [key, value] of Object.entries({
		HOME: home, MX_DB: path, MX_BACKUP_DIR: join(home, "backups"), MX_BIN: join(home, "configured-mx"),
		MS_MEMORY_ENGINE: undefined, MS_MEMORY_MODE: "layered", MS_MEMORY_TOOLS_DISABLED: undefined,
		MS_CONTEXT_COORDINATOR_DISABLED: undefined, MS_CONTEXT_TOKEN_BUDGET: undefined,
		MS_KNOWLEDGE_MAINTENANCE_DISABLED: "1", MS_AUTO_INJECT_ENABLED: "1", MS_FIRST_CONTACT: "on",
	})) {
		const previous = process.env[key];
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	return { home, path, db, marker, index };
}

// Model the Pi boundaries whose results compose: before-agent prompt/message,
// tool_result patches, and turn_end entries. Keep the retained projection
// explicit so the test can simulate a real compaction or branch change.
function bus(exec: ExecFn, cwd: string) {
	type Data = Record<string, unknown>;
	type Handler = (event: Data, ctx: object) => unknown;
	type Tool = { name: string; execute: (_id: string, args: Data, signal: AbortSignal | undefined, update: undefined, ctx: object) => Promise<{content: {text: string}[]; isError?: boolean}> };
	const listeners = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: object) => Promise<void> }>();
	const tools = new Map<string, Tool>();
	let branch: Data[] = [];
	let messages: Data[] = [];
	const ctx = { cwd, hasUI: false, getContextUsage: () => undefined, isIdle: () => true,
		model: { provider: "openai", id: "gpt-5.2" },
		sessionManager: { getBranch: () => branch, getLeafId: () => String(branch.length), buildSessionProjection: () => ({ messages }) },
	};
	const pi = {
		on(name: string, fn: Handler) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
		registerCommand(name: string, command: NonNullable<ReturnType<typeof commands.get>>) { commands.set(name, command); },
		registerTool(tool: Tool) { tools.set(tool.name, tool); },
		appendEntry(customType: string, data: unknown) { branch.push({ type: "custom", customType, data }); },
		events: { on() {}, emit() {} }, exec,
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		async command(name: string, input: string) { const command = commands.get(name); assert.ok(command); await command.handler(input, ctx); },
		async tool(name: string, args: Data) { const tool = tools.get(name); assert.ok(tool); return tool.execute("test", args, undefined, undefined, ctx); },
		async emit(name: string, event: Data = {}) {
			for (const handler of listeners.get(name) ?? []) {
				const result = await handler(event, ctx);
				if (result !== null && typeof result === "object") Object.assign(event, result);
				if (name === "before_agent_start" && result && typeof result === "object" && "message" in result) {
					messages.push(Object.assign({ role: "custom" }, result.message));
				}
			}
			if (name === "turn_end" && Array.isArray(event.entries)) for (const draft of event.entries) {
				if (draft.type === "custom_message") messages.push({ ...draft, role: "custom" });
			}
			return event;
		},
		prompt() { return this.emit("before_agent_start", { messageType: "user", prompt: "Check the memory fixture against the scoped project.", systemPrompt: "BASE" }); },
		turn() { return this.emit("turn_end", { outcome: "completed", entries: [], toolResults: [{}], context: { contextMessages: messages, pendingMessages: [] } }); },
		branch(next: Data[], retained: Data[] = []) { branch = next; messages = retained; },
		get messages() { return messages; },
	};
}

test("real umbrella composes focus, reload, prompt, file, mutation and error into one v2 briefing", async t => {
	const { home } = fixture(t);
	const calls: string[][] = [];
	let revision = 1;
	const run = bus(async (_bin, args) => {
		calls.push(args);
		if (args.includes("resolve")) return ok('{"project":"p"}');
		if (args[0] === "create") return ok("mission-bbbb");
		if (args[0] === "update") return ok('[{"id":"mission-bbbb"}]');
		assert.ok(args[0] === "memory" && args.includes("brief") && args.includes("p"));
		return ok(wire("ok", [{ ...hit, revision }]));
	}, home);
	missionStack(run.pi);
	await run.command("focus", "mission-aaaa");
	await run.emit("session_start", { reason: "reload" });
	const prompt = await run.prompt();
	assert.match(String(prompt.systemPrompt), /Active Mission: mission-aaaa/);
	assert.match(String(prompt.systemPrompt), /memory-policy/);
	assert.doesNotMatch(String(prompt.systemPrompt), /Prior Art|blast.radius/);
	await run.command("start", "New work for the same project");
	await run.prompt();
	const toolResult = async (toolName: string, input: object, text: string, isError = false) =>
		run.emit("tool_result", { toolName, input, isError, content: [{ type: "text", text }] });
	await toolResult("read", { path: "/repos/fixtures/README.md" }, "original");
	await toolResult("bash", { command: "kubectl apply -f backend.yml" }, "applied");
	await toolResult("bash", { command: "kubectl get pods" }, "Error from server (Forbidden): failure", true);
	await run.turn();
	assert.equal(run.messages.length, 1);
	assert.match(String(run.messages[0].content), /\[memory:notice@1\]/);
	assert.ok(calls.every(args => !args.includes("--blast-radius") && !args.includes("--search")));
	revision = 2;
	await run.prompt();
	assert.equal(run.messages.length, 2);
	const previous = run.messages.slice();
	run.branch([{ type: "custom", customType: "land-focus", data: { id: "mission-aaaa" } }], previous);
	await run.emit("session_tree");
	await run.prompt();
	assert.equal(run.messages.length, 2, "branch navigation with retained messages preserves dedup");
	run.branch([{ type: "custom", customType: "land-focus", data: { id: "mission-aaaa" } }]);
	await run.emit("session_compact");
	await run.prompt();
	assert.equal(run.messages.length, 1, "lost briefing can be delivered again");
	await run.command("focus", "clear");
	assert.doesNotMatch(String((await run.prompt()).systemPrompt), /Active Mission/);
});

test("native tools use v2 even without activation and report degraded and error outcomes", async t => {
	const { home, marker } = fixture(t);
	rmSync(marker);
	let response = ok(wire("degraded", [hit]));
	const calls: string[][] = [];
	const exec: ExecFn = async (bin, args) => {
		calls.push(args);
		if (bin === "git") return ok("ssh://git@Example.com/owner/repo.git");
		if (args.includes("resolve")) { assert.ok(args.includes("example.com/owner/repo")); return ok('{"project":"p"}'); }
		assert.equal(args[0], "memory");
		return response;
	};
	const run = bus(exec, home);
	missionStack(run.pi);
	const found = await run.tool("memory_search", { query: "fixture", domain: "cli", type_filter: "lesson" });
	assert.match(found.content[0].text, /degraded[\s\S]+No live writes\.[\s\S]+issue:mission-aaaa.1/);
	assert.ok(calls.some(args => args.includes("--domain") && args.includes("--kind") && args.includes("p")));
	response = ok("malformed");
	const failed = await run.tool("memory_related_missions", { query: "fixture" });
	assert.equal(failed.isError, true);
	assert.match(failed.content[0].text, /malformed JSON/);
	assert.ok(calls.some(args => args.includes("archive")));
	response = ok(wire("empty"));
	assert.match((await run.tool("memory_search", { query: "none" })).content[0].text, /No relevant/);
	const duplicate = { verdict: "none", top_score: 0, tiers: { merge: 0.96, likely: 0.93, related: 0.9 }, matches: [] };
	response = ok(JSON.stringify({ contract_version: "memory-v2", outcome: "ok", hits: [], duplicate }));
	assert.match((await run.tool("memory_check_duplicate", { text: "lesson" })).content[0].text, /No similar lessons/);
	response = { ...response, code: 1 };
	const unavailable = await run.tool("memory_check_duplicate", { text: "lesson" });
	assert.equal(unavailable.isError, true);
	assert.match(unavailable.content[0].text, /Duplicate check unavailable/);
	assert.doesNotMatch(unavailable.content[0].text, /No similar lessons/);
	assert.ok(calls.some(args => args[1] === "check-duplicate"));
	assert.ok(calls.every(args => !args.includes("--search") && !args.includes("--related")));
});

test("automatic recall does not run without the private activation marker or a local index", async t => {
	const { home, marker, index } = fixture(t);
	rmSync(marker);
	process.env.MS_MEMORY_ENGINE = "v2";
	const run = async () => {
		const calls: string[][] = [];
		const session = bus(async (_bin, args) => { calls.push(args); return ok(wire("empty")); }, home);
		missionStack(session.pi);
		await session.command("focus", "mission-aaaa");
		assert.match(String((await session.prompt()).systemPrompt), /Active Mission: mission-aaaa/);
		await session.emit("tool_result", { toolName: "read", input: { path: "/repos/fixtures/README.md" }, content: [] });
		await session.turn();
		assert.deepEqual(calls, []);
		assert.deepEqual(session.messages, []);
	};
	await run();
	writeFileSync(marker, "v2\n", { mode: 0o600 });
	rmSync(index);
	await run();
});

test("activated profiles can opt out without hiding explicit tools", async t => {
	const { home } = fixture(t);
	for (const [key, value] of [
		["MS_CONTEXT_COORDINATOR_DISABLED", "1"], ["MS_CONTEXT_TOKEN_BUDGET", "0"],
		["MS_MEMORY_MODE", "off"], ["MS_MEMORY_ENGINE", "disabled"], ["MS_MEMORY_ENGINE", "legacy"],
	]) {
		const previous = process.env[key];
		process.env[key] = value;
		try {
			const calls: string[][] = [];
			const run = bus(async (_bin, args) => {
				calls.push(args);
				if (args.includes("resolve")) return ok('{"project":"p"}');
				if (args[0] !== "memory") return ok("");
				return ok(wire("ok", [hit]));
			}, home);
			missionStack(run.pi);
			await run.command("focus", "mission-aaaa");
			await run.prompt();
			assert.equal(calls.length, 0);
			assert.deepEqual(run.messages, []);
			const result = await run.tool("memory_search", { query: "fixture" });
			assert.match(result.content[0].text, /notice@1/);
			assert.deepEqual(calls.filter(args => args[0] === "memory").map(args => args.slice(0, 4)), [
				["memory", "lookup", "--mode", "recall"],
			]);
			assert.ok(calls.every(args => args.includes("resolve") || args[0] === "memory"));
		} finally {
			if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
		}
	}
});

test("explicit results cost no briefing tokens; only full retained custom messages charge", () => {
	const count = briefingCounter({ provider: "openai-codex", id: "gpt-5.2" });
	assert.ok(count);
	assert.equal(briefingCounter({ provider: "custom", id: "gpt-5.2" }), undefined);
	const old = { role: "toolResult", toolName: "memory_search", content: [{ type: "text", text: ` [memory:notice@1] ${"é".repeat(500)}` }] };
	const newHit = { ...hit, revision: 2 };
	assert.match(planBriefing([hit, newHit], [old], count, 3), /notice@2/);
	assert.equal(planBriefing([hit], [old], count, 3), "");
	assert.equal(planBriefing([hit], [{ role: "custom", customType: BRIEF_TYPE, content: "é".repeat(235) }], count, 3), "");
});

test("subprocess failure and incompatible JSON never fall back to raw output", async () => {
	for (const exec of [
		async () => ({ code: 127, stdout: "", stderr: "not found" }),
		async () => { throw new Error("timed out"); },
		async () => ok('{"contract_version":"memory-v1","hits":[]}'),
	]) {
		const result = await createMemoryClient(exec).lookup("fixture", { mode: "recall", project: "p" });
		assert.equal(result.ok, false);
	}
	assert.equal(remoteRepoIdentity("https://user:token@Example.com/owner/repo.git"), "example.com/owner/repo");
	assert.equal(remoteRepoIdentity("ssh://git@Example.com:2222/owner/repo"), null);
});

test("capture workflow uses raw evidence hashes, stable retry and distinct feedback kinds", async t => {
	const { home, db } = fixture(t);
	const checkTime = new Date(Date.now() - 1500).toISOString();
	const raw = `Claim: Scoped path is local.\nRationale: Test verified path.\nApplies when: Using fixture.\nVerified at: ${checkTime}\n`;
	db.prepare("insert into issues (id,title,description,status,issue_type,parent_id,created_at,updated_at,closed_at) values ('mission-aaaa.1','[finding] Test',?,'closed','task','mission-aaaa','now','now',?)").run(raw, checkTime);
	db.exec("insert into memories values ('unsafe','-----BEGIN PRIVATE KEY-----','now','now')");
	const writes: object[] = [];
	const run = bus(async () => ok('{"project":"p"}'), home);
	const writer: KnowledgeWriter = async (command, body) => {
		writes.push(body);
		if (writes.length === 1) throw new Error("fixture retry");
		return { ...body, revision: command === "apply" ? 1 : 2 };
	};
	let maintenance = 0;
	registerKnowledgeCapture(run.pi, () => { maintenance++; }, writer);
	assert.ok((await run.tool("memory_capture", { source: "issue:mission-aaaa.1" })).isError);
	assert.equal((await run.tool("memory_capture", { source: "issue:mission-aaaa.1" })).isError, false);
	assert.deepEqual(writes[0], writes[1]);
	assert.match(JSON.stringify(writes[1]), /"status":"proposed"/);
	assert.ok(JSON.stringify(writes[1]).includes(hashSource(raw)));
	assert.ok((await run.tool("memory_capture", { source: "lesson:unsafe" })).isError);
	assert.equal(writes.length, 2);
	for (const kind of ["applied", "confirmed", "contradicted"]) {
		const result = await run.tool("memory_feedback", { id: "notice", revision: 2, source: "issue:mission-aaaa.1", kind });
		assert.match(result.content[0].text, new RegExp(`Recorded ${kind}`));
	}
	assert.equal(new Set(writes.slice(2).map(body => JSON.stringify(body))).size, 3);
	assert.equal(maintenance, 4);
	const stale = buildCapture({ raw: raw.replace(checkTime, "2020-01-01T00:00:00Z"), sourceId: "issue:mission-aaaa.1", kind: "fact", provenance: "unverified", project: "p" });
	assert.equal(stale?.status, "proposed");
});

test("maintenance starts the packaged --once worker only when due", async t => {
	const { home, path } = fixture(t);
	const env = { HOME: home, MX_DB: path, MX_BIN: join(home, "configured-mx"), PATH: process.env.PATH };
	assert.equal(scheduleKnowledgeMaintenance(env), false, "missing worker is non-fatal");
	const binDir = join(home, ".local", "bin");
	mkdirSync(binDir, { recursive: true });
	const marker = join(home, "invocation");
	writeFileSync(join(binDir, "knowledge-maintain.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, JSON.stringify([process.argv[2], process.env.MX_BIN, process.env.MX_DB]) + "\\n");`);
	assert.equal(scheduleKnowledgeMaintenance(env), true);
	assert.equal(scheduleKnowledgeMaintenance(env), false);
	for (let n = 0; n < 100 && !existsSync(marker); n++) await sleep(10);
	assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), ["--once", env.MX_BIN, path]);
	assert.equal(scheduleKnowledgeMaintenance(env), false);
});
