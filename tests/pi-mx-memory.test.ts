import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createMemoryClient, type ExecFn } from "../adapters/pi/extensions/mission-stack/memory-client.ts";

const testBin = process.env.TEST_MX_BIN;

test("Pi client uses real mx with an isolated store", { skip: !testBin && "set TEST_MX_BIN to the built mx", timeout: 35_000 }, async t => {
	assert.ok(testBin);
	const bin = resolve(testBin);
	const home = mkdtempSync(join(tmpdir(), "pi mx 翠-"));
	const db = join(home, "mx.db");
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const env = {
		HOME: home, USERPROFILE: home, MX_BIN: bin, MX_DB: db, MX_BACKUP_DIR: join(home, "backup"),
		MEMORY_MODEL_DIR: join(home, "no-model-assets"), PATH: process.env.PATH,
	};
	const oldBin = process.env.MX_BIN;
	process.env.MX_BIN = env.MX_BIN;
	t.after(() => { if (oldBin === undefined) delete process.env.MX_BIN; else process.env.MX_BIN = oldBin; });

	const exec: ExecFn = async (command, args, opts) => {
		assert.equal(command, bin);
		const child = spawnSync(command, args, {
			env, cwd: home, encoding: "utf8", timeout: Math.min(opts?.timeout ?? 5_000, 5_000),
			maxBuffer: opts?.maxBuffer ?? 1024 * 1024,
		});
		if (child.error) throw child.error;
		return { code: child.status ?? 1, stdout: child.stdout, stderr: child.stderr };
	};
	const run = async (...args: string[]) => {
		const res = await exec(bin, args);
		assert.equal(res.code, 0, `mx ${args.join(" ")}: ${res.stderr}`);
		return res.stdout.trim();
	};
	const memory = createMemoryClient(exec);
	const absent = await memory.rebuild();
	assert.ok(!absent.ok || absent.outcome === "unavailable");
	assert.equal(existsSync(db), false, "memory does not create an authoritative store");

	const epic = await run("create", "Orchid release evidence", "--type", "epic", "--silent");
	await run("knowledge", "init");
	await run("knowledge", "associate", "--project", "alpha", "--mission", epic);
	await run("remember", "Protect the orchid release evidence.", "--key", "orchid");

	const rebuild = await memory.rebuild();
	assert.ok(rebuild.ok && rebuild.outcome === "ok" && rebuild.status?.verified, JSON.stringify(rebuild));
	const reconcile = await memory.reconcile({ noModel: true });
	assert.ok(reconcile.ok && reconcile.outcome === "ok" && reconcile.status?.verified, JSON.stringify(reconcile));

	const status = await memory.verifyStatus();
	assert.ok(status.ok && status.outcome === "ok" && status.status?.verified, JSON.stringify(status));
	assert.equal(status.status.pending, 0);
	assert.ok(status.status.vectors);
	assert.equal(status.status.lesson_vectors?.present, 0);
	assert.equal(status.status.lesson_vectors?.pending, 1);

	const found = await memory.lookup(epic, { project: "alpha", mode: "archive", noModel: true });
	assert.ok(found.ok && found.outcome === "ok" && found.hits.some(hit => hit.id === epic), JSON.stringify(found));
	const duplicate = await memory.checkDuplicateStructured("Protect the orchid release evidence.", { proposedKey: "orchid" });
	assert.ok(!duplicate.ok && duplicate.error, JSON.stringify(duplicate));
	assert.equal("duplicate" in duplicate, false, "missing vectors are not a successful no-match");

	// Opt in only with staged, pinned assets. Never discover a live model cache.
	if (!process.env.TEST_MX_MODELS) return;
	env.MEMORY_MODEL_DIR = resolve(process.env.TEST_MX_MODELS);
	for (const text of ["Protect the orchid release evidence.", "Use the updated release checklist."]) {
		await run("remember", text, "--key", "orchid");
		assert.equal((await memory.checkDuplicateStructured(text)).ok, false);
		const indexed = await memory.reconcile();
		assert.ok(indexed.ok && indexed.status?.lesson_vectors?.state === "ready", JSON.stringify(indexed));
		const merge = await memory.checkDuplicateStructured(`orchid: ${text}`);
		assert.ok(merge.ok && merge.duplicate.verdict === "merge", JSON.stringify(merge));
		assert.equal(merge.duplicate.matches[0]?.key, "orchid");
		const exact = await memory.checkDuplicateStructured(text, { proposedKey: " orchid " });
		assert.ok(exact.ok && exact.duplicate.verdict === "existing_key", JSON.stringify(exact));
	}
});
