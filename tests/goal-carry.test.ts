import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { registerContinuation } from "../adapters/pi/support/continuation.ts";
import { consumeGoalCarry, probeGoalCarry, registerGoalCarry } from "../adapters/pi/support/goal-carry.ts";
import { CONTINUE_EVENT, isContinueControllerEvent } from "../contracts/continue-controller.ts";

const mission = "mission-carry";
const progress = { closed: 3, retries: 5 };
const sourceFile = "/sessions/source.jsonl";
const childFile = "/sessions/child.jsonl";
const focusType = "land-focus";
const work = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Previous work" }] } };
type Command = { handler(args: string, ctx: ExtensionCommandContext): Promise<void> };

function session(id: string, file: string, parentSession?: string) {
	const entries: unknown[] = [];
	return {
		getBranch: () => entries,
		getEntries: () => entries,
		getSessionId: () => id,
		getSessionFile: () => file,
		getHeader: () => ({ parentSession }),
		appendCustomEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
	};
}

type Options = {
	arm?: string | null;
	beforeResolve?: () => void;
	resolved?: string;
	seed?: string;
	shutdown?: "new" | "resume" | "fork";
	target?: string;
	childId?: string;
	parent?: string;
	start?: SessionStartEvent["reason"];
	previous?: string;
	beforeNative?: () => void;
	duringShutdown?: () => void;
	beforeStart?: () => void;
	veto?: boolean;
	fail?: boolean;
	aborted?: boolean;
	standalone?: boolean;
	noWork?: boolean;
};

function host(options: Options = {}) {
	const source = session("source", sourceFile);
	if (!options.noWork) source.getEntries().push(work);
	source.appendCustomEntry(focusType, { id: mission });
	const child = session(options.childId ?? "child", childFile, options.parent ?? sourceFile);
	const ui = { notify() {}, setEditorText(text: string) { editor = text; } };
	const sourceCtx = { sessionManager: source, hasUI: true, cwd: "/work", ui,
		isIdle: () => true, hasPendingMessages: () => false, newSession } as unknown as ExtensionCommandContext;
	const childCtx = { sessionManager: child, ui, sendUserMessage: async (text: string) => { sends.push(text); } } as unknown as ExtensionCommandContext;
	const events = new EventEmitter();
	let requestId: string | undefined;
	events.on(CONTINUE_EVENT, (event: unknown) => {
		if (isContinueControllerEvent(event) && event.kind === "lifecycle" && event.phase === "accepted") requestId = event.requestId;
	});
	const hooks = new EventEmitter();
	const commands = new Map<string, Command>();
	const sends: string[] = [];
	let editor = "";
	let armed = options.arm === null ? undefined : options.arm ?? mission;
	const pi = {
		events,
		on: hooks.on.bind(hooks),
		registerCommand: (name: string, command: Command) => commands.set(name, command),
		getThinkingLevel: () => "off",
		exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false }),
		appendEntry: source.appendCustomEntry,
	} as unknown as ExtensionAPI;
	registerContinuation(pi, {
		handoverTurn: async () => options.aborted ? { kind: "aborted" } : {
			kind: "done", reply: { text: "<handover>## Goal\nWork</handover>", stopReason: "stop", at: Date.now(), key: "test" },
		},
		mission: options.standalone ? undefined : {
			resolveFocus: () => { options.beforeResolve?.(); return { id: options.resolved ?? mission }; },
			seedFocus: (sm, focus) => { sm.appendCustomEntry(focusType, { id: options.seed ?? focus.id }); },
		},
	});
	const carry = registerGoalCarry(pi, () => {
		const prior = armed;
		armed = undefined;
		return prior ? { id: prior, progress } : undefined;
	});
	const consume = () => consumeGoalCarry({ type: "session_start", reason: options.start ?? "new",
		previousSessionFile: options.previous ?? sourceFile }, childCtx);
	const restored: Array<ReturnType<typeof consumeGoalCarry>> = [];
	async function newSession(replacement: Parameters<ExtensionCommandContext["newSession"]>[0]) {
		options.beforeNative?.();
		if (options.fail) throw new Error("native replacement failed before shutdown");
		if (options.veto) return { cancelled: true };
		hooks.emit("session_shutdown", { type: "session_shutdown", reason: options.shutdown ?? "new",
			targetSessionFile: options.target ?? childFile }, sourceCtx);
		options.duringShutdown?.();
		await replacement?.setup?.(child as unknown as Parameters<NonNullable<NonNullable<typeof replacement>["setup"]>>[0]);
		options.beforeStart?.();
		restored.push(consume());
		await replacement?.withSession?.(childCtx as unknown as Parameters<NonNullable<NonNullable<typeof replacement>["withSession"]>>[0]);
		return { cancelled: false };
	}
	hooks.emit("session_start", { type: "session_start", reason: "startup" }, sourceCtx);
	const run = async (args = "") => commands.get("continue")?.handler(args, sourceCtx);
	return {
		source, child, carry, consume, restored, sends, run, editor: () => editor, armed: () => armed,
		probeWrongRequest: () => probeGoalCarry(pi, { requestId: "unrelated", sourceSessionId: "source", sourceSessionFile: sourceFile }, mission),
		cancel: () => events.emit(CONTINUE_EVENT, { kind: "cancel", active: true, owner: "automatic", requestId,
			sourceSessionId: "source", reason: "disabled" }),
	};
}

for (const args of ["", "-e"]) {
	test(`a matching continuation ${args || "with kickoff"} transfers the arm once`, async () => {
		const h = host();
		await h.run(args);
		assert.deepEqual(h.restored, [{ id: mission, progress }]);
		assert.equal(h.armed(), undefined);
		assert.equal(h.consume(), undefined);
		assert.equal(h.sends.length, 1, "an active goal gets exactly one native kickoff, including -e");
		assert.equal(h.editor(), "");
		assert.equal(h.source.getEntries().length, 2, "carry must not append to the source");
	});
}

test("without an active goal -e still leaves a draft", async () => {
	const h = host({ arm: null });
	await h.run("-e");
	assert.equal(h.sends.length, 0);
	assert.ok(h.editor());
});

const rejected: Record<string, Options> = {
	"an unarmed source": { arm: null },
	"an arm with a mismatched source focus": { arm: "mission-other" },
	"an unrelated resolution": { resolved: "mission-other" },
	"missing matching child focus after seed": { seed: "mission-other" },
	"a fork shutdown": { shutdown: "fork" },
	"a resume shutdown": { shutdown: "resume" },
	"an unrelated new shutdown target": { target: "/sessions/other.jsonl" },
	"a child with the source ID": { childId: "source" },
	"a child with an unrelated parent": { parent: "/sessions/other.jsonl" },
	"a fork start": { start: "fork" },
	"a resume start": { start: "resume" },
	"an unrelated previous session": { previous: "/sessions/other.jsonl" },
	"a standalone continuation": { standalone: true },
};
for (const [label, opts] of Object.entries(rejected)) {
	test(`no carry on ${label}`, async () => {
		const h = host(opts);
		await h.run();
		assert.deepEqual(h.restored, [undefined]);
		assert.equal(h.armed(), undefined);
	});
}

for (const phase of ["beforeResolve", "beforeNative", "duringShutdown"] as const) {
	test(`explicit revoke during ${phase} cancels the exact claim`, async () => {
		const h = host({ [phase]: () => h.carry.revoke() });
		await h.run();
		assert.deepEqual(h.restored, [undefined]);
	});
}

for (const phase of ["beforeResolve", "beforeNative"] as const) {
	test(`source focus drift during ${phase} prevents carry`, async () => {
		const h = host({ [phase]: () => h.source.appendCustomEntry(focusType, { id: "mission-other" }) });
		await h.run();
		assert.deepEqual(h.restored, [undefined]);
	});
}

test("a different request cannot probe the accepted arm", async () => {
	const h = host({ beforeResolve: () => assert.equal(h.probeWrongRequest(), undefined) });
	await h.run();
	assert.deepEqual(h.restored, [{ id: mission, progress }]);
});

test("a matched cancellation after probe prevents the grant", async () => {
	const h = host({ beforeNative: () => h.cancel() });
	await h.run();
	assert.deepEqual(h.restored, [undefined]);
});

test("the child rechecks active branch focus when it consumes", async () => {
	const h = host({ beforeStart: () => h.child.appendCustomEntry(focusType, { id: "mission-other" }) });
	await h.run();
	assert.deepEqual(h.restored, [undefined]);
});

for (const mode of ["veto", "fail", "aborted", "noWork"] as const) {
	test(`${mode} leaves no arm for a retry`, async () => {
		const opts = { [mode]: true };
		const h = host(opts);
		if (mode === "fail") await assert.rejects(h.run(), /native replacement failed/);
		else await h.run();
		assert.deepEqual(h.restored, []);
		assert.equal(h.armed(), undefined);
		opts[mode] = false;
		if (mode === "noWork") h.source.getEntries().push(work);
		await h.run();
		assert.deepEqual(h.restored, [undefined]);
	});
}
