import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

function clampNum(raw: string | undefined, def: number, lo: number, hi: number): number {
	if (!raw) return def;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < lo || n > hi) return def;
	return n;
}

export function loadStackConfig(env: NodeJS.ProcessEnv = process.env) {
	return {
		tokenBudget: clampNum(env.MS_CONTEXT_TOKEN_BUDGET, 1_200, 0, 20_000),
		maxItemsPerSelection: clampNum(env.MS_CONTEXT_MAX_ITEMS, 3, 1, 20),
	};
}

export type MemoryEngine = "v2" | "disabled";

export function memoryEngine(env: NodeJS.ProcessEnv = process.env): MemoryEngine {
	// Keep the old rollback override as an opt-out, not an engine selection.
	if (env.MS_MEMORY_ENGINE === "disabled" || env.MS_MEMORY_ENGINE === "legacy") return "disabled";
	if (!env.HOME || !isAbsolute(env.HOME)) return "disabled";
	const marker = join(env.HOME, ".pi/state/memory-engine");
	try {
		const stat = lstatSync(marker);
		if (stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size === 3 &&
			readFileSync(marker, "utf8") === "v2\n") return "v2";
	} catch { /* No verified installation marker. */ }
	return "disabled";
}

export function automaticRecallEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const disabled = env.MS_CONTEXT_COORDINATOR_DISABLED;
	const mode = env.MS_MEMORY_MODE;
	return disabled !== "1" && disabled !== "true" && mode !== "off" && mode !== "policy-only" && mode !== "tool-only";
}

/** Prompt-based recall is opt-in. */
export function isL3Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.MS_AUTO_INJECT_ENABLED === "1";
}
