import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { openStore } from "../lib/mx-store.ts";
import { registerKnowledgeCapture } from "../adapters/pi/extensions/mission-stack/capture-workflow.ts";
import { resolveMemoryProject, type ExecFn } from "../adapters/pi/extensions/mission-stack/memory-client.ts";
import { registerMemoryTools } from "../adapters/pi/extensions/mission-stack/memory-tools.ts";

const json = (body: object) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

function fakePi(exec: ExecFn, confirm?: (title: string, review: string) => Promise<boolean>) {
	const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
	const api = {
		exec,
		registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
		on() {},
	} as unknown as ExtensionAPI;
	return {
		api,
		call(name: string, args: object) {
			const tool = tools.get(name);
			assert.ok(tool);
			const ctx = {
				cwd: "/fixture",
				sessionManager: { getBranch: () => [] },
				hasUI: confirm !== undefined,
				ui: { confirm },
			} as unknown as ExtensionToolContext;
			return tool.execute("test-call", args, undefined, undefined, ctx);
		},
	};
}

const finding = "Claim: Keep retry state.\nRationale: A restart can interrupt delivery.\nApplies when: A retry is queued.\n";
function seed(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-db-"));
	const path = join(dir, "mx.db");
	// Only the fixture connection writes. The extension opens this path read-only.
	const oldDb = process.env.MX_DB;
	process.env.MX_DB = path;
	t.after(() => {
		openStore(path).close();
		if (oldDb === undefined) delete process.env.MX_DB;
		else process.env.MX_DB = oldDb;
		rmSync(dir, { recursive: true, force: true });
	});
	const db = new DatabaseSync(path);
	db.exec(readFileSync(new URL("../mx/src/schema.sql", import.meta.url), "utf8"));
	db.exec("insert into meta values ('schema_version','2')");
	const insert = db.prepare(`insert into issues
		(id, title, description, issue_type, parent_id, status, created_at, updated_at, closed_at)
		values (?, ?, ?, ?, ?, 'closed', ?, ?, ?)`);
	const now = new Date().toISOString();
	insert.run("mission-a", "Packaging", "", "epic", null, now, now, now);
	insert.run("mission-a.1", "Retry notes", finding + "Verified at: " + now, "task", "mission-a", now, now, now);
	insert.run("mission-a.2", "Keep installer defaults", "A historical decision.", "decision", "mission-a", now, now, now);
	insert.run("mission-b", "Unrelated project", "", "epic", null, now, now, now);
	insert.run("mission-b.1", "Associated child", "", "task", "mission-b", now, now, now);
	db.exec("insert into labels values ('mission-a.1', 'finding')");
	db.prepare("insert into comments(issue_id, author, text, created_at) values (?, ?, ?, ?)")
		.run("mission-a", "tester", "x".repeat(4_001) + "\n" + finding, now);
	db.close();
}

test("an ambiguous mission cannot use a valid repository mapping", async () => {
	const commands: string[][] = [];
	let response: object = { project: null, ambiguous: true };
	const exec: ExecFn = async (command, args) => {
		commands.push(args);
		if (args.includes("--mission")) return json(response);
		if (command === "git") return { code: 0, stdout: "https://git.example/org/repo.git", stderr: "" };
		return json({ project: "repo-project", ambiguous: false });
	};
	const opts = { mission: "mission-a.1", cwd: "/fixture" };
	assert.equal((await resolveMemoryProject(exec, opts)).ok, false);
	assert.equal(commands.length, 1);
	response = { project: null }; // An older mx cannot distinguish conflict from absence.
	assert.equal((await resolveMemoryProject(exec, opts)).ok, false);
	assert.equal(commands.length, 2);
	response = { project: null, ambiguous: false };
	assert.deepEqual(await resolveMemoryProject(exec, opts), { ok: true, project: "repo-project" });
});

function enableExplicitTools(t: TestContext) {
	const env = { ...process.env };
	t.after(() => { process.env = env; });
	delete process.env.MS_MEMORY_TOOLS_DISABLED;
}

function archiveHit(id: string, kind: string, project = "p") {
	return { id, revision: 0, source: "issue:" + id, project, kind, claim: "A historical decision.", rationale: "", applies_when: "" };
}

const envelope = (hits: ReturnType<typeof archiveHit>[]) =>
	json({ contract_version: "memory-v2", outcome: hits.length ? "ok" : "empty", hits });

test("implicit decision search uses the scoped archive; explicit recall still wins", async t => {
	enableExplicitTools(t);
	const modes: string[] = [];
	const pi = fakePi(async (command, args) => {
		if (command === "git") return { code: 0, stdout: "https://git.example/org/repo.git", stderr: "" };
		if (args.includes("--repo")) return json({ project: "p", ambiguous: false });
		assert.equal(args[args.indexOf("--project") + 1], "p");
		assert.equal(args[args.indexOf("--kind") + 1], "decision");
		const mode = args[args.indexOf("--mode") + 1];
		modes.push(mode);
		return envelope(mode === "archive" ? [archiveHit("mission-a.2", "decision")] : []);
	});
	registerMemoryTools(pi.api);
	const args = { query: "installer defaults", type_filter: "decision" };
	assert.match(JSON.stringify(await pi.call("memory_search", args)), /mission-a\.2/);
	assert.doesNotMatch(JSON.stringify(await pi.call("memory_search", { ...args, mode: "recall" })), /mission-a\.2/);
	assert.deepEqual(modes, ["archive", "recall"]);
});

test("unassociated sessions search the archive across projects with labels", async t => {
	enableExplicitTools(t);
	seed(t);
	const lookups: string[][] = [];
	const pi = fakePi(async (command, args) => {
		if (command === "git") return { code: 1, stdout: "", stderr: "" };
		if (args.includes("mission-a")) return json({ project: "p", ambiguous: false });
		if (args.includes("mission-b")) return json({ project: null, ambiguous: false });
		if (args.includes("resolve")) return json({ project: null, ambiguous: false });
		lookups.push(args);
		const mode = args[args.indexOf("--mode") + 1];
		return envelope(mode === "archive" ? [archiveHit("mission-a.2", "decision"), archiveHit("mission-b.1", "task", "")] : []);
	});
	registerMemoryTools(pi.api);
	const text = (result: Awaited<ReturnType<typeof pi.call>>) =>
		result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
	const search = text(await pi.call("memory_search", { query: "installer", mode: "archive" }));
	assert.match(search, /mission-a\.2 \[p\]/);
	assert.match(search, /mission-b\.1\n/);
	const related = text(await pi.call("memory_related_missions", { query: "installer" }));
	assert.match(related, /mission-a: Packaging \[p\]/);
	assert.match(related, /mission-b: Unrelated project\n/);
	await pi.call("memory_search", { query: "installer" });
	assert.deepEqual(lookups.map(args => args.includes("--all-projects")), [true, true, false]);
});

test("related missions group matching children by scoped epic", async t => {
	enableExplicitTools(t);
	seed(t);
	const pi = fakePi(async (command, args) => {
		if (command === "git") return { code: 0, stdout: "https://git.example/org/repo.git", stderr: "" };
		if (args.includes("--repo") || args.includes("mission-a")) return json({ project: "p", ambiguous: false });
		if (args.includes("mission-b")) return json({ project: "q", ambiguous: false });
		return envelope([
			archiveHit("mission-a.1", "finding"), archiveHit("mission-b", "epic", "q"),
			archiveHit("mission-a.2", "decision"), archiveHit("mission-a.1", "finding"),
			archiveHit("mission-b.1", "task"),
		]);
	});
	registerMemoryTools(pi.api);
	const result = await pi.call("memory_related_missions", { query: "retry" });
	const text = result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
	assert.equal((text.match(/Packaging/g) ?? []).length, 1);
	assert.match(text, /issue:mission-a\.1/);
	assert.match(text, /issue:mission-a\.2/);
	assert.doesNotMatch(text, /mission-b|A historical decision/);
	assert.equal((text.match(/issue:mission-a\.1/g) ?? []).length, 1);
});

test("a labeled, closed finding with only a self-reported timestamp stays proposed", async t => {
	seed(t);
	const pi = fakePi(async () => json({ project: "p", ambiguous: false }));
	let writes = 0;
	registerKnowledgeCapture(pi.api, () => {}, async (command, body, opts) => {
		writes++;
		assert.equal(command, "apply");
		assert.equal(opts.attestUser, false);
		assert.ok("id" in body);
		assert.ok("status" in body);
		assert.ok("authority" in body);
		assert.equal(body.status, "proposed");
		assert.equal(body.authority, "inferred");
		return { id: body.id, revision: 1 };
	});
	assert.match(JSON.stringify(await pi.call("memory_capture", { source: "issue:mission-a.1" })), /Recorded proposed/);
	assert.equal(writes, 1);
});

test("only explicit user confirmation of the parsed comment establishes a preference", async t => {
	seed(t);
	let confirmed = false;
	const pi = fakePi(async () => json({ project: "p", ambiguous: false }), async (_title, review) => {
		assert.match(review, /Claim: Keep retry state/);
		assert.doesNotMatch(review, /xxxx/);
		return confirmed;
	});
	let writes = 0;
	registerKnowledgeCapture(pi.api, () => {}, async (_command, body, opts) => {
		writes++;
		assert.equal(opts.attestUser, true);
		assert.ok("id" in body && "status" in body && "authority" in body);
		assert.equal(body.status, "established");
		assert.equal(body.authority, "user");
		return { id: body.id, revision: 1 };
	});
	const args = { source: "comment:1", preference: true };
	assert.match(JSON.stringify(await pi.call("memory_capture", args)), /Preference not recorded/);
	assert.equal(writes, 0);
	confirmed = true;
	assert.match(JSON.stringify(await pi.call("memory_capture", args)), /Recorded established/);
	assert.equal(writes, 1);
});
