import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultMxDb, mxBin } from "../../../../lib/mx-store.ts";
import { memoryEngine } from "./stack-config.ts";

const LEASE_MS = 5 * 60_000;
const DUE_MS = 60_000;
const RETRY_MS = 30_000;

/** A short-lived worker can outlive Pi. The lease expires even if Pi exits
 * before receiving its exit event. State here is scheduler metadata, not mx. */
export function scheduleKnowledgeMaintenance(env: NodeJS.ProcessEnv = process.env): boolean {
	if (memoryEngine(env) !== "v2" || env.MS_KNOWLEDGE_MAINTENANCE_DISABLED === "1") return false;
	const home = env.HOME || homedir();
	const worker = env.MS_KNOWLEDGE_MAINTAIN ?? join(home, ".local", "bin", "knowledge-maintain.mjs");
	const mx = resolve(defaultMxDb(env));
	if (!isAbsolute(worker) || !existsSync(worker) || !existsSync(mx)) return false;
	const dir = join(home, ".pi", "state");
	const path = join(dir, "knowledge-maintenance.sqlite");
	const key = createHash("sha256").update(mx).digest("hex");
	const owner = randomUUID();
	function withState<T>(fn: (db: DatabaseSync) => T): T {
		const db = new DatabaseSync(path);
		try {
			db.exec("pragma busy_timeout=0");
			return fn(db);
		} finally {
			db.close();
		}
	}
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const now = Date.now();
		const reserved = withState(db => {
			db.exec("create table if not exists maintenance(key text primary key, owner text not null, due integer not null) strict");
			return db.prepare(`insert into maintenance values (?, ?, ?) on conflict(key) do update
				set owner=excluded.owner, due=excluded.due where maintenance.due <= ?`).run(key, owner, now + LEASE_MS, now).changes;
		});
		if (reserved === 0) return false;
		const finish = (ok: boolean) => {
			try {
				withState(db => db.prepare("update maintenance set due=? where key=? and owner=?")
					.run(Date.now() + (ok ? DUE_MS : RETRY_MS), key, owner));
			} catch {
				// The durable lease still expires if the schedule cannot be updated.
			}
		};
		const child = spawn(process.execPath, [worker, "--once"], {
			stdio: "ignore", detached: true,
			env: { ...env, MX_BIN: mxBin(env), MX_DB: mx },
		});
		child.once("error", () => finish(false));
		child.once("exit", code => finish(code === 0));
		child.unref();
		return true;
	} catch {
		return false;
	}
}
