/**
 * mission-stack — umbrella extension
 *
 * Wires the mission-stack feature set into pi as a single extension. From
 * pi's perspective this directory is one extension; internally each feature
 * lives in its own sibling .ts file with a `register*(pi)` entry point so
 * we can keep separation of concerns and share a memory client.
 *
 * Why a single umbrella: jiti (pi's TS loader) does not follow symlinks
 * when resolving relative imports, so siblings cannot share code if they
 * are symlinked individually. Symlinking the whole directory works. See
 * mission-l4w.28 [finding] and the lesson key
 * `pi-jiti-symlink-resolution-requires-directory-symlinks`.
 *
 * Adding a new feature: create `<feature>.ts` next to this file, export a
 * `register<Feature>(pi: ExtensionAPI)` function from it, and call it from
 * the factory below.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { defaultMxDb, mxBin, openStore } from "../../../../lib/mx-store.ts";
import { existsSync } from "node:fs";
import { registerCorrectionDetector } from "./correction-detector.ts";
import { registerFirstContact } from "./first-contact.ts";
import { registerFocusLand } from "./focus-land.ts";
import { registerNext } from "./next.ts";
import { registerMemoryGuard } from "./memory-guard.ts";
import { registerMemoryPolicy } from "./memory-policy.ts";
import { registerMemoryTools } from "./memory-tools.ts";
import { registerRememberGate } from "./remember-gate.ts";
import { registerKnowledgeStatus } from "./knowledge-status.ts";
import { automaticRecallEnabled, memoryEngine } from "./stack-config.ts";
import { createBriefDelivery } from "./brief-delivery.ts";
import { registerKnowledgeCapture } from "./capture-workflow.ts";
import { scheduleKnowledgeMaintenance } from "./knowledge-maintenance.ts";

export default function (pi: ExtensionAPI): void {
	// Optional consumers can request read access after all Pi packages load.
	pi.events.on("mission-stack:reader:v1", reply => {
		if (typeof reply !== "function" || !existsSync(defaultMxDb())) return;
		reply({
			binary: mxBin(),
			listEpics: (includeClosed: boolean) => openStore().listEpics({ includeClosed }),
			listUnclosed: () => openStore().listUnclosed(),
		});
	});
	const activated = memoryEngine() === "v2";
	const automatic = activated && automaticRecallEnabled();
	const briefing = createBriefDelivery(pi, automatic);
	registerCorrectionDetector(pi);
	if (automatic) registerFirstContact(pi, briefing.submit);
	const maintain = activated ? () => { scheduleKnowledgeMaintenance(); } : undefined;
	registerFocusLand(pi, { briefFocus: automatic ? briefing.focus : undefined, maintainKnowledge: maintain });
	registerNext(pi);
	if (automatic) registerMemoryGuard(pi, briefing.submit);
	registerMemoryTools(pi);
	registerMemoryPolicy(pi, automatic ? briefing.submit : undefined);
	briefing.register();
	registerRememberGate(pi, maintain);
	if (maintain) {
		pi.on("session_start", maintain);
		// Long-lived sessions must also repair missed CLI writes and retry failures.
		pi.on("agent_end", maintain);
		registerKnowledgeCapture(pi, maintain);
	}
	registerKnowledgeStatus(pi);
}
