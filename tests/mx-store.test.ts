import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { MxStoreMissing, defaultMxDb, openStore, probeMxStore } from "../lib/mx-store.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA = readFileSync(join(repo, "mx/src/schema.sql"), "utf8");

/** A temp mx.db built from the real schema, the way mx itself creates it. */
function seed(): string {
	const path = join(mkdtempSync(join(tmpdir(), "mx-store-")), "mx.db");
	const db = new DatabaseSync(path);
	db.exec(SCHEMA);
	db.exec("insert into meta values ('schema_version','1')");
	const issue = db.prepare(
		`insert into issues(id, title, description, notes, status, priority, issue_type, parent_id, created_at, updated_at, close_reason)
		 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	issue.run("mission-aaaa", "Alpha sidebar epic", "alpha desc", "n1\nn2", "in_progress", 1, "epic", null, "2026-10-01T00:00:00Z", "2026-10-30T10:00:00Z", null);
	issue.run("mission-bbbb", "Beta epic", "", "", "open", 2, "epic", null, "2026-10-02T00:00:00Z", "2026-10-29T10:00:00Z", null);
	issue.run("mission-cccc", "Gamma done", "", "", "closed", 2, "epic", null, "2026-10-03T00:00:00Z", "2026-10-28T10:00:00Z", "Done");
	issue.run("mission-aaaa.1", "child one", "", "", "open", 2, "task", "mission-aaaa", "2026-10-01T01:00:00Z", "2026-10-01T01:00:00Z", null);
	issue.run("mission-aaaa.2", "child two", "", "", "closed", 2, "task", "mission-aaaa", "2026-10-01T02:00:00Z", "2026-10-01T02:00:00Z", "ok");
	issue.run("mission-aaaa.10", "child ten", "", "", "open", 2, "task", "mission-aaaa", "2026-10-01T03:00:00Z", "2026-10-01T03:00:00Z", null);
	issue.run("mission-aaaa.1.1", "grandchild", "", "", "blocked", 2, "task", "mission-aaaa.1", "2026-10-01T04:00:00Z", "2026-10-01T04:00:00Z", null);
	const label = db.prepare("insert into labels values (?, ?)");
	label.run("mission-aaaa", "sidebar");
	label.run("mission-aaaa", "alpha");
	db.exec("insert into memories values ('lesson-key',' lesson text ','now','now')");
	db.prepare("insert into comments(issue_id, author, text, created_at) values (?, ?, ?, ?)").run(
		"mission-aaaa", "tester", "first comment", "2026-10-30T09:00:00Z",
	);
	db.close();
	return path;
}

test("defaultMxDb honors MX_DB, else ~/.missions/mx.db", () => {
	assert.equal(defaultMxDb({ MX_DB: "/x/y.db" }), "/x/y.db");
	assert.match(defaultMxDb({ HOME: "/home/u" }), /\/\.missions\/mx\.db$/);
});

test("openStore without a path uses MX_DB and opens read-only", () => {
	const path = seed();
	const prev = process.env.MX_DB;
	process.env.MX_DB = path;
	try {
		const store = openStore();
		assert.equal(store.path, path);
		assert.throws(() => store.db.exec("insert into meta values ('k','v')"), /readonly|read-only/i);
	} finally {
		if (prev === undefined) delete process.env.MX_DB;
		else process.env.MX_DB = prev;
	}
});

test("listEpics returns open epics, or all with includeClosed", () => {
	const store = openStore(seed());
	const open = store.listEpics();
	assert.deepEqual(open.map((e) => e.id), ["mission-aaaa", "mission-bbbb"]);
	assert.deepEqual(Object.keys(open[0]).sort(), ["id", "status", "title", "updated_at"]);
	assert.equal(open[0].status, "in_progress");
	assert.deepEqual(store.listEpics({ includeClosed: true }).map((e) => e.id).sort(), ["mission-aaaa", "mission-bbbb", "mission-cccc"]);
});

test("listUnclosed returns id, parent and status of every non-closed issue", () => {
	const store = openStore(seed());
	const rows = store.listUnclosed();
	assert.equal(rows.length, 5);
	assert.deepEqual(rows.find((r) => r.id === "mission-aaaa.1.1"), { id: "mission-aaaa.1.1", parent: "mission-aaaa.1", status: "blocked" });
	assert.equal(rows.find((r) => r.id === "mission-aaaa")?.parent, null);
});

test("showIssue returns the issue with labels, notes and comments, or null", () => {
	const store = openStore(seed());
	const issue = store.showIssue("mission-aaaa");
	assert.ok(issue);
	assert.equal(issue.title, "Alpha sidebar epic");
	assert.equal(issue.issue_type, "epic");
	assert.equal(issue.notes, "n1\nn2");
	assert.deepEqual(issue.labels, ["alpha", "sidebar"]);
	assert.deepEqual(issue.comments.map((c) => [c.author, c.text]), [["tester", "first comment"]]);
	assert.equal(store.showIssue("mission-aaaa.1")?.parent, "mission-aaaa");
	assert.equal(store.showIssue("mission-zzzz"), null);
});

test("children are direct children in numeric id order", () => {
	const store = openStore(seed());
	assert.deepEqual(store.children("mission-aaaa").map((c) => c.id), ["mission-aaaa.1", "mission-aaaa.2", "mission-aaaa.10"]);
	assert.deepEqual(store.children("mission-zzzz"), []);
});

test("mission goals require a real, unblocked epic and all descendants closed in one snapshot", () => {
	const path = seed();
	const store = openStore(path);
	const w = new DatabaseSync(path);
	try {
		const state = () => store.goalState("mission-aaaa");
		assert.throws(() => store.goalState("mission-unknown"), /Unknown/);
		assert.throws(() => store.goalState("mission-aaaa.1"), /Unknown/);
		assert.deepEqual(state(), { kind: "active", closed: 1 });
		for (const status of ["blocked", "deferred"]) {
			w.prepare("update issues set status=? where id='mission-aaaa'").run(status);
			assert.deepEqual(state(), { kind: "paused" });
		}
		w.exec("update issues set status='open' where id='mission-aaaa'");
		w.exec("insert into deps values ('mission-aaaa','mission-bbbb','blocks','now')");
		assert.deepEqual(state(), { kind: "paused" });
		w.exec("update issues set status='closed' where id='mission-bbbb'");
		assert.equal(state().kind, "active");
		w.exec("update issues set status='closed' where id!='mission-aaaa.1.1'");
		assert.deepEqual(state(), { kind: "closed", remaining: ["mission-aaaa.1.1"] });
		w.exec("update issues set status='closed'");
		assert.deepEqual(state(), { kind: "closed", remaining: [] });
	} finally {
		w.close();
		store.close();
	}
});

test("searchEpics matches title or id, case-insensitive", () => {
	const store = openStore(seed());
	assert.deepEqual(store.searchEpics("SIDEBAR").map((e) => e.id), ["mission-aaaa"]);
	assert.deepEqual(store.searchEpics("bbbb").map((e) => e.id), ["mission-bbbb"]);
	assert.deepEqual(store.searchEpics("gamma").map((e) => e.id), []);
	assert.deepEqual(store.searchEpics("gamma", { includeClosed: true }).map((e) => e.id), ["mission-cccc"]);
	assert.deepEqual(store.searchEpics("50%_").map((e) => e.id), [], "LIKE wildcards are literal");
});

test("a missing db throws MxStoreMissing with the path", () => {
	const path = join(mkdtempSync(join(tmpdir(), "mx-none-")), "mx.db");
	assert.throws(() => openStore(path), (err: unknown) => err instanceof MxStoreMissing && err.path === path && err.message.includes(path));
});

test("openStore accepts the exact v2 schema marker", () => {
	const path = seed();
	const db = new DatabaseSync(path);
	db.exec("update meta set value='2' where key='schema_version'");
	db.close();
	const store = openStore(path);
	try {
		assert.ok(store.listEpics().length > 0);
	} finally {
		store.close();
	}
});

test("openStore reads the same issue before and after the knowledge migration", () => {
	const path = seed();
	const legacy = openStore(path);
	const issue = legacy.showIssue("mission-aaaa");
	assert.equal(legacy.knowledgeSource("lesson:lesson-key"), " lesson text ");
	legacy.close();
	const db = new DatabaseSync(path);
	try {
		db.exec(readFileSync(join(repo, "mx/src/knowledge.sql"), "utf8"));
		db.exec("update meta set value='2' where key='schema_version'");
	} finally {
		db.close();
	}
	probeMxStore(path);
	const upgraded = openStore(path);
	try {
		assert.deepEqual(upgraded.showIssue("mission-aaaa"), issue);
		assert.equal(upgraded.knowledgeSource("lesson:lesson-key"), " lesson text ");
		assert.equal(upgraded.knowledgeSource("issue:mission-aaaa"), "alpha desc");
		assert.equal(upgraded.knowledgeSource("comment:1"), "first comment");
		assert.throws(() => upgraded.db.exec("update meta set value='1'"), /readonly|read-only/i);
	} finally {
		upgraded.close();
	}
});

test("openStore rejects absent, malformed and future schema versions", () => {
	for (const version of [null, "02", "3"]) {
		const path = seed();
		const db = new DatabaseSync(path);
		try {
			if (version === null) db.exec("delete from meta where key='schema_version'");
			else db.prepare("update meta set value=? where key='schema_version'").run(version);
			assert.throws(() => openStore(path), /schema_version/);
			assert.equal(db.prepare("select value from meta where key='schema_version'").get()?.value ?? null, version);
		} finally {
			db.close();
		}
	}
});

test("openStore caches per path and sees later commits", () => {
	const path = seed();
	const a = openStore(path);
	assert.equal(openStore(path), a);
	const w = new DatabaseSync(path);
	w.prepare("update issues set title='Renamed' where id='mission-bbbb'").run();
	w.close();
	assert.equal(a.listEpics().find((e) => e.id === "mission-bbbb")?.title, "Renamed");
});
