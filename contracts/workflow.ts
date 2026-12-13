import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Also spoken by pi-goal. Pi's event bus delivers these probes synchronously.
const channel = "workflow:mutex:v1";
const group = "agent-workflow";

export function workflowBusy(pi: ExtensionAPI, ctx: ExtensionContext) {
	const attempt = { group, session: ctx.sessionManager, busy: false };
	pi.events.emit(channel, attempt);
	return attempt.busy;
}

export function registerWorkflow(pi: ExtensionAPI, owner: () => ExtensionContext | undefined) {
	pi.events.on(channel, attempt => {
		const ctx = owner();
		if (ctx && attempt && typeof attempt === "object" && "session" in attempt && attempt.session === ctx.sessionManager &&
			"group" in attempt && attempt.group === group && "busy" in attempt && attempt.busy === false) {
			attempt.busy = true;
		}
	});
}
