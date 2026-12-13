import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import {
	epicFocus,
	getFocus,
	registerContinuation,
	type HandoverTurnResult,
	type Focus,
} from "../../support/continuation.ts";
import { mxBin, openStore, type MissionReader } from "../../../../lib/mx-store.ts";

export * from "../../support/continuation.ts";
export { CONTINUE_EVENT } from "../../../../contracts/continue-controller.ts";

export type NextDeps = {
	store?: () => Pick<MissionReader, "showIssue">;
	handoverTurn?: (ctx: ExtensionCommandContext, prompt: string) => Promise<HandoverTurnResult>;
};

/** Read an epic from mx.db. Store failures leave the replacement session unfocused. */
export function lookupEpic(store: () => Pick<MissionReader, "showIssue">, id: string): Focus {
	try {
		return epicFocus(store().showIssue(id), id);
	} catch {
		return null;
	}
}

export function registerNext(pi: ExtensionAPI, deps: NextDeps = {}): void {
	const store = deps.store ?? (() => openStore());
	registerContinuation(pi, {
		handoverTurn: deps.handoverTurn,
		mission: {
			resolveFocus: ({ ctx, entries, declaredMission }) => {
				const focused = getFocus(entries);
				if (focused) return focused;
				if (!declaredMission) return null;
				const resolved = lookupEpic(store, declaredMission);
				if (!resolved && ctx.hasUI) {
					ctx.ui.notify(`/continue: ${declaredMission} is not a known mission epic; not focusing.`, "warning");
				}
				return resolved;
			},
			noteHandover: async ({ focus, handover }) => {
				const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
				const note = `## Context Snapshot ${stamp} (/continue)\n\n${handover}`;
				const result = await pi.exec(mxBin(), ["note", focus.id, note], { timeout: 8000 });
				if (result.code !== 0) throw new Error(result.stderr || result.stdout || "mx note failed");
			},
			seedFocus: (sessionManager, focus) => {
				sessionManager.appendCustomEntry("land-focus", focus);
			},
		},
	});
}
