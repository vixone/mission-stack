import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isMissionPlanId } from "../../support/mission-id.ts";
import { branchFocus, consumeGoalCarry, registerGoalCarry, type GoalProgress } from "../../support/goal-carry.ts";
import { CONTINUE_EVENT, isContinueControllerEvent } from "../../../../contracts/continue-controller.ts";
import { registerWorkflow, workflowBusy } from "../../../../contracts/workflow.ts";
import { defaultMxDb, openStore } from "../../../../lib/mx-store.ts";

const key = "mission-goal";
const emptyBackoff = 3;
const retryBackoff = 8;
const dispatchTimeout = 10000;
type State = { id: string; progress: GoalProgress };
type Goal = State & { ctx: ExtensionContext; emptyRuns: number; owned: boolean; reachedSettlement: boolean; failedTurn: boolean; recovery?: string };
type Reload = State & { session: string; file?: string; leaf: string };
// Reload keeps the same SessionManager. Quit instead leaves a single-use
// local marker. An imported session transcript alone cannot enable execution.
declare global {
	var missionGoalReload: WeakMap<object, Reload> | undefined;
}
const reloads = globalThis.missionGoalReload ??= new WeakMap<object, Reload>();

function resumeMarker(ctx: ExtensionContext, id: string, operation: "save" | "take") {
	const sm = ctx.sessionManager;
	if (!sm.getSessionFile() || !sm.getLeafId() || branchFocus(sm) !== id) return false;
	const identity = [ctx.cwd, defaultMxDb(), sm.getSessionId(), sm.getSessionFile(), sm.getLeafId(), id];
	const dir = join(getAgentDir(), "mission-goals");
	const file = join(dir, createHash("sha256").update(JSON.stringify(identity)).digest("hex"));
	try {
		if (operation === "save") {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(file, "", { mode: 0o600, flag: "wx" });
		} else {
			// Only one process can claim this exact session and branch.
			unlinkSync(file);
		}
		return true;
	} catch (error) {
		if (operation === "save" || !(error instanceof Error && "code" in error && error.code === "ENOENT")) {
			ctx.ui.notify(`Could not ${operation} mission goal resume marker: ${error}`, "warning");
		}
		return false;
	}
}

function instruction(id: string) {
	return [
		`Mission goal active: deliver the entire focused mission ${id}. Read mx show ${id} --json and mx children ${id} --json, including nested work. Recover the requirements and progress from mx.`,
		"Enabling /mission-goal authorizes end-to-end execution within the mission scope. Implement, review, integrate, activate and verify the requested result. Do not pause for routine review, confirmation, approval or handoffs. A plan, an empty ready list, or implementation alone is not delivery.",
		"Resolve uncertainty from evidence and choose safe defaults. Respect explicit user limits, access controls and unrelated work. If an external dependency is unavailable, work around it or retry and advance every independent step. Never invent authorization or evidence.",
		"Audit each requirement against current evidence. Record evidence in mx, close each item only when delivered, then close the epic with a summary. Never force closure or drop work to finish.",
		"Do not park, block or defer the mission. Record blockers in mx and resolve them. A cancelled turn, checkpoint, or handover does not cancel the goal. Resume from verified state, checking for partial effects before retrying.",
	].join("\n");
}

// The transcript carries only inert markers. Inject instructions while armed.
function marker(id: string) {
	return { customType: key, content: `Mission goal: ${id}`, details: id, display: false };
}

export default function missionGoal(pi: ExtensionAPI) {
	let active: Goal | undefined;
	let wake: ReturnType<typeof setTimeout> | undefined;
	function clearWake() {
		clearTimeout(wake);
		wake = undefined;
	}
	let handover: { requestId: string } | undefined;
	let session: string | undefined;
	registerWorkflow(pi, () => active?.ctx);
	const carry = registerGoalCarry(pi, () => active);

	function stop(message?: string, level: "info" | "warning" | "error" = "warning") {
		clearWake();
		const goal = active;
		active = undefined;
		carry.revoke();
		goal?.ctx.ui.setStatus(key, undefined);
		if (message) goal?.ctx.ui.notify(message, level);
	}

	function fail(goal: Goal, reason: string) {
		if (active === goal) stop(`Mission goal stopped: ${goal.id} ${reason} Run /mission-goal to resume after fixing the error.`, "error");
	}

	function protectGoal() {
		if (!active) return;
		active.ctx.ui.notify(`Mission goal active: ${active.id}. Use /mission-goal off before leaving it.`, "warning");
		return { cancel: true };
	}

	function yielding() {
		let pending = false;
		pi.events.emit("mission-stack:handover-pending", (phase: unknown) => { pending = phase !== "paused"; });
		return pending || handover !== undefined;
	}

	function runnable(goal: Goal) {
		try {
			const state = openStore().goalState(goal.id);
			delete goal.recovery;
			if (state.kind === "active") {
				if (state.closed > goal.progress.closed) {
					goal.progress = { closed: state.closed, retries: 0 };
					goal.emptyRuns = 0;
				}
				return true;
			}
			if (state.kind === "paused") {
				goal.recovery = "The epic is blocked or deferred. Inspect dependencies and resolve the blocker. Return it to in_progress when appropriate.";
				return true;
			}
			if (state.remaining.length) {
				goal.recovery = `The epic closed prematurely. Reopen it and finish outstanding work including ${state.remaining[0]}.`;
				return true;
			}
			stop(`Mission goal complete: ${goal.id} and all descendants are closed.`, "info");
		} catch (error) {
			fail(goal, `could not be verified in mx: ${error}.`);
		}
		return false;
	}

	// A timer is owned by this exact goal. A real turn supersedes the wakeup.
	function schedule(goal: Goal, delay: number, run: () => void) {
		if (wake || active !== goal) return;
		wake = setTimeout(() => {
			wake = undefined;
			if (active === goal) run();
		}, delay);
		wake.unref();
	}

	function dispatch(goal: Goal, display: boolean) {
		// sendMessage does not expose its rejection. If startup never reaches
		// the context hook, stop when Pi is idle instead of submitting again.
		const check = () => {
			if (!goal.ctx.isIdle()) schedule(goal, 1000, check);
			else fail(goal, "could not start a turn. Check the Pi error.");
		};
		schedule(goal, dispatchTimeout, check);
		pi.sendMessage({ ...marker(goal.id), display }, { triggerTurn: true });
	}

	function resume(goal: Goal, delay = 100) {
		schedule(goal, delay, () => {
			if (!runnable(goal)) return;
			const { ctx } = goal;
			if (yielding() || !ctx.isIdle() || ctx.hasPendingMessages()) {
				resume(goal, 1000);
				return;
			}
			dispatch(goal, false);
		});
	}

	// Count only autonomous restarts, never individual model requests during work.
	// An mx snapshot note from /continue is not a delivered ticket.
	function retry(goal: Goal) {
		goal.progress = { ...goal.progress, retries: goal.progress.retries + 1 };
		const exponent = Math.max(goal.emptyRuns - emptyBackoff, goal.progress.retries - retryBackoff);
		if (exponent < 0) return true;
		resume(goal, 1000 * 2 ** Math.min(exponent, 8));
		return false;
	}

	function start(ctx: ExtensionContext, { id, progress }: State, mode: "command" | "reload" | "handover") {
		if (workflowBusy(pi, ctx)) return ctx.ui.notify("Stop the other active workflow before using /mission-goal.", "warning");
		const goal: Goal = { ctx, id, progress, emptyRuns: 0, owned: false, reachedSettlement: false, failedTurn: false };
		active = goal;
		if (!runnable(goal)) return;
		if (mode === "handover") goal.progress = { ...goal.progress, retries: goal.progress.retries + 1 };
		ctx.ui.setStatus(key, id);
		if (mode !== "command") {
			// The native handover normally sends the first turn. Its context
			// hook cancels this fallback, even if an editor draft is present.
			resume(goal, mode === "handover" ? 1000 : 100);
			return;
		}
		if (yielding()) ctx.ui.notify(`Mission goal active: ${id}. Work resumes after handover.`, "info");
		if (yielding() || !ctx.isIdle() || ctx.hasPendingMessages()) {
			resume(goal);
			return;
		}
		dispatch(goal, true);
	}

	pi.events.on("mission-stack:goal-lock", reply => {
		if (typeof reply === "function" && protectGoal()) reply();
	});
	pi.on("session_before_tree", protectGoal);
	pi.on("session_before_fork", protectGoal);
	pi.on("session_before_switch", event => {
		if (event.reason === "new" && carry.canTransfer()) return;
		return protectGoal();
	});
	pi.events.on("mission-stack:handover-paused", source => {
		if (active && !handover && source === session) resume(active);
	});
	pi.events.on(CONTINUE_EVENT, event => {
		if (!isContinueControllerEvent(event) || event.kind !== "lifecycle" ||
			event.sourceSessionId !== session) return;
		if (event.active) {
			handover ??= { requestId: event.requestId };
			return;
		}
		if (handover?.requestId !== event.requestId) return;
		handover = undefined;
		// A successful switch retired this source before the terminal event.
		if (active) resume(active);
	});
	pi.on("session_start", (event, ctx) => {
		session = ctx.sessionManager.getSessionId();
		handover = undefined;
		const sm = ctx.sessionManager;
		const reload = reloads.get(sm);
		reloads.delete(sm);
		if (event.reason === "reload" && reload && reload.session === sm.getSessionId() && reload.file === sm.getSessionFile()
			&& reload.leaf === sm.getLeafId() && reload.id === branchFocus(sm)) {
			start(ctx, reload, "reload");
			return;
		}
		const id = branchFocus(sm);
		if ((event.reason === "startup" || event.reason === "resume") && isMissionPlanId(id) && resumeMarker(ctx, id, "take")) {
			start(ctx, { id, progress: { closed: 0, retries: 0 } }, "reload");
			return;
		}
		const restored = consumeGoalCarry(event, ctx);
		if (restored && isMissionPlanId(restored.id)) start(ctx, restored, "handover");
	});
	pi.on("session_shutdown", (event, ctx) => {
		const sm = ctx.sessionManager;
		clearWake();
		const leaf = sm.getLeafId();
		if (event.reason === "quit" && active) resumeMarker(ctx, active.id, "save");
		if (event.reason === "reload" && leaf && active) {
			reloads.set(sm, { id: active.id, progress: active.progress, session: sm.getSessionId(), file: sm.getSessionFile(), leaf });
		}
		session = undefined;
		// The carry handler has already bound any grant to the exact replacement.
		active?.ctx.ui.setStatus(key, undefined);
		active = undefined;
	});
	pi.on("context", event => {
		const goal = active;
		if (!goal) return;
		clearWake();
		goal.reachedSettlement = false;
		if (yielding() || !runnable(goal)) return;
		goal.owned = true;
		const messages = event.messages;
		const index = messages.findLastIndex(m => m.role === "custom" && m.customType === key && m.details === goal.id);
		const prompt = { role: "custom" as const, ...marker(goal.id), content: [instruction(goal.id), goal.recovery].filter(Boolean).join("\n"), timestamp: Date.now() };
		if (index >= 0) messages[index] = prompt;
		else {
			// Native /continue owns the child kickoff. Add context, never a second submission.
			const user = messages.findLastIndex(m => m.role === "user");
			messages.splice(user < 0 ? 0 : user, 0, prompt);
		}
		return { messages };
	});
	pi.on("session_compact_failed", event => {
		if (active && !event.aborted && event.reason !== "manual") {
			fail(active, "hit an automatic compaction error. Check the Pi error.");
		}
	});
	pi.on("tool_execution_start", () => { if (active) active.emptyRuns = -1; });
	pi.on("turn_end", event => { if (active) active.failedTurn = event.outcome === "error"; });
	pi.on("agent_before_settle", (event, ctx) => {
		const goal = active;
		if (!goal) return;
		goal.reachedSettlement = true;
		if (ctx.signal?.aborted) return;
		// Pi has already tried any built-in recovery by this boundary.
		if (event.outcome === "error") {
			fail(goal, "hit a terminal model error. Check the Pi error.");
			return;
		}
		if (yielding()) return;
		if (event.outcome !== "completed") {
			goal.progress = { ...goal.progress, retries: goal.progress.retries + 1 };
			resume(goal, 1000 * 2 ** Math.min(goal.progress.retries, 8));
			return;
		}
		if (!runnable(goal) || event.continue || event.context.pendingMessages.length || ctx.hasPendingMessages()) return;
		goal.emptyRuns++;
		if (!retry(goal)) return;
		return {
			entries: [...event.entries, { type: "custom_message" as const, ...marker(goal.id) }],
			continue: true,
		};
	});
	pi.on("agent_settled", event => {
		const goal = active;
		if (!goal) return;
		// Escape cancels the turn, not the mission. A thrown run can also
		// skip agent_before_settle, but it does not mark the run as aborted.
		const failedTurn = goal.failedTurn;
		goal.failedTurn = false;
		if (event.aborted) {
			clearWake();
			// Another extension's ctx.compact() aborts a failed run before Pi can
			// retry it or reach agent_before_settle. Resuming would resend the
			// failing request forever, so a model error ends the goal here too.
			if (failedTurn) {
				fail(goal, "hit a model error and its run was interrupted. Check the Pi error.");
				return;
			}
		} else if (!goal.reachedSettlement) {
			fail(goal, "failed before settlement. Check the Pi error.");
			return;
		}
		goal.reachedSettlement = false;
		resume(goal);
	});
	pi.registerCommand(key, {
		description: "Work the focused mx mission through closure. /mission-goal [status|off]",
		async handler(args, ctx) {
			const goal = active;
			switch (args.trim()) {
				case "stop":
				case "off":
					stop();
					if (goal?.owned && !yielding() && !ctx.isIdle()) ctx.abort();
					ctx.ui.notify("Mission goal off.", "info");
					return;
				case "status":
					if (goal && !runnable(goal)) return;
					ctx.ui.notify(goal ? `Mission goal: ${goal.id}${yielding() ? " (handover)" : ""}` : "Mission goal off.", "info");
					return;
				case "": break;
				default: ctx.ui.notify("Use /mission-goal [status|off].", "warning"); return;
			}
			const id = branchFocus(ctx.sessionManager);
			if (!isMissionPlanId(id)) { ctx.ui.notify("Use /focus <mission ID> first.", "error"); return; }
			if (goal) { ctx.ui.notify(`Mission goal already active: ${id}`, "info"); return; }
			start(ctx, { id, progress: { closed: 0, retries: 0 } }, "command");
		},
	});
}
