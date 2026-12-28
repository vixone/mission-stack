/**
 * continue
 *
 * `/continue [-e] [-r] [steering...]` (alias `/handover`): handover + fresh session in one command. Ask the agent for
 * a handover in ONE no-tool turn (cached transcript prefix, output tokens only), wrap it deterministically (opener +
 * body + repo facts), then open the new session with that handover as the first prompt. Optional mission hooks can
 * resolve focus, persist the handover, and seed the replacement session. The standalone registrar uses no mission
 * store.
 *
 * REUSE: a handover written in the last REUSE_MS (the run then stopped before the switch) seeds the new session
 * directly; `-r`/`--rewrite` or steering text writes a new one. While /continue runs it emits CONTINUE_EVENT so
 * context-budget does not compact (compaction aborts the handover turn), and it cancels Pi's own compaction except
 * overflow recovery.
 *
 * `-e` puts the first prompt in the editor instead of sending it. The new session gets the resolved focus
 * (`land-focus`), the model/thinking level (`next-carry`, restored by the new runtime's session_start), Ops Mode
 * (`ops-mode`) and Auto Handover (`auto-handover-state`). Busy requests wait for idle with a queued notification; one request owns the whole workflow,
 * including the wait and session replacement.
 */

import { randomUUID } from "node:crypto";
import { MISSION_CARRY, hashNonce, requestScope, receiptCapable, type KickoffBinding } from "./mission-carry.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";
import { probeGoalCarry } from "./goal-carry.ts";

import {
	CONTINUE_COMPACTION_SKIP,
	CONTINUE_EVENT,
	CONTINUE_PREFLIGHT_EVENT,
	CONTINUE_REQUEST_EVENT,
	isContinueControllerEvent,
	type ContinueCancelReason,
	type ContinueCompletion,
	type ContinueControllerEvent,
	type ContinueLifecycleEvent,
	type ContinueOutcome,
	type ContinuePreflightEvent,
	type ContinuePreflightOperation,
	type ContinueRequestEvent,
} from "../../../contracts/continue-controller.ts";

export { CONTINUE_EVENT } from "../../../contracts/continue-controller.ts";

const FOCUS_ENTRY_TYPE = "land-focus";
const CARRY_ENTRY_TYPE = "next-carry";
const OPS_ENTRY_TYPE = "ops-mode";
const AUTO_HANDOVER_ENTRY_TYPE = "auto-handover-state";
const START_TIMEOUT_MS = 20_000;
const MAX_DIRTY_LINES = 15;

export type Focus = { id: string; title?: string } | null;

export type NextArgs = { edit: boolean; rewrite: boolean; steer: string };

export type ContinueRequest =
	| { kind: "manual"; args: NextArgs }
	| { kind: "automatic"; requestId: string; sourceSessionId: string; args: NextArgs }
	| { kind: "invalid-automatic"; reason: string };

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseContinueRequest(raw: string): ContinueRequest {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	if (tokens[0] !== "--auto") return { kind: "manual", args: parseNextArgs(raw) };
	if (tokens.length !== 3 || !REQUEST_ID_RE.test(tokens[1]) || !tokens[2]) {
		return { kind: "invalid-automatic", reason: "Invalid internal automatic-continuation request." };
	}
	return {
		kind: "automatic",
		requestId: tokens[1],
		sourceSessionId: tokens[2],
		args: { edit: false, rewrite: true, steer: "" },
	};
}

export function parseNextArgs(raw: string): NextArgs {
	let edit = false;
	let rewrite = false;
	const rest: string[] = [];
	for (const tok of raw.trim().split(/\s+/).filter(Boolean)) {
		if (rest.length === 0 && (tok === "-e" || tok === "--edit")) edit = true;
		else if (rest.length === 0 && (tok === "-r" || tok === "--rewrite")) rewrite = true;
		else rest.push(tok);
	}
	return { edit, rewrite, steer: rest.join(" ") };
}

export function buildNextPrompt(steer: string): string {
	return [
		"/continue: write the handover a fresh session will start from. It replaces this whole conversation, so it must stand alone.",
		"",
		"Do not call tools. Reply with exactly one <handover>...</handover> block and nothing else.",
		"",
		"The first line inside the block must be exactly <mission>ID</mission> or <mission>none</mission>.",
		"- ID is the existing mission (mission-<id>) this work belongs to, only when you know it from this session.",
		"- Never invent an ID. Missions merely referenced, compared or used as prior art do not count.",
		"- If unsure or more than one fits, write <mission>none</mission>.",
		"",
		"Then, in this order, omit empty sections:",
		"## Goal - 1-2 lines. The outcome, not the activity.",
		"## State - done and verified; in flight; uncommitted edits by path.",
		"## Findings - decisions and facts learned, each with evidence (path:line, command, exact error).",
		"## Dead ends - what failed and why, so it is not retried.",
		"## Gotchas - env quirks the next session would waste turns rediscovering.",
		"## Next - numbered, ordered. Step 1 is concrete enough to start immediately.",
		"",
		"Rules:",
		"- Conclusions, not the journey. No transcripts, no file dumps, no recap of my prompts.",
		"- The next session already has the system prompt, AGENTS/CLAUDE files and skills. Do not repeat them.",
		"- Cite paths and line ranges instead of pasting code. Paste only exact strings that are hard to recover (errors, IDs, one-off commands).",
		"- Mark unverified claims as unverified.",
		"- Cut every line that does not change what the next session does. Aim for under 60 lines.",
		"- No opener line and no repo facts (cwd, branch, HEAD, dirty files). Both are added automatically.",
		...(steer ? ["", `Steering from the user (non-negotiable, trim elsewhere first): ${steer}`] : []),
	].join("\n");
}

export function extractHandover(text: string): string {
	const open = text.indexOf("<handover>");
	if (open === -1) return text.trim();
	const start = open + "<handover>".length;
	const close = text.indexOf("</handover>", start);
	return (close === -1 ? text.slice(start) : text.slice(start, close)).trim();
}

const MISSION_ID_RE = /^mission-[a-z0-9]+$/;
const MISSION_LINE_RE = /^\s*<\/?mission\b/i;

export type MissionMeta = { body: string; mission: string | null };

/**
 * Read the mission declaration from the FIRST line of the handover body only.
 * Strips that line. Malformed, `none`, or duplicated declarations yield null.
 * Bodies without a declaration (older handovers) pass through unchanged.
 */
export function parseMissionMeta(body: string): MissionMeta {
	const lines = body.split("\n");
	const firstIdx = lines.findIndex((l) => l.trim() !== "");
	if (firstIdx === -1 || !MISSION_LINE_RE.test(lines[firstIdx])) return { body, mission: null };
	const first = lines[firstIdx].trim();
	const rest = lines.slice(firstIdx + 1);
	const stripped = rest.join("\n").trim();
	if (rest.some((l) => MISSION_LINE_RE.test(l))) return { body: stripped, mission: null };
	const m = first.match(/^<mission>([^<>]*)<\/mission>$/);
	const value = m ? m[1].trim() : "";
	return { body: stripped, mission: MISSION_ID_RE.test(value) ? value : null };
}

/** Focus for an issue row; accept only the exact epic id. */
export function epicFocus(issue: { id?: unknown; issue_type?: unknown; title?: unknown } | null, id: string): Focus {
	if (!issue || issue.id !== id || issue.issue_type !== "epic") return null;
	const title = typeof issue.title === "string" && issue.title.trim() ? issue.title.trim() : undefined;
	return title ? { id, title } : { id };
}

export function composeHandover(opts: { body: string; focus: Focus; cwd: string; repoFacts: string }): string {
	const { body, focus, cwd, repoFacts } = opts;
	const opener = focus
		? `Resume ${focus.id}${focus.title ? ` (${focus.title})` : ""} in ${cwd}. Handover from the previous session:`
		: `Continue in ${cwd}. Handover from the previous session:`;
	return [
		opener,
		"",
		body,
		...(repoFacts ? ["", "## Repo (at handover)", repoFacts] : []),
		"",
		"Start with step 1 of Next. Read referenced files only when a step needs them.",
	].join("\n");
}

export function getFocus(entries: unknown[]): Focus {
	const e = entries
		.filter((x: any) => x?.type === "custom" && x?.customType === FOCUS_ENTRY_TYPE)
		.pop() as { data?: Focus } | undefined;
	return e?.data ?? null;
}

type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
// Record keys force this list to match pi's ThinkingLevel union.
const THINKING_LEVEL_SET: Record<ThinkingLevel, true> = {
	off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true,
};
const isThinkingLevel = (v: unknown): v is ThinkingLevel => typeof v === "string" && Object.hasOwn(THINKING_LEVEL_SET, v);

export type Carry = { model: { provider: string; id: string } | null; thinkingLevel: ThinkingLevel };

function latestCustom(entries: unknown[], customType: string): unknown {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | null;
		if (e?.type === "custom" && e.customType === customType) return e.data;
	}
	return undefined;
}

export function parseCarry(data: unknown): Carry | null {
	if (typeof data !== "object" || data === null) return null;
	const thinkingLevel = "thinkingLevel" in data ? data.thinkingLevel : undefined;
	if (!isThinkingLevel(thinkingLevel)) return null;
	const m = "model" in data ? data.model : null;
	if (m === null) return { model: null, thinkingLevel };
	if (typeof m !== "object" || !("provider" in m) || !("id" in m)) return null;
	if (typeof m.provider !== "string" || typeof m.id !== "string") return null;
	return { model: { provider: m.provider, id: m.id }, thinkingLevel };
}

export type OpsModeCarry = { enabled: true; lead?: true };

export function parseOpsModeCarry(data: unknown): OpsModeCarry | null {
	if (typeof data !== "object" || data === null) return null;
	if (!("enabled" in data) || data.enabled !== true) return null;
	return "lead" in data && data.lead === true ? { enabled: true, lead: true } : { enabled: true };
}

export function opsModeEnabled(entries: unknown[]): boolean {
	return parseOpsModeCarry(latestCustom(entries, OPS_ENTRY_TYPE)) !== null;
}

export type AutoHandoverState = { enabled: boolean } & ({ thresholdPercent: number } | { thresholdTokens: number });

export function parseAutoHandoverState(data: unknown): AutoHandoverState | null {
	if (typeof data !== "object" || data === null) return null;
	if (!("enabled" in data) || typeof data.enabled !== "boolean") return null;
	if ("thresholdTokens" in data) {
		const tokens = data.thresholdTokens;
		if ("thresholdPercent" in data || typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0) return null;
		return { enabled: data.enabled, thresholdTokens: tokens };
	}
	if (!("thresholdPercent" in data) || typeof data.thresholdPercent !== "number") return null;
	if (!Number.isInteger(data.thresholdPercent) || data.thresholdPercent < 50 || data.thresholdPercent > 90) return null;
	return { enabled: data.enabled, thresholdPercent: data.thresholdPercent };
}

type Exec = ExtensionAPI["exec"];

export async function gatherRepoFacts(exec: Exec, cwd: string): Promise<string> {
	const git = (args: string[]) => exec("git", ["-C", cwd, ...args], { timeout: 3000 }).catch(() => null);
	const [branch, head, status] = await Promise.all([
		git(["rev-parse", "--abbrev-ref", "HEAD"]),
		git(["log", "-1", "--oneline"]),
		git(["status", "--short"]),
	]);
	if (!branch || branch.code !== 0) return "";
	const lines = [`- branch: ${branch.stdout.trim()}`];
	if (head?.code === 0 && head.stdout.trim()) lines.push(`- HEAD: ${head.stdout.trim()}`);
	const dirty = status?.code === 0 ? status.stdout.split("\n").filter((l) => l.trim()) : [];
	if (dirty.length === 0) lines.push("- working tree clean");
	else {
		lines.push(`- dirty (${dirty.length}):`);
		for (const l of dirty.slice(0, MAX_DIRTY_LINES)) lines.push(`  ${l}`);
		if (dirty.length > MAX_DIRTY_LINES) lines.push(`  ... ${dirty.length - MAX_DIRTY_LINES} more`);
	}
	return lines.join("\n");
}

export type Reply = { text: string; stopReason?: string; key: string; at: number };

const LEAN_PROMPT_RE = /^\/continue: write the handover/;
/** A handover this recent is reused by the next /continue instead of written again. */
export const REUSE_MS = 15 * 60_000;
const NOTED_ENTRY_TYPE = "continue-noted";

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	return (Array.isArray(content) ? content : []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
}

const isUser = (e: any) => e?.type === "message" && e.message?.role === "user";

/**
 * The final reply to the prompt at entries[i]: the last assistant message before the next user message. A turn
 * that a later prompt started (a teammate message, an operator line) is never read as the handover.
 */
function replyAt(entries: unknown[], i: number): Reply | null {
	let reply: Reply | null = null;
	for (let j = i + 1; j < entries.length; j++) {
		const e = entries[j] as any;
		if (isUser(e)) break;
		if (e?.type !== "message" || e.message?.role !== "assistant") continue;
		const at = Date.parse(e.timestamp ?? "");
		reply = { text: messageText(e.message.content), stopReason: e.message.stopReason, key: String(e.id ?? e.timestamp ?? j), at };
	}
	return reply;
}

/** The reply to the latest prompt that matches re, or null when there is no such prompt. */
function replyToLatest(entries: unknown[], re: RegExp): Reply | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as any;
		if (isUser(e) && re.test(messageText(e.message.content))) return replyAt(entries, i);
	}
	return null;
}

const usable = (r: Reply | null): r is Reply => r !== null && r.stopReason === "stop" && r.text.trim() !== "";

export type RecentHandover = { reply: Reply; laterPrompts: number };

/**
 * The newest complete `<handover>` reply in this conversation written within maxAgeMs. laterPrompts counts the user
 * messages after it, which it does not cover. Pure.
 */
export function findRecentHandover(entries: unknown[], now: number, maxAgeMs: number = REUSE_MS): RecentHandover | null {
	let laterPrompts = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as any;
		if (!isUser(e)) continue;
		const text = messageText(e.message.content);
		if (LEAN_PROMPT_RE.test(text)) {
			const reply = replyAt(entries, i);
			const fresh = usable(reply) && Number.isFinite(reply.at) && now - reply.at <= maxAgeMs && now >= reply.at;
			if (fresh && reply.text.includes("<handover>")) return { reply, laterPrompts };
		}
		laterPrompts++;
	}
	return null;
}

function hasWork(entries: unknown[]): boolean {
	return entries.some((e: any) => e?.type === "message" && e.message?.role === "assistant");
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type HandoverTurnResult =
	| { kind: "never" }
	| { kind: "aborted" }
	| { kind: "done"; reply: Reply };

export type ContinueMissionHooks = {
	resolveFocus?: (input: {
		ctx: ExtensionCommandContext;
		entries: unknown[];
		declaredMission: string | null;
	}) => Focus | Promise<Focus>;
	noteHandover?: (input: {
		ctx: ExtensionCommandContext;
		focus: Exclude<Focus, null>;
		handover: string;
		reply: Reply;
		entries: unknown[];
	}) => void | Promise<void>;
	seedFocus?: (sessionManager: { appendCustomEntry(customType: string, data: unknown): unknown }, focus: Exclude<Focus, null>) => void;
};

export type ContinueRegistrationOptions = {
	preflight?: "none" | "required";
	targetSeat?: string;
	handoverTurn?: (ctx: ExtensionCommandContext, prompt: string) => Promise<HandoverTurnResult>;
	mission?: ContinueMissionHooks;
};

type UserMessageContent = Exclude<Parameters<ExtensionAPI["sendUserMessage"]>[0], string>;
type DeferredInput = { text: string; images: NonNullable<InputEvent["images"]> };

type ActiveRequestBase = {
	requestId: string;
	sourceSessionId: string;
	operation: ContinuePreflightOperation;
	targetSeat?: string;
	expectedActivityAt?: string;
	preflightFingerprint?: string;
};

type GuardedRequestState = {
	cancellation?: ContinueCancelReason;
	deferredInput: DeferredInput[];
	replacementOccurred: boolean;
};

type AutomaticRequest = ActiveRequestBase & GuardedRequestState & { owner: "automatic" };
type RigRequest = ActiveRequestBase & GuardedRequestState & { owner: "rig" };
type GuardedRequest = AutomaticRequest | RigRequest;
type ActiveRequest = (ActiveRequestBase & { owner: "manual" }) | GuardedRequest;

function isGuardedRequest(request: ActiveRequest): request is GuardedRequest {
	return request.owner !== "manual";
}

function messageWithDeferredInput(request: GuardedRequest, firstText?: string): UserMessageContent {
	const content: UserMessageContent = [];
	if (firstText) content.push({ type: "text", text: firstText });
	for (const input of request.deferredInput) {
		content.push({ type: "text", text: input.text });
		content.push(...input.images);
	}
	return content;
}

function currentSessionId(ctx: ExtensionContext): string | undefined {
	try {
		const id = ctx.sessionManager.getSessionId();
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

function currentSessionFile(ctx: ExtensionContext): string | undefined {
	try {
		const file = ctx.sessionManager.getSessionFile();
		return typeof file === "string" && file.length > 0 ? file : undefined;
	} catch {
		return undefined;
	}
}

function isPreflightResponse(value: unknown): value is Awaited<ContinuePreflightEvent["responses"][number]> {
	if (typeof value !== "object" || value === null || !("kind" in value)) return false;
	if (value.kind === "allow") {
		return "stateFingerprint" in value && typeof value.stateFingerprint === "string";
	}
	return value.kind === "deny" && "reason" in value && typeof value.reason === "string";
}

export function registerContinuation(pi: ExtensionAPI, options: ContinueRegistrationOptions = {}): void {
	let active: ActiveRequest | null = null;
	let retired = false;
	let promptDepth = 0;
	let questionDepth = 0;
	let pending: { prompt: string; started: boolean; settle: (aborted: boolean) => void } | null = null;
	const terminalRequests = new Set<string>();
	const automaticPreflight = process.env.PI_AUTO_HANDOVER_REQUIRE_PREFLIGHT;
	const requiresPreflight = (request: ActiveRequest) => options.preflight === "required"
		|| (request.owner === "automatic" && automaticPreflight !== undefined && automaticPreflight !== "0");

	const emitLifecycle = (
		request: ActiveRequest,
		phase: ContinueLifecycleEvent["phase"],
		isActive: boolean,
		outcome?: ContinueOutcome,
		detail?: string,
	) => {
		if (retired) return;
		const event: ContinueControllerEvent = {
			kind: "lifecycle",
			active: isActive,
			owner: request.owner,
			requestId: request.requestId,
			sourceSessionId: request.sourceSessionId,
			phase,
			...(outcome ? { outcome } : {}),
			...(outcome === "cancelled" && request.owner === "automatic" && request.cancellation
				? { cancellation: { reason: request.cancellation, willReplay: request.deferredInput.length > 0 } } : {}),
			...(detail ? { detail } : {}),
		};
		if (!isActive) terminalRequests.add(request.requestId);
		pi.events.emit(CONTINUE_EVENT, event);
	};

	const pauseRequest = (request: ActiveRequest, ctx: ExtensionContext, outcome: ContinueOutcome, detail: string) => {
		emitLifecycle(request, "paused", false, outcome, detail);
		if (ctx.hasUI) ctx.ui.notify(detail, outcome === "busy" || outcome === "no-work" ? "warning" : "error");
	};

	const stayed = (
		request: ActiveRequest,
		outcome: Exclude<ContinueOutcome, "completed">,
		detail?: string,
	): ContinueCompletion => ({
		kind: "stayed",
		requestId: request.requestId,
		sourceSessionId: request.sourceSessionId,
		outcome,
		...(detail ? { detail } : {}),
	});

	const validateAutomatic = (request: AutomaticRequest, ctx: ExtensionContext): string | undefined => {
		if (request.cancellation) return `Automatic continuation was cancelled (${request.cancellation}).`;
		if (request.deferredInput.length > 0) return "Operator input was deferred during automatic continuation.";
		const sourceSessionId = currentSessionId(ctx);
		if (!sourceSessionId) return "Pi did not expose the current session id.";
		if (sourceSessionId !== request.sourceSessionId) return "The automatic request belongs to a different source session.";
		let idle: boolean;
		let pendingMessages: boolean;
		try {
			idle = ctx.isIdle();
			pendingMessages = ctx.hasPendingMessages();
		} catch {
			return "Pi did not expose all required automatic-continuation safety state.";
		}
		if (typeof idle !== "boolean" || typeof pendingMessages !== "boolean") {
			return "Pi returned unknown automatic-continuation safety state.";
		}
		if (!idle) return "Pi is not safely idle.";
		if (pendingMessages) return "Pending input appeared before automatic continuation.";
		const validation: ContinueControllerEvent = {
			kind: "validation",
			active: true,
			owner: "automatic",
			requestId: request.requestId,
			sourceSessionId: request.sourceSessionId,
			responses: [],
		};
		pi.events.emit(CONTINUE_EVENT, validation);
		if (validation.responses.length !== 1) {
			return validation.responses.length === 0
				? "The current automatic attempt was not recognized by the auto controller."
				: "More than one auto controller claimed the automatic attempt.";
		}
		const response = validation.responses[0];
		return response.kind === "valid" ? undefined : response.reason;
	};

	const validateRig = (request: RigRequest, ctx: ExtensionContext): string | undefined => {
		if (request.deferredInput.length > 0) return "Operator input was deferred during normal continuation.";
		const sourceSessionId = currentSessionId(ctx);
		if (!sourceSessionId) return "Pi did not expose the current session id.";
		if (sourceSessionId !== request.sourceSessionId) return "The normal continuation request belongs to a different source session.";
		if (options.targetSeat && request.targetSeat !== options.targetSeat) return "The normal continuation request belongs to a different target seat.";
		let idle: boolean;
		let pendingMessages: boolean;
		let editor: string;
		try {
			idle = ctx.isIdle();
			pendingMessages = ctx.hasPendingMessages();
			editor = ctx.ui.getEditorText();
		} catch {
			return "Pi did not expose all required normal-continuation safety state.";
		}
		if (typeof idle !== "boolean" || typeof pendingMessages !== "boolean" || typeof editor !== "string") {
			return "Pi returned unknown normal-continuation safety state.";
		}
		if (!idle) return "Pi is not safely idle.";
		if (pendingMessages) return "Pending input appeared before normal continuation.";
		if (promptDepth > 0 || questionDepth > 0) return "A prompt or user question is open.";
		if (editor.length > 0) return "The editor contains an unsent draft.";
		return undefined;
	};

	const guardedGate = (request: ActiveRequest, ctx: ExtensionContext, stage: string): boolean => {
		if (!isGuardedRequest(request)) return true;
		const reason = request.owner === "automatic" ? validateAutomatic(request, ctx) : validateRig(request, ctx);
		if (!reason) return true;
		pauseRequest(request, ctx, reason.includes("cancelled") ? "cancelled" : "unsafe", `/continue: ${stage}: ${reason} Staying in this session.`);
		return false;
	};

	const runPreflight = async (
		request: ActiveRequest,
		ctx: ExtensionCommandContext,
		phase: "initial" | "final",
	): Promise<string | undefined> => {
		if (!requiresPreflight(request)) return undefined;
		const targetSessionId = currentSessionId(ctx);
		if (!targetSessionId || targetSessionId !== request.sourceSessionId) {
			return "Continuation preflight could not retain the source session.";
		}
		const event: ContinuePreflightEvent = {
			kind: "preflight",
			operation: request.operation,
			phase,
			requestId: request.requestId,
			sourceSessionId: request.sourceSessionId,
			targetSessionId,
			...(request.targetSeat ? { targetSeat: request.targetSeat } : {}),
			...(request.expectedActivityAt ? { expectedActivityAt: request.expectedActivityAt } : {}),
			...(request.preflightFingerprint ? { initialFingerprint: request.preflightFingerprint } : {}),
			responses: [],
		};
		pi.events.emit(CONTINUE_PREFLIGHT_EVENT, event);
		if (event.responses.length !== 1) {
			return event.responses.length === 0
				? "Continuation preflight is required, but no adapter responded."
				: "Continuation preflight is ambiguous because more than one adapter responded.";
		}
		let response: unknown;
		try {
			response = await event.responses[0];
		} catch (error) {
			return `Continuation preflight failed: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (!isPreflightResponse(response)) return "Continuation preflight returned an invalid response.";
		if (response.kind === "deny") return response.reason;
		if (!response.stateFingerprint) return "Continuation preflight returned an empty state fingerprint.";
		if (phase === "initial") {
			request.preflightFingerprint = response.stateFingerprint;
			return undefined;
		}
		if (!request.preflightFingerprint || response.stateFingerprint !== request.preflightFingerprint) {
			return "Continuation preflight state changed before replacement.";
		}
		return undefined;
	};

	pi.events.on(CONTINUE_EVENT, (value) => {
		if (!active || active.owner !== "automatic" || !isContinueControllerEvent(value) || value.kind !== "cancel") return;
		if (value.requestId !== active.requestId || value.sourceSessionId !== active.sourceSessionId) return;
		active.cancellation = value.reason;
	});

	pi.on("input", (event) => {
		const request = active;
		if (!request || !isGuardedRequest(request)) return { action: "continue" };
		if (event.source === "extension" && pending && !pending.started && event.text === pending.prompt) {
			return { action: "continue" };
		}
		request.deferredInput.push({ text: event.text, images: [...(event.images ?? [])] });
		return { action: "handled" };
	});

	pi.on("ui_prompt_start", () => { promptDepth++; });
	pi.on("ui_prompt_end", () => { promptDepth = Math.max(0, promptDepth - 1); });
	pi.on("tool_execution_start", (event) => {
		if (event.toolName === "ask_user_question") questionDepth++;
	});
	pi.on("tool_execution_end", (event) => {
		if (event.toolName === "ask_user_question") questionDepth = Math.max(0, questionDepth - 1);
	});
	pi.on("session_shutdown", () => { retired = true; });
	pi.on("agent_start", () => {
		if (pending) pending.started = true;
	});
	pi.on("agent_settled", (event) => {
		const current = pending;
		if (!current || !current.started) return;
		pending = null;
		current.settle(event.aborted);
	});
	pi.on("session_before_compact", event => {
		if (!active || event.reason === "overflow") return;
		// Pi reports both this veto and Escape as aborted, even to extensions
		// whose before_compact handler was skipped because of our veto.
		pi.events.emit(CONTINUE_COMPACTION_SKIP, event.signal);
		return { cancel: true };
	});

	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "new") return;
		const carry = parseCarry(latestCustom(ctx.sessionManager.getEntries(), CARRY_ENTRY_TYPE));
		if (!carry) return;
		const warn = (msg: string) => {
			if (ctx.hasUI) ctx.ui.notify(msg, "warning");
		};
		const want = carry.model;
		if (want && (ctx.model?.provider !== want.provider || ctx.model?.id !== want.id)) {
			const model = ctx.modelRegistry.find(want.provider, want.id);
			const label = `${want.provider}/${want.id}`;
			if (!model) warn(`/continue: model ${label} not found; using the default.`);
			else if (!(await pi.setModel(model))) warn(`/continue: no auth for ${label}; using the default.`);
		}
		pi.setThinkingLevel(carry.thinkingLevel);
	});

	const carryOf = (ctx: ExtensionCommandContext): Carry => ({
		model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null,
		thinkingLevel: pi.getThinkingLevel(),
	});

	const runTurn = async (ctx: ExtensionCommandContext, prompt: string): Promise<"never" | "aborted" | "done"> => {
		const run = { prompt, started: false, settle: (_aborted: boolean) => {} };
		const settled = new Promise<boolean>((settle) => {
			run.settle = settle;
		});
		pending = run;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const startTimer = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), START_TIMEOUT_MS);
		});
		pi.sendUserMessage(prompt);
		const first = await Promise.race([settled, startTimer]);
		clearTimeout(timer);
		if (first === "timeout" && !run.started) {
			pending = null;
			return "never";
		}
		const aborted = first === "timeout" ? await settled : first;
		await delay(0);
		await ctx.waitForIdle();
		return aborted ? "aborted" : "done";
	};

	const finishLean = async (
		ctx: ExtensionCommandContext,
		args: NextArgs,
		reply: Reply,
		request: ActiveRequest,
	): Promise<ContinueCompletion> => {
		const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
			if (ctx.hasUI) ctx.ui.notify(msg, level);
		};
		emitLifecycle(request, "composing", true);
		const entries = ctx.sessionManager.getBranch();
		const cwd = ctx.cwd;
		const parentSession = ctx.sessionManager.getSessionFile();
		const meta = parseMissionMeta(extractHandover(reply.text));
		const resolved = options.mission?.resolveFocus
			? await options.mission.resolveFocus({ ctx, entries, declaredMission: meta.mission })
			: null;
		const repoFacts = await gatherRepoFacts(pi.exec.bind(pi), cwd);
		if (!guardedGate(request, ctx, "source or safety state changed while composing the handover")) {
			return stayed(request, "unsafe", "Source or safety state changed while composing the handover.");
		}
		const handover = composeHandover({ body: meta.body, focus: resolved, cwd, repoFacts });

		const noted = latestCustom(entries, NOTED_ENTRY_TYPE) as { key?: unknown } | undefined;
		if (resolved && options.mission?.noteHandover && noted?.key !== reply.key) {
			try {
				await options.mission.noteHandover({ ctx, focus: resolved, handover, reply, entries });
				pi.appendEntry(NOTED_ENTRY_TYPE, { key: reply.key });
			} catch {
				notify(`/continue: mission note on ${resolved.id} failed; continuing anyway.`, "warning");
			}
		}
		if (!guardedGate(request, ctx, "source or safety state changed after repository or mission-note work")) {
			return stayed(request, "unsafe", "Source or safety state changed after repository or mission-note work.");
		}

		const latestEntries = ctx.sessionManager.getBranch();
		const carry = carryOf(ctx);
		const ops = parseOpsModeCarry(latestCustom(latestEntries, OPS_ENTRY_TYPE));
		const autoHandover = parseAutoHandoverState(latestCustom(latestEntries, AUTO_HANDOVER_ENTRY_TYPE));
		if (!guardedGate(request, ctx, "source or safety state changed before session replacement")) {
			return stayed(request, "unsafe", "Source or safety state changed before session replacement.");
		}
		const preflightReason = await runPreflight(request, ctx, "final");
		if (preflightReason) {
			const detail = `/continue: final preflight denied replacement: ${preflightReason} Staying in this session.`;
			pauseRequest(request, ctx, "unsafe", detail);
			return stayed(request, "unsafe", detail);
		}
		if (requiresPreflight(request) && !guardedGate(request, ctx, "source or safety state changed during final preflight")) {
			return stayed(request, "unsafe", "Final preflight no longer applies.");
		}
		emitLifecycle(request, "replacing", true);
		let replacementSessionId: string | undefined;
		let replacementSessionFile: string | undefined;
		const source = { requestId: request.requestId, sourceSessionId: request.sourceSessionId, sourceSessionFile: parentSession ?? "" };
		const takeScope = parentSession && resolved && request.owner !== "rig" ? requestScope(pi, source, resolved.id) : undefined;
		const carryMission = parentSession && resolved && options.mission?.seedFocus ? resolved.id : undefined;
		const seedGoal = carryMission ? probeGoalCarry(pi, source, carryMission) : undefined;
		let goalTransferred = false;
		let binding: (KickoffBinding & { receiptNonce: string }) | undefined;
		let rearmCommand: string | undefined;
		let delivery: "sent" | "editor" | undefined;
		const result = await ctx.newSession({
			parentSession,
			setup: async (sm) => {
				if (resolved) options.mission?.seedFocus?.(sm, resolved);
				const transfer = takeScope?.(() => sm.getSessionFile());
				if (transfer && sm.getHeader()?.parentSession === parentSession && transfer.file !== parentSession &&
					sm.getSessionId() !== source.sourceSessionId) {
					const { scope, file } = transfer;
					const identity = { ...source, childSessionId: sm.getSessionId(), childSessionFile: file };
					binding = { ...identity, receiptNonce: randomUUID() };
					rearmCommand = "/auto mission " + scope.selected.join(" ");
					sm.appendCustomEntry(MISSION_CARRY, { ...identity, receiptHash: hashNonce(binding.receiptNonce), scope, editorOnly: args.edit });
				}
				sm.appendCustomEntry(CARRY_ENTRY_TYPE, carry);
				if (autoHandover) sm.appendCustomEntry(AUTO_HANDOVER_ENTRY_TYPE, autoHandover);
				if (ops) sm.appendCustomEntry(OPS_ENTRY_TYPE, ops);
				goalTransferred = seedGoal?.(sm) === true;
			},
			withSession: async (next) => {
				replacementSessionId = currentSessionId(next);
				replacementSessionFile = currentSessionFile(next);
				if (args.edit && !goalTransferred) {
					next.ui.setEditorText(handover);
					next.ui.notify("Handover loaded in editor. Submit when ready." + (rearmCommand ? " Mission scope is paused. Rearm explicitly with " + rearmCommand : ""), "info");
					delivery = "editor";
					return;
				}
				const kickoff = isGuardedRequest(request) && request.deferredInput.length > 0
					? messageWithDeferredInput(request, handover)
					: handover;
				const recoverDelivery = (error: unknown) => {
					const recoveryText = typeof kickoff === "string"
						? kickoff
						: kickoff.filter((part) => part.type === "text").map((part) => part.text).join("\n\n");
					next.ui.setEditorText(recoveryText);
					next.ui.notify(`/continue: auto-send failed (${error instanceof Error ? error.message : error}). Handover is in the editor.`, "error");
				};
				try {
					// Pi may keep this promise pending through the replacement model turn. Calling it without a
					// synchronous throw is the delivery boundary; a later rejection still restores the editor.
					const provenTarget = binding && binding.childSessionId === replacementSessionId &&
						binding.childSessionFile === replacementSessionFile && typeof kickoff === "string";
					const useReceipt = binding && provenTarget && receiptCapable(next);
					if (binding && !useReceipt) next.ui.notify("Auto mission scope retained but paused: no per-call kickoff proof. To rearm, run " + rearmCommand, "warning");
					// A session_start handler can start a turn before this callback sends the handover.
					const deliveryResult = binding && useReceipt && typeof kickoff === "string"
						? next.sendUserMessageWithReceipt(kickoff, binding)
						: next.sendUserMessage(kickoff, { deliverAs: "followUp" });
					delivery = "sent";
					if (useReceipt) {
						// A rejected receipt may follow a delivered kickoff. Never replay it
						// or overwrite whatever the operator is editing now.
						void deliveryResult.catch(() => {
							if (currentSessionId(next) === replacementSessionId)
								next.ui.notify("No kickoff receipt. Auto mission remains paused; check the child before explicitly rearming.", "warning");
						});
					} else void deliveryResult.catch(recoverDelivery);
				} catch (error) {
					if (binding && receiptCapable(next)) {
						next.ui.notify("Kickoff delivery is unknown. Auto mission remains paused; no retry was sent.", "warning");
						return;
					}
					recoverDelivery(error);
					delivery = "editor";
				}
			},
		});
		if (result.cancelled) {
			const detail = "Session replacement was cancelled.";
			notify("New session cancelled. Handover is the last message above.", "warning");
			emitLifecycle(request, "paused", false, "replacement-cancelled", detail);
			return stayed(request, "replacement-cancelled", detail);
		}
		if (isGuardedRequest(request)) request.replacementOccurred = true;
		if (!replacementSessionId || replacementSessionId === request.sourceSessionId
			|| !replacementSessionFile || replacementSessionFile === parentSession || !delivery) {
			return {
				kind: "unknown",
				requestId: request.requestId,
				sourceSessionId: request.sourceSessionId,
				reason: "replacement-unproven",
				detail: "Session teardown began, but the replacement callback did not provide replacement proof.",
			};
		}
		return {
			kind: "replaced",
			requestId: request.requestId,
			sourceSessionId: request.sourceSessionId,
			oldSessionId: request.sourceSessionId,
			replacementSessionId,
			replacementSessionFile,
			delivery,
		};
	};

	const runLeanHandover = async (
		ctx: ExtensionCommandContext,
		args: NextArgs,
		request: ActiveRequest,
	): Promise<ContinueCompletion> => {
		const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
			if (ctx.hasUI) ctx.ui.notify(msg, level);
		};
		emitLifecycle(request, "handover", true);
		notify("Writing handover...");
		const prompt = buildNextPrompt(args.steer);
		const injected = options.handoverTurn ? await options.handoverTurn(ctx, prompt) : undefined;
		const turn = injected?.kind ?? await runTurn(ctx, prompt);
		if (turn === "never") {
			notify("/continue: handover turn never started (model/auth?).", "error");
			emitLifecycle(request, "paused", false, "never-started");
			return stayed(request, "never-started");
		}
		if (turn === "aborted") {
			notify("/continue cancelled. Run /continue again to reuse a finished handover.", "warning");
			emitLifecycle(request, "paused", false, "aborted");
			return stayed(request, "aborted");
		}
		if (!guardedGate(request, ctx, "continuation was cancelled after the handover turn")) {
			return stayed(request, "cancelled", "Continuation was cancelled after the handover turn.");
		}
		const last = injected?.kind === "done" ? injected.reply : replyToLatest(ctx.sessionManager.getBranch(), LEAN_PROMPT_RE);
		if (!usable(last)) {
			notify("/continue: no handover text produced. Staying in this session.", "error");
			emitLifecycle(request, "paused", false, "empty-handover");
			return stayed(request, "empty-handover");
		}
		return finishLean(ctx, args, last, request);
	};

	const execute = async (
		request: ActiveRequest,
		args: NextArgs,
		ctx: ExtensionCommandContext,
	): Promise<ContinueCompletion> => {
		active = request;
		emitLifecycle(request, "accepted", true);
		try {
			if (request.owner === "manual" && !ctx.isIdle()) {
				emitLifecycle(request, "waiting", true);
				if (ctx.hasUI) ctx.ui.notify("/continue queued. Waiting for the current work to finish.", "info");
				await ctx.waitForIdle();
			}
			if (!guardedGate(request, ctx, "request became unsafe before handover entry")) {
				return stayed(request, "stale-request", "The request became unsafe before handover entry.");
			}
			const preflightReason = await runPreflight(request, ctx, "initial");
			if (preflightReason) {
				const detail = `/continue: initial preflight denied continuation: ${preflightReason} Staying in this session.`;
				pauseRequest(request, ctx, "unsafe", detail);
				return stayed(request, "unsafe", detail);
			}
			if (requiresPreflight(request) && !guardedGate(request, ctx, "source or safety state changed during initial preflight")) {
				return stayed(request, "unsafe", "Initial preflight no longer applies.");
			}
			if (!hasWork(ctx.sessionManager.getBranch())) {
				if (isGuardedRequest(request)) pauseRequest(request, ctx, "no-work", "Nothing to hand over yet.");
				else if (ctx.hasUI) ctx.ui.notify("Nothing to hand over yet.", "warning");
				return stayed(request, "no-work", "Nothing to hand over yet.");
			}
			const recent = args.rewrite || args.steer ? null : findRecentHandover(ctx.sessionManager.getBranch(), Date.now());
			if (recent) {
				const at = new Date(recent.reply.at).toISOString().slice(11, 16);
				const later = recent.laterPrompts > 0 ? `; ${recent.laterPrompts} later message(s) are not in it` : "";
				if (ctx.hasUI) ctx.ui.notify(`/continue: reusing the handover written at ${at}Z${later}. /continue -r writes a new one.`, "info");
				return await finishLean(ctx, args, recent.reply, request);
			}
			return await runLeanHandover(ctx, args, request);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (retired) {
				if (request.owner !== "rig") throw error;
				return {
					kind: "unknown",
					requestId: request.requestId,
					sourceSessionId: request.sourceSessionId,
					reason: "replacement-unproven",
					detail: `Session teardown began without replacement proof: ${message}`,
				};
			}
			if (request.owner === "manual") throw error;
			if (ctx.hasUI) ctx.ui.notify(`/continue failed: ${message}. Staying in this session because replacement did not start.`, "error");
			emitLifecycle(request, "paused", false, "replacement-failed", message);
			return stayed(request, "replacement-failed", message);
		} finally {
			if (active?.requestId === request.requestId) active = null;
			if (isGuardedRequest(request) && !request.replacementOccurred && !retired && request.deferredInput.length > 0) {
				const replay = messageWithDeferredInput(request);
				request.deferredInput.length = 0;
				if (replay.length > 0) pi.sendUserMessage(replay);
			}
			if (!retired && !terminalRequests.has(request.requestId)) emitLifecycle(request, "completed", false);
			terminalRequests.delete(request.requestId);
		}
	};

	const handler = async (rawArgs: string, ctx: ExtensionCommandContext) => {
		const parsed = parseContinueRequest(rawArgs);
		if (parsed.kind === "invalid-automatic") {
			if (ctx.hasUI) ctx.ui.notify(`/continue: ${parsed.reason}`, "error");
			return;
		}
		const sourceSessionId = currentSessionId(ctx) ?? "unknown";
		const request: ActiveRequest = parsed.kind === "automatic"
			? {
				owner: "automatic",
				operation: "automatic-continue",
				requestId: parsed.requestId,
				sourceSessionId: parsed.sourceSessionId,
				targetSeat: options.targetSeat,
				deferredInput: [],
				replacementOccurred: false,
			}
			: {
				owner: "manual",
				operation: "manual-continue",
				requestId: randomUUID(),
				sourceSessionId,
				targetSeat: options.targetSeat,
			};
		if (active) {
			if (request.owner === "automatic") {
				pauseRequest(request, ctx, "busy", "/continue already queued or running. Automatic continuation was not queued.");
				terminalRequests.delete(request.requestId);
			} else if (ctx.hasUI) ctx.ui.notify("/continue already queued or running.", "warning");
			return;
		}
		if (request.owner === "automatic") {
			const reason = validateAutomatic(request, ctx);
			if (reason) {
				pauseRequest(request, ctx, "stale-request", `/continue: ${reason} Staying in this session.`);
				terminalRequests.delete(request.requestId);
				return;
			}
		}
		await execute(request, parsed.args, ctx);
	};

	pi.events.on(CONTINUE_REQUEST_EVENT, (value) => {
		const event = value as ContinueRequestEvent;
		if (!event || event.kind !== "request" || event.owner !== "rig") return;
		if (active) {
			event.responses.push({
				kind: "rejected",
				requestId: event.requestId,
				sourceSessionId: event.sourceSessionId,
				outcome: "busy",
				reason: "A continuation request is already queued or running.",
			});
			return;
		}
		const request: RigRequest = {
			owner: "rig",
			operation: event.operation,
			requestId: event.requestId,
			sourceSessionId: event.sourceSessionId,
			targetSeat: event.targetSeat,
			expectedActivityAt: event.expectedActivityAt,
			deferredInput: [],
			replacementOccurred: false,
		};
		if (!REQUEST_ID_RE.test(request.requestId)) {
			event.responses.push({
				kind: "rejected", requestId: request.requestId, sourceSessionId: request.sourceSessionId,
				outcome: "stale-request", reason: "The normal continuation request id is invalid.",
			});
			return;
		}
		const reason = validateRig(request, event.context);
		if (reason) {
			event.responses.push({
				kind: "rejected", requestId: request.requestId, sourceSessionId: request.sourceSessionId,
				outcome: "stale-request", reason,
			});
			return;
		}
		const activation = Promise.withResolvers<"owned" | "busy">();
		let activated = false;
		const completion = activation.promise.then((ownership) => ownership === "owned"
			? execute(request, { edit: false, rewrite: true, steer: "" }, event.context)
			: stayed(request, "busy", "A continuation request is already queued or running."));
		event.responses.push({
			kind: "accepted",
			requestId: request.requestId,
			sourceSessionId: request.sourceSessionId,
			activate: () => {
				if (activated) return;
				activated = true;
				if (active) {
					activation.resolve("busy");
					return;
				}
				// Reserve only after the caller has selected a single controller, before any await.
				active = request;
				activation.resolve("owned");
			},
			completion,
		});
	});

	const description = "Handover + fresh session. The mission-aware wrapper notes focused missions. -r/--rewrite ignores a handover written in the last 15 min; -e opens it in the editor. Queues when busy. /continue [-e] [-r] [steering]";
	pi.registerCommand("continue", { description, handler });
	pi.registerCommand("handover", { description: "Alias of /continue", handler });
}
