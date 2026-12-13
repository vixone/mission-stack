import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMemoryClient } from "./memory-client.ts";
import { memoryEngine } from "./stack-config.ts";

export function registerKnowledgeStatus(pi: ExtensionAPI): void {
	const memory = createMemoryClient(pi.exec.bind(pi));
	pi.registerCommand("knowledge-status", {
		description: "Verify memory v2 index health (read-only)",
		handler: async (_args, ctx) => {
			if (memoryEngine() === "disabled") {
				if (ctx.hasUI) ctx.ui.notify("Memory v2 automatic recall is disabled for this profile.", "info");
				return;
			}
			const result = await memory.verifyStatus({ signal: ctx.signal, cwd: ctx.cwd });
			const status = result.ok ? result.status : undefined;
			const healthy = result.ok && result.outcome === "ok" && status?.verified === true && status.pending === 0;
			const summary = status ? [
				`Verified: ${status.verified}`,
				`Pending: ${status.pending}`,
				`Source: ${status.source}`,
				`Checked: ${status.checked}`,
				...([["Guidance vectors", status.vectors], ["Lesson vectors", status.lesson_vectors]] as const)
					.flatMap(([label, vectors]) => vectors
						? [`${label}: ${vectors.state}, ${vectors.present} present, ${vectors.pending} pending`] : []),
				result.error,
			].filter(Boolean).join("\n") : result.error ?? "memory-v2 returned no verification details";
			if (ctx.hasUI) ctx.ui.notify(`Memory v2 health: ${healthy ? "verified" : "not verified"}\n${summary}`, healthy ? "info" : "warning");
		},
	});
}
