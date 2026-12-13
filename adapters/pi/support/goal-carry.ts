import type { ExtensionAPI, ExtensionContext, SessionManager, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import Type, { type Static } from "typebox";
import Value from "typebox/value";
import { CONTINUE_EVENT, isContinueControllerEvent } from "../../../contracts/continue-controller.ts";

const probe = "mission-stack:goal-carry-probe";
const entryType = "mission-goal-carry";
const Nonempty = Type.String({ minLength: 1 });
const Source = Type.Object({ requestId: Nonempty, sourceSessionId: Nonempty, sourceSessionFile: Nonempty });
const Binding = Type.Object({ ...Source.properties, mission: Nonempty });
const Probe = Type.Object({ binding: Binding, responses: Type.Array(Type.Unknown()) });
const Count = Type.Integer({ minimum: 0 });
const Progress = Type.Object({ closed: Count, retries: Count });
export type GoalProgress = Static<typeof Progress>;
const Carry = Type.Object({ ...Binding.properties, childSessionId: Nonempty, childSessionFile: Nonempty, progress: Progress });
type Binding = Static<typeof Binding>;
type Attempt = { kind: "accepted" | "probed"; binding: Binding; progress?: GoalProgress }
	| { kind: "granted"; binding: Binding; target: string; progress: GoalProgress };

export function branchFocus(sm: Pick<SessionManager, "getBranch">): unknown {
	const entry = sm.getBranch().findLast(e => e.type === "custom" && e.customType === "land-focus");
	const data: unknown = entry?.type === "custom" ? entry.data : undefined;
	return data && typeof data === "object" && "id" in data ? data.id : undefined;
}

function matchesSource(sm: ExtensionContext["sessionManager"], binding: Binding) {
	return sm.getSessionId() === binding.sourceSessionId && sm.getSessionFile() === binding.sourceSessionFile
		&& branchFocus(sm) === binding.mission;
}

export function registerGoalCarry(pi: ExtensionAPI, currentGoal: () => { id: string; progress: GoalProgress } | undefined) {
	let ctx: ExtensionContext | undefined;
	let attempt: Attempt | undefined;
	const revoke = () => { attempt = undefined; };

	pi.on("session_start", (_event, current) => { revoke(); ctx = current; });
	pi.events.on(CONTINUE_EVENT, event => {
		if (!isContinueControllerEvent(event)) return;
		if (event.kind === "lifecycle" && event.active && event.phase === "accepted") {
			revoke();
			const goal = currentGoal();
			if (!ctx) return;
			const sm = ctx.sessionManager;
			const sourceSessionFile = sm.getSessionFile();
			// A goal may be enabled after acceptance, even during the native switch.
			const mission = goal?.id ?? branchFocus(sm);
			if (!sourceSessionFile || typeof mission !== "string") return;
			const binding = { requestId: event.requestId, sourceSessionId: event.sourceSessionId, sourceSessionFile,
				mission };
			if (matchesSource(sm, binding)) attempt = { kind: "accepted", binding, progress: goal?.progress };
			return;
		}
		if ((event.kind === "cancel" || (event.kind === "lifecycle" && !event.active)) &&
			attempt?.binding.requestId === event.requestId && attempt.binding.sourceSessionId === event.sourceSessionId) revoke();
	});

	pi.events.on(probe, event => {
		if (!Value.Check(Probe, event) || attempt?.kind !== "accepted" || !ctx) return;
		const { binding } = attempt;
		const requested = event.binding;
		if (binding.requestId !== requested.requestId || binding.sourceSessionId !== requested.sourceSessionId ||
			binding.sourceSessionFile !== requested.sourceSessionFile || binding.mission !== requested.mission ||
			!matchesSource(ctx.sessionManager, binding)) return;
		attempt = { ...attempt, kind: "probed" };
		event.responses.push((target: string) => {
			if (attempt?.binding !== binding) return;
			const held = attempt.kind === "granted" && attempt.target === target ? attempt.progress : undefined;
			revoke();
			return held;
		});
	});

	pi.on("session_shutdown", (event, current) => {
		const pending = attempt;
		revoke();
		ctx = undefined;
		if (pending?.kind === "probed" && event.reason === "new" && event.targetSessionFile &&
			event.targetSessionFile !== pending.binding.sourceSessionFile && matchesSource(current.sessionManager, pending.binding)) {
			const goal = pending.progress ? { id: pending.binding.mission, progress: pending.progress } : currentGoal();
			if (goal?.id === pending.binding.mission) {
				attempt = { kind: "granted", binding: pending.binding, target: event.targetSessionFile, progress: goal.progress };
			}
		}
	});
	return {
		revoke,
		canTransfer: () => attempt?.kind === "probed" && !!ctx && matchesSource(ctx.sessionManager, attempt.binding),
	};
}

export function probeGoalCarry(pi: ExtensionAPI, source: Static<typeof Source>, mission: string) {
	const binding = { ...source, mission };
	const responses: unknown[] = [];
	pi.events.emit(probe, { binding, responses });
	const [takeGrant] = responses;
	if (responses.length !== 1 || typeof takeGrant !== "function") return undefined;

	// Only this newSession call's setup callback has the grant function. It must see
	// the exact target from source shutdown, after the child focus has been seeded.
	return (child: SessionManager) => {
		const childSessionId = child.getSessionId();
		const childSessionFile = child.getSessionFile();
		const progress: unknown = takeGrant(childSessionFile);
		if (!Value.Check(Progress, progress) || !childSessionId || !childSessionFile || childSessionId === source.sourceSessionId ||
			childSessionFile === source.sourceSessionFile || child.getHeader()?.parentSession !== source.sourceSessionFile ||
			branchFocus(child) !== mission) return;
		child.appendCustomEntry(entryType, { ...binding, childSessionId, childSessionFile, progress });
		return true;
	};
}

const consumed = new WeakSet<object>();

export function consumeGoalCarry(event: SessionStartEvent, ctx: ExtensionContext) {
	if (event.reason !== "new" || !event.previousSessionFile) return;
	const sm = ctx.sessionManager;
	const entry = sm.getBranch().findLast(e => e.type === "custom" && e.customType === entryType);
	if (entry?.type !== "custom" || consumed.has(entry)) return;
	const data: unknown = entry.data;
	if (!Value.Check(Carry, data) || data.sourceSessionFile !== event.previousSessionFile ||
		data.sourceSessionFile !== sm.getHeader()?.parentSession || data.childSessionFile !== sm.getSessionFile() ||
		data.childSessionId !== sm.getSessionId() || data.sourceSessionId === data.childSessionId ||
		data.sourceSessionFile === data.childSessionFile || branchFocus(sm) !== data.mission) return;
	consumed.add(entry);
	return { id: data.mission, progress: data.progress };
}
