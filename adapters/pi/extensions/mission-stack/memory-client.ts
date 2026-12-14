/** Shared Pi client for native mx memory commands. */

import { isJsonObject, parseDuplicate, parseRecallV2, type DuplicateCheck, type RecallResult } from "./memory-contract.ts";
import { mxBin } from "../../../../lib/mx-store.ts";

// ---------------------------------------------------------------------------
// Exec abstraction
// ---------------------------------------------------------------------------

export type MemoryExecResult = {
	code: number;
	stdout: string;
	stderr: string;
	killed?: boolean;
	truncated?: boolean;
};

export type MemoryExecOptions = {
	timeout?: number;
	signal?: AbortSignal;
	cwd?: string;
	maxBuffer?: number;
};

/**
 * Subset of pi.exec we depend on. Kept narrow so the client is testable
 * without booting a full pi runtime.
 */
export type ExecFn = (
	command: string,
	args: string[],
	options?: MemoryExecOptions,
) => Promise<MemoryExecResult>;

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export type CheckDuplicateOptions = MemoryExecOptions & {
	/** Optional proposed key for the new lesson. The server uses it to
	 * exclude self-matches when the agent is updating an existing key. */
	proposedKey?: string;
};

/** Native filters, forwarded to the binary (no client-side pre-filter that
 * could lose valid matches through top-k truncation). */
export type SearchOptions = MemoryExecOptions & {
	/** Restrict lessons to a domain (e.g. "eks"). */
	domain?: string;
	/** Restrict mission children to a kind (finding/decision/action). */
	typeFilter?: string;
};

export type RecallMode = "brief" | "recall" | "archive";
export type RecallOptions = SearchOptions & {
	mode: RecallMode;
	project: string;
	mission?: string;
	diagnostic?: boolean;
	noModel?: boolean;
	/** Archive only: drop the project filter; `project` then only ranks. */
	allProjects?: boolean;
};

export type ProjectResult = { ok: true; project: string | null } | { ok: false; error: string };

/** Never send URL authentication, query, fragments or filesystem paths to mx. */
export function remoteRepoIdentity(remote: string): string | null {
	let host: string;
	let path: string;
	try {
		const url = new URL(remote);
		const defaultPort = new Map([["https:", "443"], ["http:", "80"], ["ssh:", "22"], ["git:", "9418"]]).get(url.protocol);
		if (!defaultPort || (url.port && url.port !== defaultPort)) return null;
		host = url.hostname;
		path = url.pathname;
	} catch {
		const scp = /^(?:[^@/:\s]+@)?([\w.-]+):([^?#\s]+)$/.exec(remote);
		if (!scp) return null;
		[, host, path] = scp;
	}
	const slug = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
	const parts = slug.split("/");
	if (parts.length !== 2 || [host, ...parts].some(part => !/^[\w.-]{1,200}$/.test(part) || part === "." || part === "..")) return null;
	return `${host.toLowerCase()}/${slug}`;
}

export async function resolveMemoryProject(exec: ExecFn, opts: MemoryExecOptions & { mission?: string }, allowRepoFallback = true): Promise<ProjectResult> {
	const runOpts = { ...opts, timeout: opts.timeout ?? 1_000, maxBuffer: 64 * 1024 };
	const resolve = async (flag: "--repo" | "--mission", value: string): Promise<ProjectResult> => {
		const result = await exec(mxBin(), ["knowledge", "resolve", flag, value, "--json"], runOpts);
		if (result.code !== 0) return { ok: false, error: `mx knowledge resolve failed (exit ${result.code})` };
		const parsed: unknown = JSON.parse(result.stdout);
		if (!isJsonObject(parsed) || (parsed.project !== null && (typeof parsed.project !== "string" || !parsed.project.trim()))) {
			return { ok: false, error: "invalid project association from mx" };
		}
		if (parsed.ambiguous === true) return { ok: false, error: "ambiguous mx knowledge project association" };
		if (flag === "--mission" && parsed.project === null && parsed.ambiguous !== false) {
			return { ok: false, error: "mx cannot distinguish an unassociated mission from ambiguous scope; update mx" };
		}
		return { ok: true, project: parsed.project };
	};
	try {
		if (opts.mission) {
			const result = await resolve("--mission", opts.mission);
			if (!allowRepoFallback || !result.ok || result.project !== null) return result;
		}
		const remote = await exec("git", ["config", "--local", "--get", "remote.origin.url"], runOpts);
		if (remote.code === 0) {
			const repo = remoteRepoIdentity(remote.stdout.trim());
			if (repo) {
				const result = await resolve("--repo", repo);
				if (!result.ok || result.project !== null) return result;
			}
		}
		const roots = await exec("git", ["rev-list", "--max-parents=0", "HEAD"], runOpts);
		const root = roots.stdout.trim();
		return roots.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(root)
			? await resolve("--repo", `local:${root}`) : { ok: true, project: null };
	} catch {
		return { ok: false, error: "project association unavailable" };
	}
}

type ReconcileOptions = MemoryExecOptions & { noModel?: boolean };

/** Protect values starting with a hyphen from being parsed as flags by clap. */
function flag(name: string, value: string): string[] {
	return value.startsWith("-") ? [`${name}=${value}`] : [name, value];
}

export function createMemoryClient(exec: ExecFn) {
	const invoke = (args: string[], opts?: MemoryExecOptions, timeout = 10_000) =>
		exec(mxBin(), ["memory", ...args, "--json"], {
			cwd: opts?.cwd, signal: opts?.signal, timeout: opts?.timeout ?? timeout, maxBuffer: 1024 * 1024,
		});

	function interrupted(res: MemoryExecResult, operation: string): string | undefined {
		if (res.truncated) return `mx memory ${operation} output exceeded its limit`;
		if (res.killed) return `mx memory ${operation} terminated (timeout or cancellation)`;
	}

	function exitError(res: MemoryExecResult, operation: string): string {
		return res.stderr.trim() || `mx memory ${operation} failed (exit ${res.code})`;
	}

	async function invokeV2(args: string[], opts?: MemoryExecOptions, timeout?: number): Promise<RecallResult> {
		const operation = args[0];
		try {
			const res = await invoke(args, opts, timeout);
			const stopped = interrupted(res, operation);
			if (stopped) return { ok: false, error: stopped };
			const result = parseRecallV2(res.stdout);
			if (res.code !== 0 && (!result.ok || result.outcome === "ok" || result.outcome === "empty")) {
				return { ok: false, error: exitError(res, operation) };
			}
			return result;
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : `mx memory ${operation} unavailable` };
		}
	}

	return {
		lookup(query: string, opts: RecallOptions) {
			const args = ["lookup", "--mode", opts.mode, ...flag("--query", query), ...flag("--project", opts.project)];
			if (opts.domain) args.push(...flag("--domain", opts.domain));
			if (opts.typeFilter) args.push(...flag("--kind", opts.typeFilter));
			if (opts.mission) args.push(...flag("--mission", opts.mission));
			if (opts.diagnostic) args.push("--diagnostic");
			if (opts.noModel) args.push("--no-model");
			if (opts.allProjects) args.push("--all-projects");
			return invokeV2(args, opts);
		},

		verifyStatus(opts?: MemoryExecOptions) {
			return invokeV2(["status", "--verify"], opts);
		},

		rebuild(opts?: MemoryExecOptions) {
			return invokeV2(["rebuild"], opts, 15_000);
		},

		reconcile(opts?: ReconcileOptions) {
			return invokeV2(opts?.noModel ? ["reconcile", "--no-model"] : ["reconcile"], opts, 15_000);
		},

		async checkDuplicateStructured(text: string, opts?: CheckDuplicateOptions): Promise<DuplicateCheck> {
			const args = ["check-duplicate", ...flag("--text", text)];
			const key = opts?.proposedKey || undefined;
			if (key) args.push(...flag("--key", key));
			try {
				const res = await invoke(args, opts);
				const stopped = interrupted(res, "check-duplicate");
				if (stopped) return { ok: false, error: stopped };
				const result = parseDuplicate(res.stdout, key);
				if (res.code !== 0) {
					const reason = parseRecallV2(res.stdout);
					const message = reason.ok && reason.outcome === "unavailable" ? reason.error : undefined;
					return { ok: false, error: message || exitError(res, "check-duplicate") };
				}
				return result;
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : "mx memory check-duplicate unavailable" };
			}
		},
	};
}
