import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	buildNextPrompt,
	composeHandover,
	extractHandover,
	parseCarry,
	epicFocus,
	parseMissionMeta,
	parseNextArgs,
	parseContinueRequest,
	registerNext,
	findRecentHandover,
	CONTINUE_EVENT,
} from "../adapters/pi/extensions/mission-stack/next.ts";
import { CONTINUE_COMPACTION_SKIP } from "../contracts/continue-controller.ts";
import { parseResumeIntent } from "../adapters/pi/extensions/mission-stack/mission-resume.ts";

// Writes go to the mx CLI; pin its name so exec assertions are stable.
process.env.MX_BIN = "mx";

test("parseNextArgs reads leading edit/rewrite flags and keeps steering", () => {
	assert.deepEqual(parseNextArgs(""), { edit: false, rewrite: false, steer: "" });
	assert.deepEqual(parseNextArgs("-e only auth"), { edit: true, rewrite: false, steer: "only auth" });
	assert.deepEqual(parseNextArgs("-e -r both"), { edit: true, rewrite: true, steer: "both" });
	assert.deepEqual(parseNextArgs("--rewrite"), { edit: false, rewrite: true, steer: "" });
	assert.deepEqual(parseNextArgs("keep -e literal"), { edit: false, rewrite: false, steer: "keep -e literal" });
	// -f is gone: /land is the capture path, so it is steering text now.
	assert.deepEqual(parseNextArgs("-f only auth"), { edit: false, rewrite: false, steer: "-f only auth" });
});

const AUTO_REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const AUTO_SOURCE_ID = "source-session";
const autoArgs = `--auto ${AUTO_REQUEST_ID} ${AUTO_SOURCE_ID}`;

test("parseContinueRequest strips valid automatic metadata and rejects malformed requests", () => {
	assert.deepEqual(parseContinueRequest(autoArgs), {
		kind: "automatic",
		requestId: AUTO_REQUEST_ID,
		sourceSessionId: AUTO_SOURCE_ID,
		args: { edit: false, rewrite: true, steer: "" },
	});
	assert.deepEqual(parseContinueRequest("--auto stale source"), {
		kind: "invalid-automatic",
		reason: "Invalid internal automatic-continuation request.",
	});
	assert.deepEqual(parseContinueRequest("-e keep state"), {
		kind: "manual",
		args: { edit: true, rewrite: false, steer: "keep state" },
	});
});

test("prompt forbids tools and carries steering", () => {
	const p = buildNextPrompt("focus on retry logic");
	assert.match(p, /^\/continue:/);
	assert.match(p, /Do not call tools/);
	assert.match(p, /<handover>/);
	assert.match(p, /focus on retry logic/);
	assert.doesNotMatch(buildNextPrompt(""), /Steering/);
});

test("extractHandover tolerates missing tags", () => {
	assert.equal(extractHandover("x <handover>\n## Goal\nA\n</handover> y"), "## Goal\nA");
	assert.equal(extractHandover("<handover>## Goal\nB"), "## Goal\nB");
	assert.equal(extractHandover("## Goal\nC"), "## Goal\nC");
});

test("focused handover opens with a resume intent focus-land understands", () => {
	const h = composeHandover({ body: "## Goal\nX", focus: { id: "mission-abc", title: "T" }, cwd: "/w", repoFacts: "- branch: b" });
	assert.equal(parseResumeIntent(h), "mission-abc");
	assert.match(h, /## Repo \(at handover\)\n- branch: b/);
	const u = composeHandover({ body: "## Goal\nX", focus: null, cwd: "/w", repoFacts: "" });
	assert.equal(parseResumeIntent(u), null);
	assert.doesNotMatch(u, /## Repo/);
});

type ShowResult = Record<string, unknown> | null | "throw";

function harness(opts: { focus?: { id: string } | null; reply: string; aborted?: boolean; edit?: boolean; ops?: boolean; show?: ShowResult; busy?: boolean; pendingMessages?: boolean; beforeNewSession?: () => Promise<void>; prior?: any[]; afterReply?: any[]; validAuto?: { requestId: string; sourceSessionId: string; invalidReason?: string }; onAgentStart?: () => void; onAfterReply?: () => void | Promise<void>; onExec?: (cmd: string, args: string[], entries: any[]) => void | Promise<void>; replacementCancelled?: boolean; replacementError?: Error; deliveryError?: Error; noWork?: boolean }) {
	const hooks = new Map<string, Array<(e: any) => unknown>>();
	const bus = new Map<string, Array<(data: unknown) => void>>();
	const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const entries: any[] = opts.noWork
		? []
		: [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "earlier work" }] } }];
	if (opts.focus) entries.push({ type: "custom", customType: "land-focus", data: opts.focus });
	if (opts.ops !== undefined) entries.push({ type: "custom", customType: "ops-mode", data: { enabled: opts.ops } });
	entries.push(...(opts.prior ?? []));
	const sent: any[] = [];
	const notifications: string[] = [];
	const events: Array<{ topic: string; data: any }> = [];
	const idle = Promise.withResolvers<void>();
	let busy = opts.busy ?? false;
	let sourceSessionId = opts.validAuto?.sourceSessionId ?? "source-session";
	const seeded: Array<{ customType: string; data: unknown }> = [];
	const execs: string[][] = [];
	const shown: string[] = [];
	const store = () => ({
		showIssue: (id: string) => {
			shown.push(id);
			const show = opts.show ?? null;
			if (show === "throw") throw new Error("boom");
			return show;
		},
	});
	const out: { newSession?: any; firstPrompt?: any; firstDelivery?: Parameters<ExtensionAPI["sendUserMessage"]>[1]; editor?: string; seededBeforeSession?: string[] } = {};
	const emit = (name: string, e: any) => (hooks.get(name) ?? []).forEach((h) => h(e));
	const emitBus = (topic: string, data: any) => {
		events.push({ topic, data });
		for (const listener of bus.get(topic) ?? []) listener(data);
		if (data?.kind === "validation" && opts.validAuto
			&& data.requestId === opts.validAuto.requestId && data.sourceSessionId === opts.validAuto.sourceSessionId) {
			data.responses.push(opts.validAuto.invalidReason
				? { kind: "invalid", reason: opts.validAuto.invalidReason }
				: { kind: "valid" });
		}
	};
	const pi: any = {
		on: (n: string, h: any) => hooks.set(n, [...(hooks.get(n) ?? []), h]),
		registerCommand: (n: string, c: any) => commands.set(n, c.handler),
		getThinkingLevel: () => "xhigh",
		exec: async (cmd: string, args: string[]) => {
			execs.push([cmd, ...args]);
			await opts.onExec?.(cmd, args, entries);
			if (cmd === "git") {
				const sub = args[2];
				if (sub === "rev-parse") return { code: 0, stdout: "feature/x\n", stderr: "", killed: false };
				if (sub === "log") return { code: 0, stdout: "abc123 msg\n", stderr: "", killed: false };
				return { code: 0, stdout: " M a.ts\n", stderr: "", killed: false };
			}
			return { code: 0, stdout: "", stderr: "", killed: false };
		},
		sendUserMessage: (content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>) => {
			sent.push(content);
			if (typeof content !== "string" || !content.startsWith("/continue: write the handover")) return;
			setTimeout(async () => {
				emit("agent_start", {});
				opts.onAgentStart?.();
				entries.push({ type: "message", message: { role: "user", content } });
				entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: opts.reply }], stopReason: "stop" } });
				entries.push(...(opts.afterReply ?? []));
				await opts.onAfterReply?.();
				emit("agent_settled", { aborted: !!opts.aborted });
			}, 1);
		},
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		events: {
			emit: emitBus,
			on: (topic: string, listener: (data: unknown) => void) => {
				bus.set(topic, [...(bus.get(topic) ?? []), listener]);
				return () => bus.set(topic, (bus.get(topic) ?? []).filter((candidate) => candidate !== listener));
			},
		},
	};
	registerNext(pi, { store: store as any });
	const ctx: any = {
		hasUI: true,
		cwd: "/work",
		model: { provider: "my-gateway", id: "claude-opus-5-5" },
		ui: { notify: (text: string) => notifications.push(text) },
		isIdle: () => !busy,
		hasPendingMessages: () => opts.pendingMessages ?? false,
		waitForIdle: async () => { if (busy) await idle.promise; },
		sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionFile: () => "/s/old.jsonl", getSessionId: () => sourceSessionId },
		newSession: async (o: any) => {
			await opts.beforeNewSession?.();
			if (opts.replacementError) throw opts.replacementError;
			if (opts.replacementCancelled) return { cancelled: true };
			out.newSession = o;
			await o.setup?.({ appendCustomEntry: (customType: string, data: unknown) => seeded.push({ customType, data }) });
			out.seededBeforeSession = seeded.map((e) => e.customType);
			await o.withSession({
				ui: { setEditorText: (t: string) => (out.editor = t), notify: () => {} },
				sendUserMessage: async (...[content, delivery]: Parameters<ExtensionAPI["sendUserMessage"]>) => {
					if (opts.deliveryError) throw opts.deliveryError;
					out.firstPrompt = content;
					out.firstDelivery = delivery;
				},
			});
			return { cancelled: false };
		},
	};
	const shows = () => shown;
	const notes = () => execs.filter((e) => e[0] === "mx" && e[1] === "note");
	const finishWork = () => {
		busy = false;
		emit("agent_settled", { aborted: false });
		idle.resolve();
	};
	return {
		run: (args = "", command = "continue") => commands.get(command)!(args, ctx),
		sent, commands, execs, out, seeded, hooks, shows, notes, notifications, emit, emitBus,
		finishWork, idle, events, entries,
		input: async (event: { text: string; images?: any[]; source?: string; streamingBehavior?: string }) => {
			let result: unknown;
			for (const handler of hooks.get("input") ?? []) {
				result = await handler({ type: "input", source: "extension", ...event });
				if ((result as { action?: string } | undefined)?.action === "handled") break;
			}
			return result;
		},
		onBus: (topic: string, handler: (data: any) => void) => pi.events.on(topic, handler),
		setSessionId: (value: string) => { sourceSessionId = value; },
	};
}

test("managed automatic continuation needs seat clearance; manual continuation does not", async () => {
	const prior = process.env.PI_AUTO_HANDOVER_REQUIRE_PREFLIGHT;
	process.env.PI_AUTO_HANDOVER_REQUIRE_PREFLIGHT = "1";
	try {
		const options = { reply: "<handover>## Goal\nWork</handover>", validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID } };
		const missing = harness(options);
		await missing.run(autoArgs);
		assert.equal(missing.sent.length, 0);
		assert.match(missing.notifications.join("\n"), /no adapter responded/);
		const manual = harness(options);
		await manual.run();
		assert.ok(manual.out.newSession);

		for (const drift of [false, true]) {
			const h = harness(options);
			const phases: string[] = [];
			h.onBus("mission-stack:continue-preflight", (event) => {
				assert.equal(event.operation, "automatic-continue");
				phases.push(event.phase);
				event.responses.push(Promise.resolve().then(() => {
					if (drift && event.phase === "final") h.setSessionId("different-session");
					return { kind: "allow", stateFingerprint: "clear" };
				}));
			});
			await h.run(autoArgs);
			assert.deepEqual(phases, ["initial", "final"]);
			assert.equal(Boolean(h.out.newSession), !drift);
		}
	} finally {
		if (prior === undefined) delete process.env.PI_AUTO_HANDOVER_REQUIRE_PREFLIGHT;
		else process.env.PI_AUTO_HANDOVER_REQUIRE_PREFLIGHT = prior;
	}
});

test("registers /continue and /handover only", () => {
	const h = harness({ reply: "" });
	assert.deepEqual([...h.commands.keys()].sort(), ["continue", "handover"]);
	assert.equal(h.commands.get("continue"), h.commands.get("handover"));
});

test("busy /continue acknowledges one queued request and preserves its edit flag and steering", async () => {
	const h = harness({ busy: true, reply: "<handover>## Goal\nFinish the work</handover>" });
	const run = h.run("-e keep the retry findings");
	try {
		assert.match(h.notifications.join("\n"), /\/continue queued/i);
		assert.equal(h.sent.length, 0, "the current work is not interrupted");
		await h.run("different steering", "handover");
		assert.match(h.notifications.at(-1)!, /already queued or running/i);
		h.emit("agent_end", {});
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(h.sent.length, 0, "agent_end is not the idle boundary");
	} finally {
		h.finishWork();
		await run;
	}
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0], /keep the retry findings/);
	assert.doesNotMatch(h.sent[0], /different steering/);
	assert.match(h.out.editor!, /Finish the work/);
	assert.equal(h.out.firstPrompt, undefined);
});

test("/continue keeps the request reserved until session replacement finishes", async () => {
	const switching = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = harness({
		reply: "<handover>## Goal\nG</handover>",
		beforeNewSession: async () => { switching.resolve(); await release.promise; },
	});
	const run = h.run();
	await switching.promise;
	const duplicate = h.run();
	try {
		assert.match(h.notifications.at(-1)!, /already queued or running/i);
		assert.equal(h.sent.length, 1);
	} finally {
		release.resolve();
		await Promise.all([run, duplicate]);
	}
});

test("manual and automatic requests share one owner without retrying the loser", async () => {
	const manualFirst = harness({
		busy: true,
		reply: "<handover>## Goal\nManual owner</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
	});
	const manualRun = manualFirst.run();
	await manualFirst.run(autoArgs);
	assert.ok(manualFirst.events.some((event) => event.data.owner === "automatic" && event.data.outcome === "busy"));
	manualFirst.finishWork();
	await manualRun;
	assert.equal(manualFirst.sent.length, 1);

	const switching = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const automaticFirst = harness({
		reply: "<handover>## Goal\nAutomatic owner</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		beforeNewSession: async () => { switching.resolve(); await release.promise; },
	});
	const automaticRun = automaticFirst.run(autoArgs);
	await switching.promise;
	await automaticFirst.run();
	assert.match(automaticFirst.notifications.at(-1)!, /already queued or running/i);
	release.resolve();
	await automaticRun;
	assert.equal(automaticFirst.sent.length, 1);
});

test("/continue does not emit on the retired runtime after replacement", async () => {
	const h = harness({
		reply: "<handover>## Goal\nG</handover>",
		beforeNewSession: async () => { h.emit("session_shutdown", { reason: "new" }); },
	});
	await h.run("-e");
	assert.deepEqual(h.events.map((event) => event.data.phase), ["accepted", "handover", "composing", "replacing"]);
	assert.ok(h.events.every((event) => event.topic === CONTINUE_EVENT && event.data.active === true));
});

test("/continue releases a queued request if waiting for idle fails", async () => {
	const h = harness({ busy: true, reply: "<handover>## Goal\nG</handover>" });
	const run = h.run();
	h.idle.reject(new Error("session closed"));
	await assert.rejects(run, /session closed/);
	h.finishWork();
	await h.run();
	assert.equal(h.sent.length, 1);
	assert.match(h.out.firstPrompt!, /## Goal\nG/);
});

const epic = (id: string, extra: object = {}) => ({ id, issue_type: "epic", title: "Epic T", ...extra });

test("parseMissionMeta reads only the first line and strips it", () => {
	assert.deepEqual(parseMissionMeta("<mission>mission-abc</mission>\n## Goal\nX"), { body: "## Goal\nX", mission: "mission-abc" });
	assert.deepEqual(parseMissionMeta("\n  <mission> mission-abc </mission>\n## Goal"), { body: "## Goal", mission: "mission-abc" });
	assert.deepEqual(parseMissionMeta("<mission>none</mission>\n## Goal"), { body: "## Goal", mission: null });
	// Old handovers and incidental mentions pass through untouched.
	assert.deepEqual(parseMissionMeta("## Goal\nsee mission-xyz"), { body: "## Goal\nsee mission-xyz", mission: null });
	assert.deepEqual(parseMissionMeta("## Goal\n<mission>mission-xyz</mission>"), { body: "## Goal\n<mission>mission-xyz</mission>", mission: null });
	// Malformed / ambiguous / duplicate.
	assert.equal(parseMissionMeta("<mission>mission-a mission-b</mission>\nX").mission, null);
	assert.equal(parseMissionMeta("<mission>mission-a.1</mission>\nX").mission, null);
	assert.equal(parseMissionMeta("<mission>Mission-ABC</mission>\nX").mission, null);
	assert.equal(parseMissionMeta("<mission>mission-a\nX").mission, null);
	assert.equal(parseMissionMeta("<mission>mission-a</mission> extra\nX").mission, null);
	const dup = parseMissionMeta("<mission>mission-a</mission>\n<mission>mission-b</mission>\nX");
	assert.equal(dup.mission, null);
	assert.doesNotMatch(dup.body, /mission-a/);
});

test("epicFocus validates exact id and epic type", () => {
	assert.deepEqual(epicFocus(epic("mission-a"), "mission-a"), { id: "mission-a", title: "Epic T" });
	assert.deepEqual(epicFocus({ id: "mission-a", issue_type: "epic" }, "mission-a"), { id: "mission-a" });
	assert.equal(epicFocus(epic("mission-b"), "mission-a"), null);
	assert.equal(epicFocus(epic("mission-a", { issue_type: "task" }), "mission-a"), null);
	assert.equal(epicFocus(null, "mission-a"), null);
});

test("unfocused /continue focuses the declared, validated mission", async () => {
	const h = harness({ reply: "<handover>\n<mission>mission-abc</mission>\n## Goal\nG\n</handover>", show: epic("mission-abc") });
	await h.run();
	assert.deepEqual(h.shows(), ["mission-abc"]);
	const first = h.out.firstPrompt!;
	assert.equal(parseResumeIntent(first), "mission-abc");
	assert.match(first, /Resume mission-abc \(Epic T\)/);
	assert.doesNotMatch(first, /<mission>/);
	assert.equal(h.notes().length, 1);
	assert.equal(h.notes()[0][2], "mission-abc");
	assert.deepEqual(h.seeded[0], { customType: "land-focus", data: { id: "mission-abc", title: "Epic T" } });
});

test("existing focus beats declared mission and skips lookup", async () => {
	const h = harness({ focus: { id: "mission-old" }, reply: "<handover><mission>mission-new</mission>\n## Goal\nG</handover>", show: epic("mission-new") });
	await h.run();
	assert.equal(h.shows().length, 0);
	assert.equal(parseResumeIntent(h.out.firstPrompt!), "mission-old");
	assert.equal(h.notes()[0][2], "mission-old");
	assert.deepEqual(h.seeded[0], { customType: "land-focus", data: { id: "mission-old" } });
});

test("absent, none or incidental mission ids leave the session unfocused", async () => {
	for (const reply of [
		"<handover>## Goal\nG</handover>",
		"<handover><mission>none</mission>\n## Goal\nG</handover>",
		"<handover>## Goal\nfixed like mission-xyz did</handover>",
	]) {
		const h = harness({ reply, show: epic("mission-xyz") });
		await h.run();
		assert.equal(h.shows().length, 0, reply);
		assert.equal(h.notes().length, 0, reply);
		assert.match(h.out.firstPrompt!, /^Continue in/);
		assert.ok(!h.seeded.some((e) => e.customType === "land-focus"));
	}
});

test("failed or non-epic validation continues unfocused", async () => {
	const results: ShowResult[] = [null, "throw", epic("mission-abc", { issue_type: "task" }), epic("mission-other")];
	for (const show of results) {
		const h = harness({ reply: "<handover><mission>mission-abc</mission>\n## Goal\nG</handover>", show });
		await h.run();
		assert.equal(h.shows().length, 1);
		assert.equal(h.notes().length, 0);
		assert.match(h.out.firstPrompt!, /^Continue in/);
		assert.doesNotMatch(h.out.firstPrompt!, /<mission>/);
		assert.ok(!h.seeded.some((e) => e.customType === "land-focus"));
	}
});

test("/continue -e seeds focus before the editor is filled", async () => {
	const h = harness({ reply: "<handover><mission>mission-abc</mission>\n## Goal\nG</handover>", show: epic("mission-abc") });
	await h.run("-e");
	assert.ok(h.out.seededBeforeSession!.includes("land-focus"));
	assert.equal(parseResumeIntent(h.out.editor!), "mission-abc");
	assert.equal(h.out.firstPrompt, undefined);
});

test("/continue writes handover, notes the focused mission and auto-sends it", async () => {
	const h = harness({ focus: { id: "mission-abc" }, reply: "<handover>\n## Goal\nShip it\n## Next\n1. Run tests\n</handover>" });
	assert.ok(h.commands.has("handover"));
	await h.run("tests first");
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0], /tests first/);
	assert.equal(h.out.newSession.parentSession, "/s/old.jsonl");
	const first = h.out.firstPrompt!;
	assert.equal(parseResumeIntent(first), "mission-abc");
	assert.match(first, /## Goal\nShip it/);
	assert.deepEqual(h.out.firstDelivery, { deliverAs: "followUp" }, "a startup inbox turn must not block delivery");
	assert.equal(h.out.editor, undefined);
	assert.match(first, /- branch: feature\/x/);
	assert.match(first, /M a\.ts/);
	const note = h.execs.find((e) => e[0] === "mx");
	assert.ok(note, "mx note was called");
	assert.deepEqual(note!.slice(1, 3), ["note", "mission-abc"]);
	assert.match(note![3], /^## Context Snapshot .* \(\/continue\)/);
});

test("/continue -e loads the editor instead of sending", async () => {
	const h = harness({ reply: "<handover>## Goal\nY</handover>" });
	await h.run("-e");
	assert.equal(h.out.firstPrompt, undefined);
	assert.match(h.out.editor!, /^Continue in \/work/);
	assert.equal(h.execs.find((e) => e[0] === "mx"), undefined, "no mission, no mx note");
});

test("aborted handover turn does not switch sessions", async () => {
	const h = harness({ reply: "partial", aborted: true });
	await h.run();
	assert.equal(h.out.newSession, undefined);
});

test("automatic continuation always writes a fresh handover and ignores recent reusable replies", async () => {
	const h = harness({
		reply: "<handover>## Goal\nFresh automatic handover</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		prior: [userMsg(LEAN, at(90_000)), asst("<handover>## Goal\nStale reusable handover</handover>", at(60_000))],
	});
	await h.run(autoArgs);
	assert.equal(h.sent.length, 1, "automatic requests force a new handover turn");
	assert.match(h.out.firstPrompt!, /Fresh automatic handover/);
	assert.doesNotMatch(h.out.firstPrompt!, /Stale reusable handover/);
});

test("automatic continuation cancels replacement and replays deferred source input", async () => {
	const image = { type: "image", data: "png-data", mimeType: "image/png" };
	let h: ReturnType<typeof harness>;
	h = harness({
		reply: "<handover>## Goal\nKeep the source session</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		onAfterReply: async () => {
			assert.deepEqual(await h.input({
				text: "Expert update",
				images: [image],
				streamingBehavior: "followUp",
			}), { action: "handled" });
			assert.deepEqual(await h.input({
				text: "/continue: write the handover lookalike",
				source: "interactive",
			}), { action: "handled" });
		},
	});
	await h.run(autoArgs);
	assert.equal(h.out.newSession, undefined);
	assert.equal(h.out.firstPrompt, undefined);
	assert.deepEqual(h.sent[1], [
		{ type: "text", text: "Expert update" },
		image,
		{ type: "text", text: "/continue: write the handover lookalike" },
	]);
	assert.ok(h.events.some((event) => event.data.outcome === "unsafe"));
});

test("automatic continuation reports replacement failure without deferred input", async () => {
	const h = harness({
		reply: "<handover>## Goal\nAttempt replacement</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		replacementError: new Error("replacement failed before teardown"),
	});
	await h.run(autoArgs);
	assert.equal(h.sent.length, 1);
	assert.equal(h.out.newSession, undefined);
	assert.ok(h.events.some((event) => event.data.outcome === "replacement-failed"));
});

test("automatic continuation reports cancelled replacement without deferred input", async () => {
	const h = harness({
		reply: "<handover>## Goal\nAttempt replacement</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		replacementCancelled: true,
	});
	await h.run(autoArgs);
	assert.equal(h.sent.length, 1);
	assert.equal(h.out.newSession, undefined);
	assert.ok(h.events.some((event) => event.data.outcome === "replacement-cancelled"));
});

test("manual continuation does not defer incoming input", async () => {
	let h: ReturnType<typeof harness>;
	let inputResult: unknown;
	h = harness({
		reply: "<handover>## Goal\nManual behavior</handover>",
		onAfterReply: async () => {
			inputResult = await h.input({ text: "Operator follow-up", source: "interactive" });
		},
	});
	await h.run();
	assert.deepEqual(inputResult, { action: "continue" });
	assert.equal(typeof h.out.firstPrompt, "string");
	assert.match(h.out.firstPrompt, /Manual behavior/);
});

test("stale or unclaimed automatic request ids never start work", async () => {
	const h = harness({ reply: "<handover>## Goal\nMust not run</handover>" });
	await h.run(autoArgs);
	assert.equal(h.sent.length, 0);
	assert.equal(h.out.newSession, undefined);
	assert.match(h.notifications.join("\n"), /not recognized by the auto controller/i);
	assert.ok(h.events.some((event) => event.data.outcome === "stale-request" && event.data.active === false));
});

test("automatic no-work exits paused without claiming completion", async () => {
	const h = harness({
		reply: "<handover>## Goal\nMust not run</handover>",
		noWork: true,
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
	});
	await h.run(autoArgs);
	assert.equal(h.sent.length, 0);
	assert.equal(h.out.newSession, undefined);
	assert.match(h.notifications.join("\n"), /Nothing to hand over yet/i);
	const lifecycle = h.events.map((event) => event.data).filter((data) => data.kind === "lifecycle");
	assert.ok(lifecycle.some((event) => event.phase === "paused" && event.outcome === "no-work" && event.active === false));
	assert.ok(!lifecycle.some((event) => event.phase === "completed"), "the terminal no-work outcome must not be overwritten by completed");
});

test("manual no-work keeps its notice and releases the controller", async () => {
	const h = harness({ reply: "unused", noWork: true });
	await h.run();
	await h.run();
	assert.match(h.notifications.join("\n"), /Nothing to hand over yet/i);
	assert.equal(h.sent.length, 0);
	assert.equal(h.events.filter((event) => event.data.phase === "completed").length, 2);
});

test("automatic requests reject pending input at controller entry", async () => {
	const h = harness({
		reply: "<handover>## Goal\nMust not run</handover>",
		pendingMessages: true,
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
	});
	await h.run(autoArgs);
	assert.equal(h.sent.length, 0);
	assert.match(h.notifications.join("\n"), /Pending input appeared/i);
});

test("cancellation during the automatic handover turn keeps the completed reply in the source", async () => {
	let h: ReturnType<typeof harness>;
	h = harness({
		reply: "<handover>## Goal\nCompleted before cancellation</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		onAgentStart: () => h.emitBus(CONTINUE_EVENT, {
			kind: "cancel", active: true, owner: "automatic", requestId: AUTO_REQUEST_ID,
			sourceSessionId: AUTO_SOURCE_ID, reason: "disabled",
		}),
	});
	await h.run(autoArgs);
	assert.equal(h.out.newSession, undefined);
	assert.ok(h.entries.some((entry) => entry.message?.role === "assistant" && String(entry.message.content?.[0]?.text).includes("Completed before cancellation")));
	assert.match(h.notifications.join("\n"), /cancelled.*Staying in this session/i);
	assert.deepEqual(h.events.find(e => e.data.outcome === "cancelled")?.data.cancellation, { reason: "disabled", willReplay: false });
});

test("source drift after the handover prevents automatic replacement", async () => {
	let h: ReturnType<typeof harness>;
	h = harness({
		reply: "<handover>## Goal\nSource bound</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		onExec: (cmd) => {
			if (cmd === "git") h.setSessionId("different-session");
		},
	});
	await h.run(autoArgs);
	assert.equal(h.out.newSession, undefined);
	assert.match(h.notifications.join("\n"), /different source session/i);
});

test("automatic replacement carries the latest auto state written during async work", async () => {
	let updated = false;
	const h = harness({
		focus: { id: "mission-abc" },
		reply: "<handover>## Goal\nCarry latest state</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		prior: [{ type: "custom", customType: "auto-handover-state", data: { enabled: true, thresholdPercent: 70 } }],
		onExec: (cmd, args, entries) => {
			if (!updated && cmd === "mx" && args[0] === "note") {
				updated = true;
				entries.push({ type: "custom", customType: "auto-handover-state", data: { enabled: false, thresholdTokens: 175_000 } });
			}
		},
	});
	await h.run(autoArgs);
	assert.deepEqual(h.seeded.find((entry) => entry.customType === "auto-handover-state"), {
		customType: "auto-handover-state",
		data: { enabled: false, thresholdTokens: 175_000 },
	});
});

test("post-retirement automatic replacement errors propagate without stale source reporting", async () => {
	const original = new Error("replacement factory boom");
	let h: ReturnType<typeof harness>;
	h = harness({
		reply: "<handover>## Goal\nPost-retirement failure</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		beforeNewSession: async () => { h.emit("session_shutdown", { reason: "new" }); },
		replacementError: original,
	});
	await assert.rejects(h.run(autoArgs), (error) => error === original);
	assert.ok(!h.notifications.some((message) => message.includes("Staying in this session")));
	assert.equal(h.events.at(-1)?.data.phase, "replacing");
});

test("automatic replacement cancellation and throws keep a visible failure outcome", async () => {
	const cancelled = harness({
		reply: "<handover>## Goal\nCancelled replacement</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		replacementCancelled: true,
	});
	await cancelled.run(autoArgs);
	assert.ok(cancelled.events.some((event) => event.data.outcome === "replacement-cancelled"));

	const failed = harness({
		reply: "<handover>## Goal\nThrown replacement</handover>",
		validAuto: { requestId: AUTO_REQUEST_ID, sourceSessionId: AUTO_SOURCE_ID },
		replacementError: new Error("replacement exploded"),
	});
	await failed.run(autoArgs);
	assert.match(failed.notifications.join("\n"), /replacement exploded/);
	assert.ok(failed.events.some((event) => event.data.outcome === "replacement-failed"));
});

test("replacement delivery failure retains the exact composed handover in the editor", async () => {
	const h = harness({
		reply: "<handover>## Goal\nExact recovery text</handover>",
		deliveryError: new Error("delivery rejected"),
	});
	await h.run();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.match(h.out.editor!, /## Goal\nExact recovery text/);
	assert.match(h.out.editor!, /^Continue in \/work/);
});

test("/continue carries model, thinking level and Ops Mode", async () => {
	const h = harness({ reply: "<handover>## Goal\nZ</handover>", ops: true });
	await h.run();
	assert.deepEqual(h.seeded, [
		{ customType: "next-carry", data: { model: { provider: "my-gateway", id: "claude-opus-5-5" }, thinkingLevel: "xhigh" } },
		{ customType: "ops-mode", data: { enabled: true } },
	]);
});

test("/continue carries Ops Mode lead profile", async () => {
	const h = harness({
		reply: "<handover>## Goal\nZ</handover>",
		prior: [{ type: "custom", customType: "ops-mode", data: { enabled: true, lead: true } }],
	});
	await h.run();
	assert.deepEqual(h.seeded, [
		{ customType: "next-carry", data: { model: { provider: "my-gateway", id: "claude-opus-5-5" }, thinkingLevel: "xhigh" } },
		{ customType: "ops-mode", data: { enabled: true, lead: true } },
	]);
});

test("/continue does not seed Ops Mode when it was turned off", async () => {
	const h = harness({ reply: "<handover>## Goal\nZ</handover>", ops: false });
	await h.run();
	assert.deepEqual(h.seeded.map((e) => e.customType), ["next-carry"]);
});

test("/continue carries enabled auto-handover state", async () => {
	const state = { enabled: true, thresholdPercent: 65 };
	const h = harness({
		reply: "<handover>## Goal\nZ</handover>",
		prior: [{ type: "custom", customType: "auto-handover-state", data: state }],
	});
	await h.run();
	assert.deepEqual(h.seeded, [
		{ customType: "next-carry", data: { model: { provider: "my-gateway", id: "claude-opus-5-5" }, thinkingLevel: "xhigh" } },
		{ customType: "auto-handover-state", data: state },
	]);
});

test("/continue never sends a land prompt, even with a focused mission", async () => {
	const h = harness({ focus: { id: "mission-abc" }, reply: "<handover>## Goal\nX</handover>" });
	await h.run();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0], /^\/continue:/);
	assert.doesNotMatch(h.sent[0], /LAND THE PLANE/);
});

function restoreHarness(opts: { carry?: unknown; reason?: string; current?: { provider: string; id: string }; auth?: boolean }) {
	const hooks = new Map<string, Array<(e: any, ctx: any) => unknown>>();
	const calls: { model?: any; thinking?: string; notes: string[] } = { notes: [] };
	const pi: any = {
		on: (n: string, h: any) => hooks.set(n, [...(hooks.get(n) ?? []), h]),
		registerCommand: () => {},
		setModel: async (m: any) => {
			calls.model = m;
			return opts.auth !== false;
		},
		setThinkingLevel: (l: string) => (calls.thinking = l),
		events: { on: () => () => {}, emit: () => {} },
	};
	registerNext(pi);
	const entries = opts.carry === undefined ? [] : [{ type: "custom", customType: "next-carry", data: opts.carry }];
	const ctx: any = {
		hasUI: true,
		model: opts.current ?? { provider: "github-copilot", id: "gpt-6.1-sol" },
		modelRegistry: { find: (provider: string, id: string) => (provider === "gone" ? undefined : { provider, id }) },
		sessionManager: { getEntries: () => entries },
		ui: { notify: (m: string) => calls.notes.push(m) },
	};
	const fire = () => Promise.all((hooks.get("session_start") ?? []).map((h) => h({ type: "session_start", reason: opts.reason ?? "new" }, ctx)));
	return { fire, calls };
}

const carry = { model: { provider: "my-gateway", id: "claude-opus-5-5" }, thinkingLevel: "xhigh" };

test("new session restores the carried model and thinking level", async () => {
	const r = restoreHarness({ carry });
	await r.fire();
	assert.deepEqual(r.calls.model, carry.model);
	assert.equal(r.calls.thinking, "xhigh");
});

test("restore skips setModel when the model already matches", async () => {
	const r = restoreHarness({ carry, current: carry.model });
	await r.fire();
	assert.equal(r.calls.model, undefined);
	assert.equal(r.calls.thinking, "xhigh");
});

test("restore ignores resumed sessions and sessions without a carry entry", async () => {
	const resumed = restoreHarness({ carry, reason: "resume" });
	await resumed.fire();
	assert.equal(resumed.calls.model, undefined);
	assert.equal(resumed.calls.thinking, undefined);
	const plain = restoreHarness({});
	await plain.fire();
	assert.equal(plain.calls.model, undefined);
});

test("restore warns when the carried model is unavailable", async () => {
	const missing = restoreHarness({ carry: { ...carry, model: { provider: "gone", id: "x" } } });
	await missing.fire();
	assert.equal(missing.calls.model, undefined);
	assert.match(missing.calls.notes.join("\n"), /gone\/x/);
	const noAuth = restoreHarness({ carry, auth: false });
	await noAuth.fire();
	assert.match(noAuth.calls.notes.join("\n"), /claude-opus-5-5/);
});

test("parseCarry accepts every pi thinking level and rejects junk", () => {
	assert.deepEqual(parseCarry({ model: null, thinkingLevel: "max" }), { model: null, thinkingLevel: "max" });
	assert.equal(parseCarry({ model: null, thinkingLevel: "turbo" }), null);
	assert.equal(parseCarry({ model: { provider: 1, id: "x" }, thinkingLevel: "low" }), null);
	assert.equal(parseCarry("nope"), null);
});

const LEAN = "/continue: write the handover a fresh session will start from.";
const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const userMsg = (text: string, ts = at(0)) => ({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } });
const asst = (text: string, ts = at(0), stopReason = "stop", id?: string) => ({ type: "message", id, timestamp: ts, message: { role: "assistant", content: [{ type: "text", text }], stopReason } });

test("findRecentHandover returns a fresh lean handover and counts later prompts", () => {
	const now = Date.now();
	const entries = [userMsg(LEAN, at(120_000)), asst("<handover>\n## Goal\nA\n</handover>", at(100_000)), userMsg("From: ops-expert2\nqueue handoff", at(60_000)), asst("", at(50_000), "aborted")];
	const r = findRecentHandover(entries, now);
	assert.ok(r);
	assert.match(r!.reply.text, /## Goal\nA/);
	assert.equal(r!.laterPrompts, 1);
});

test("findRecentHandover ignores stale, aborted and tag-less replies", () => {
	const now = Date.now();
	assert.equal(findRecentHandover([userMsg(LEAN, at(20 * 60_000)), asst("<handover>x</handover>", at(16 * 60_000))], now), null);
	assert.equal(findRecentHandover([userMsg(LEAN), asst("<handover>x", at(0), "aborted")], now), null);
	assert.equal(findRecentHandover([userMsg(LEAN), asst("no tags here")], now), null);
	assert.equal(findRecentHandover([userMsg("ordinary prompt"), asst("<handover>x</handover>")], now), null);
	// Entries without timestamps never count as fresh.
	assert.equal(findRecentHandover([{ type: "message", message: { role: "user", content: LEAN } }, { type: "message", message: { role: "assistant", content: "<handover>x</handover>", stopReason: "stop" } }], now), null);
});

test("findRecentHandover ignores land replies", () => {
	const land = "Saved.\n```\nResume mission-abc (T) in /w.\n```";
	assert.equal(findRecentHandover([userMsg("LAND THE PLANE for mission-abc: update the mission."), asst(land)], Date.now()), null);
});

test("/continue reuses a fresh handover without another turn", async () => {
	const h = harness({
		focus: { id: "mission-abc" },
		reply: "unused",
		prior: [userMsg(LEAN, at(90_000)), asst("<handover>\n## Goal\nReuse me\n</handover>", at(60_000), "stop", "e1")],
	});
	await h.run();
	assert.equal(h.sent.length, 0, "no new handover turn");
	assert.match(h.out.firstPrompt!, /## Goal\nReuse me/);
	assert.equal(parseResumeIntent(h.out.firstPrompt!), "mission-abc");
	assert.match(h.notifications.join("\n"), /reusing the handover written at/);
	assert.equal(h.notes().length, 1);
});

test("a reused handover is not noted on the mission twice", async () => {
	const h = harness({
		focus: { id: "mission-abc" },
		reply: "unused",
		prior: [userMsg(LEAN, at(90_000)), asst("<handover>\n## Goal\nR\n</handover>", at(60_000), "stop", "e1"), { type: "custom", customType: "continue-noted", data: { key: "e1" } }],
	});
	await h.run();
	assert.equal(h.sent.length, 0);
	assert.equal(h.notes().length, 0);
	assert.ok(h.out.firstPrompt);
});

test("-r and steering write a new handover even when a fresh one exists", async () => {
	for (const args of ["-r", "only the batch"]) {
		const h = harness({ reply: "<handover>## Goal\nNew</handover>", prior: [userMsg(LEAN, at(90_000)), asst("<handover>## Goal\nOld</handover>", at(60_000))] });
		await h.run(args);
		assert.equal(h.sent.length, 1, args);
		assert.match(h.out.firstPrompt!, /## Goal\nNew/, args);
	}
});

test("a teammate turn after the handover reply is not read as the handover", async () => {
	const h = harness({ reply: "<handover>## Goal\nMine</handover>", afterReply: [userMsg("From: ops-expert2\nqueue handoff"), asst("", at(0), "aborted")] });
	await h.run();
	assert.match(h.out.firstPrompt!, /## Goal\nMine/);
});

test("/continue flags itself on the event bus and cancels compaction except overflow", async () => {
	const manual = new AbortController().signal;
	const threshold = new AbortController().signal;
	let during: unknown;
	const h = harness({
		reply: "<handover>## Goal\nZ</handover>",
		beforeNewSession: async () => {
			const before = h.hooks.get("session_before_compact")![0];
			during = [before({ reason: "manual", signal: manual }), before({ reason: "threshold", signal: threshold }),
				before({ reason: "overflow", signal: new AbortController().signal })];
		},
	});
	await h.run();
	assert.deepEqual(during, [{ cancel: true }, { cancel: true }, undefined]);
	assert.equal(h.hooks.get("session_before_compact")![0]({ reason: "manual", signal: manual }), undefined, "idle again after /continue");
	const skips = h.events.filter(event => event.topic === CONTINUE_COMPACTION_SKIP);
	assert.equal(skips.length, 2);
	assert.equal(skips[0].data, manual);
	assert.equal(skips[1].data, threshold);
	const lifecycle = h.events.filter(event => event.topic === CONTINUE_EVENT && event.data.kind === "lifecycle").map(event => event.data);
	assert.equal(lifecycle[0].active, true);
	assert.equal(lifecycle[0].owner, "manual");
	assert.equal(lifecycle.at(-1).active, false);
	assert.equal(lifecycle.at(-1).phase, "completed");
	assert.ok(lifecycle.every((data) => typeof data.requestId === "string" && data.sourceSessionId === "source-session"));
});
