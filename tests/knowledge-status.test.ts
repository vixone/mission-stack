import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerKnowledgeStatus } from "../adapters/pi/extensions/mission-stack/knowledge-status.ts";

test("/knowledge-status reports disabled, verified and pending states without invoking v1", async t => {
	const saved = { ...process.env };
	const home = mkdtempSync(join(tmpdir(), "knowledge-status-"));
	t.after(() => { process.env = saved; rmSync(home, { recursive: true, force: true }); });
	process.env.HOME = home;
	process.env.MX_DB = join(home, "mx.db");
	delete process.env.MS_MEMORY_ENGINE;
	const notifications: Array<[string, string]> = [];
	const calls: string[][] = [];
	let pending = 0;
	type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
	const commands = new Map<string, Command>();
	const pi = {
		registerCommand(name: string, command: Command) { commands.set(name, command); },
		async exec(_bin: string, args: string[]) {
			calls.push(args);
			return { code: 0, stdout: JSON.stringify({
				contract_version: "memory-v2", outcome: "ok", hits: [],
				status: { verified: true, pending, source: "fixture", checked: "now",
					vectors: { state: "ready", present: 2, pending: 0 },
					lesson_vectors: { state: "partial", present: 3, pending: 1 },
				},
			}), stderr: "" };
		},
	};
	registerKnowledgeStatus(pi as unknown as ExtensionAPI);
	const command = commands.get("knowledge-status");
	assert.ok(command);
	const ctx = {
		hasUI: true, cwd: home,
		ui: { notify: (message: string, level: string) => { notifications.push([message, level]); } },
	} as unknown as Parameters<Command["handler"]>[1];
	await command.handler("", ctx);
	assert.deepEqual(calls, []);
	assert.match(notifications.at(-1)?.[0] ?? "", /disabled/);
	const state = join(home, ".pi", "state");
	mkdirSync(state, { recursive: true });
	writeFileSync(join(state, "memory-engine"), "v2\n", { mode: 0o600 });
	await command.handler("", ctx);
	assert.deepEqual(calls, [["memory", "status", "--verify", "--json"]]);
	assert.match(notifications.at(-1)?.[0] ?? "", /Memory v2 health: verified/);
	assert.equal(notifications.at(-1)?.[1], "info");
	assert.match(notifications.at(-1)?.[0] ?? "", /Guidance vectors: ready, 2 present, 0 pending/);
	assert.match(notifications.at(-1)?.[0] ?? "", /Lesson vectors: partial, 3 present, 1 pending/);
	pending = 1;
	await command.handler("", ctx);
	assert.match(notifications.at(-1)?.[0] ?? "", /not verified[\s\S]+Pending: 1/);
	assert.equal(notifications.at(-1)?.[1], "warning");
});
