import assert from "node:assert/strict";
import test from "node:test";

import {
	CONTINUE_EVENT,
	CONTINUE_PREFLIGHT_EVENT,
	CONTINUE_REQUEST_EVENT,
	requestContinue,
	type ContinuePreflightEvent,
} from "../contracts/continue-controller.ts";
import {
	registerContinuation,
} from "../adapters/pi/support/continuation.ts";

const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const SECOND_REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const SOURCE_ID = "source-session";
const TARGET_SEAT = "dev-expert2@studio";
const sourceContext: any = { sessionManager: { getSessionFile: () => "/sessions/old.jsonl" } };

function continuationHarness(options: {
	preflight?: "none" | "required";
	preflightHandler?: (event: ContinuePreflightEvent) => void;
	replacement?: "success" | "cancelled" | "unknown";
	deliveryError?: Error;
	deliveryWait?: Promise<void>;
	draft?: string;
	pending?: boolean;
	controllers?: number;
	captureSourceMessages?: boolean;
	handoverWait?: Promise<void>;
	onHandoverStart?: () => void;
} = {}) {
	const hooks = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const bus = new Map<string, Array<(event: any) => void>>();
	const notifications: string[] = [];
	const execs: string[][] = [];
	const sourceMessages: any[] = [];
	let editor = options.draft ?? "";
	let currentSessionId = SOURCE_ID;
	let handovers = 0;
	let newSessions = 0;
	const entries: any[] = [
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "earlier work" }] } },
	];
	const pi: any = {
		on: (name: string, handler: any) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
		registerCommand: (name: string, command: any) => commands.set(name, command.handler),
		getThinkingLevel: () => "high",
		setThinkingLevel: () => {},
		getCommands: () => [],
		exec: async (command: string, args: string[]) => {
			execs.push([command, ...args]);
			if (command !== "git") throw new Error(`unexpected executable: ${command}`);
			const subcommand = args[2];
			if (subcommand === "rev-parse") return { code: 0, stdout: "feature/test\n", stderr: "", killed: false };
			if (subcommand === "log") return { code: 0, stdout: "abc test\n", stderr: "", killed: false };
			return { code: 0, stdout: "", stderr: "", killed: false };
		},
		sendUserMessage: (message: any) => {
			if (!options.captureSourceMessages) throw new Error("source sendUserMessage must not dispatch native continuation");
			sourceMessages.push(message);
		},
		appendEntry: () => {},
		events: {
			on: (topic: string, listener: (event: any) => void) => {
				bus.set(topic, [...(bus.get(topic) ?? []), listener]);
				return () => {};
			},
			emit: (topic: string, event: any) => {
				for (const listener of bus.get(topic) ?? []) listener(event);
			},
		},
	};
	if (options.preflightHandler) {
		pi.events.on(CONTINUE_PREFLIGHT_EVENT, options.preflightHandler);
	}
	for (let controller = 0; controller < (options.controllers ?? 1); controller++) {
		registerContinuation(pi, {
			preflight: options.preflight ?? "none",
			targetSeat: TARGET_SEAT,
			handoverTurn: async () => {
				handovers++;
				options.onHandoverStart?.();
				if (options.handoverWait) await options.handoverWait;
				return {
					kind: "done",
					reply: {
						text: "<handover>\n<mission>mission-must-not-load</mission>\n## Goal\nContinue safely.\n</handover>",
						stopReason: "stop",
						key: "reply-1",
						at: Date.now(),
					},
				};
			},
		});
	}
	const ctx: any = {
		hasUI: true,
		cwd: "/work",
		model: { provider: "fixture", id: "chosen" },
		modelRegistry: { find: () => undefined },
		isIdle: () => true,
		hasPendingMessages: () => options.pending ?? false,
		waitForIdle: async () => {},
		sessionManager: {
			getBranch: () => entries,
			getEntries: () => entries,
			getSessionId: () => currentSessionId,
			getSessionFile: () => "/sessions/old.jsonl",
		},
		ui: {
			notify: (message: string) => notifications.push(message),
			getEditorText: () => editor,
			setEditorText: (value: string) => { editor = value; },
		},
		newSession: async (newSessionOptions: any) => {
			newSessions++;
			if (options.replacement === "cancelled") return { cancelled: true };
			if (options.replacement === "unknown") {
				for (const handler of hooks.get("session_shutdown") ?? []) await handler({ reason: "new" }, ctx);
				throw new Error("runtime disappeared before replacement proof");
			}
			for (const handler of hooks.get("session_shutdown") ?? []) await handler({ reason: "new" }, ctx);
			currentSessionId = "replacement-session";
			await newSessionOptions.setup?.({ appendCustomEntry: () => {} });
			await newSessionOptions.withSession?.({
				hasUI: true,
				cwd: "/work",
				sessionManager: {
					getSessionId: () => currentSessionId,
					getSessionFile: () => "/sessions/new.jsonl",
				},
				ui: {
					setEditorText: (value: string) => { editor = value; },
					notify: (message: string) => notifications.push(message),
				},
				sendUserMessage: () => {
					if (options.deliveryError) return Promise.reject(options.deliveryError);
					return options.deliveryWait ?? Promise.resolve();
				},
			});
			return { cancelled: false };
		},
	};
	const emitInput = async (event: any) => {
		for (const handler of hooks.get("input") ?? []) {
			const result: any = await handler(event, ctx);
			if (result?.action === "handled") return result;
		}
		return { action: "continue" };
	};
	return {
		pi, ctx, hooks, commands, notifications, execs, emitInput,
		getEditor: () => editor,
		getHandovers: () => handovers,
		getNewSessions: () => newSessions,
		getSourceMessages: () => sourceMessages,
	};
}

function allowPreflight(event: ContinuePreflightEvent): void {
	event.responses.push(Promise.resolve({ kind: "allow", stateFingerprint: "stable-state" }));
}

test("standalone continuation runs without mx, focus, or mission note execution", async () => {
	const harness = continuationHarness();
	await harness.commands.get("continue")!("-e", harness.ctx);
	assert.ok(harness.execs.every(([command]) => command === "git"));
	assert.match(harness.getEditor(), /Continue safely/);
	assert.doesNotMatch(harness.getEditor(), /Resume mission-/);
});

test("required preflight denies missing, denied, rejected, and fingerprint drift", async () => {
	for (const preflightHandler of [
		undefined,
		(event: ContinuePreflightEvent) => event.responses.push({ kind: "deny", reason: "native owner is active" }),
		(event: ContinuePreflightEvent) => event.responses.push(Promise.reject(new Error("readiness failed"))),
		(event: ContinuePreflightEvent) => {
			Reflect.apply(event.responses.push, event.responses, [{ kind: "invalid" }]);
		},
		(event: ContinuePreflightEvent) => {
			event.responses.push({ kind: "allow", stateFingerprint: "one" });
			event.responses.push({ kind: "allow", stateFingerprint: "two" });
		},
		(event: ContinuePreflightEvent) => event.responses.push({
			kind: "allow",
			stateFingerprint: event.phase === "initial" ? "before" : "after",
		}),
	]) {
		const harness = continuationHarness({ preflight: "required", preflightHandler });
		await harness.commands.get("continue")!("-e", harness.ctx);
		assert.equal(harness.getEditor(), "");
		assert.match(harness.notifications.join("\n"), /preflight|native owner|readiness|changed/i);
	}
});

test("required preflight accepts synchronous and asynchronous stable responses", async () => {
	for (const preflightHandler of [
		allowPreflight,
		(event: ContinuePreflightEvent) => event.responses.push(Promise.resolve({ kind: "allow", stateFingerprint: "stable-state" })),
	]) {
		const harness = continuationHarness({ preflight: "required", preflightHandler });
		await harness.commands.get("continue")!("-e", harness.ctx);
		assert.match(harness.getEditor(), /Continue safely/);
	}
});

test("deferred foreign input cancels native replacement even when core handles input before a downstream guard", async () => {
	const handoverStarted = Promise.withResolvers<void>();
	const releaseHandover = Promise.withResolvers<void>();
	const harness = continuationHarness({
		captureSourceMessages: true,
		handoverWait: releaseHandover.promise,
		onHandoverStart: () => handoverStarted.resolve(),
	});
	let downstreamInputs = 0;
	harness.pi.on("input", () => {
		downstreamInputs++;
		return { action: "handled" };
	});

	const completion = requestContinue(harness.pi, harness.ctx, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	await handoverStarted.promise;
	assert.deepEqual(await harness.emitInput({ source: "user", text: "operator input", images: [] }), { action: "handled" });
	assert.equal(downstreamInputs, 0);
	releaseHandover.resolve();

	const result = await completion;
	assert.equal(result.kind, "stayed");
	if (result.kind === "stayed") assert.equal(result.outcome, "cancelled");
	assert.equal(harness.getNewSessions(), 0);
	assert.deepEqual(harness.getSourceMessages(), [[{ type: "text", text: "operator input" }]]);
});

test("deferred foreign input also cancels automatic replacement and replays in the source session", async () => {
	const handoverStarted = Promise.withResolvers<void>();
	const releaseHandover = Promise.withResolvers<void>();
	const harness = continuationHarness({
		captureSourceMessages: true,
		handoverWait: releaseHandover.promise,
		onHandoverStart: () => handoverStarted.resolve(),
	});
	harness.pi.events.on(CONTINUE_EVENT, (event: any) => {
		if (event.kind === "validation" && event.owner === "automatic") event.responses.push({ kind: "valid" });
	});

	const completion = harness.commands.get("continue")!(`--auto ${REQUEST_ID} ${SOURCE_ID}`, harness.ctx);
	await handoverStarted.promise;
	assert.deepEqual(await harness.emitInput({ source: "user", text: "operator input", images: [] }), { action: "handled" });
	releaseHandover.resolve();
	await completion;

	assert.equal(harness.getNewSessions(), 0);
	assert.deepEqual(harness.getSourceMessages(), [[{ type: "text", text: "operator input" }]]);
});

test("native request returns correlated replacement proof once delivery is scheduled", async () => {
	const delivery = Promise.withResolvers<void>();
	const harness = continuationHarness({ preflight: "required", preflightHandler: allowPreflight, deliveryWait: delivery.promise });
	const result = await requestContinue(harness.pi, harness.ctx, {
		operation: "normal-continue",
		requestId: REQUEST_ID,
		sourceSessionId: SOURCE_ID,
		targetSeat: TARGET_SEAT,
	});
	assert.deepEqual(result, {
		kind: "replaced",
		requestId: REQUEST_ID,
		sourceSessionId: SOURCE_ID,
		oldSessionId: SOURCE_ID,
		replacementSessionId: "replacement-session",
		replacementSessionFile: "/sessions/new.jsonl",
		delivery: "sent",
	});
	assert.equal(harness.execs.some(([command]) => command !== "git"), false);
	delivery.resolve();
});

test("concurrent native requests reserve one owner before continuation effects", async () => {
	const harness = continuationHarness();
	const first = requestContinue(harness.pi, harness.ctx, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	const second = requestContinue(harness.pi, harness.ctx, {
		operation: "normal-continue", requestId: SECOND_REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	const [firstResult, secondResult] = await Promise.all([first, second]);
	assert.equal(firstResult.kind, "replaced");
	assert.equal(secondResult.kind, "stayed");
	if (secondResult.kind === "stayed") assert.equal(secondResult.outcome, "busy");
	assert.equal(harness.getHandovers(), 1);
});

test("activation order, not claim order, selects one native continuation owner", async () => {
	const harness = continuationHarness();
	const firstEvent: any = {
		kind: "request", owner: "rig", context: harness.ctx, responses: [],
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	};
	const secondEvent: any = {
		kind: "request", owner: "rig", context: harness.ctx, responses: [],
		operation: "normal-continue", requestId: SECOND_REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	};
	harness.pi.events.emit(CONTINUE_REQUEST_EVENT, firstEvent);
	harness.pi.events.emit(CONTINUE_REQUEST_EVENT, secondEvent);
	assert.equal(firstEvent.responses.length, 1);
	assert.equal(secondEvent.responses.length, 1);
	assert.equal(firstEvent.responses[0].kind, "accepted");
	assert.equal(secondEvent.responses[0].kind, "accepted");

	secondEvent.responses[0].activate();
	firstEvent.responses[0].activate();
	const [firstResult, secondResult] = await Promise.all([
		firstEvent.responses[0].completion,
		secondEvent.responses[0].completion,
	]);
	assert.equal(firstResult.kind, "stayed");
	assert.equal(firstResult.outcome, "busy");
	assert.equal(secondResult.kind, "replaced");
	assert.equal(harness.getHandovers(), 1);
});

test("public request boundary requires distinct source-file replacement proof", async () => {
	for (const replacementSessionFile of ["/sessions/old.jsonl", "   "]) {
		let retired = false;
		let sourceReads = 0;
		const context: any = { sessionManager: { getSessionFile: () => {
			sourceReads++;
			if (retired) throw new Error("retired context accessed");
			return "/sessions/old.jsonl";
		} } };
		const invalidProofPi: any = { events: { emit: (_topic: string, event: any) => {
			event.responses.push({
				kind: "accepted", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID,
				activate: () => { retired = true; },
				completion: Promise.resolve({
					kind: "replaced", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID,
					oldSessionId: SOURCE_ID, replacementSessionId: "replacement-session",
					replacementSessionFile, delivery: "sent",
				}),
			});
		} } };
		const result = await requestContinue(invalidProofPi, context, {
			operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
		});
		assert.equal(result.kind, "unknown");
		assert.equal(result.reason, "replacement-unproven");
		assert.equal(sourceReads, 1);
	}

	for (const getSessionFile of [
		() => undefined,
		() => { throw new Error("source context unavailable"); },
	]) {
		let emitted = false;
		const result = await requestContinue({ events: { emit: () => { emitted = true; } } } as any,
			{ sessionManager: { getSessionFile } } as any, {
				operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
			});
		assert.equal(result.kind, "unknown");
		assert.equal(result.reason, "replacement-unproven");
		assert.equal(emitted, false);
	}
});

test("native request distinguishes stayed from unknown", async () => {
	const cancelled = continuationHarness({ preflight: "required", preflightHandler: allowPreflight, replacement: "cancelled" });
	assert.deepEqual(await requestContinue(cancelled.pi, cancelled.ctx, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	}), {
		kind: "stayed", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID,
		outcome: "replacement-cancelled", detail: "Session replacement was cancelled.",
	});

	const unknown = continuationHarness({ preflight: "required", preflightHandler: allowPreflight, replacement: "unknown" });
	const unknownResult = await requestContinue(unknown.pi, unknown.ctx, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(unknownResult.kind, "unknown");
	assert.match(unknownResult.detail, /replacement proof/i);
});

test("native request fails closed for unavailable, ambiguous, invalid, mismatched, stale, pending, and draft controllers", async () => {
	const barePi: any = { events: { emit: () => {} } };
	const unavailable = await requestContinue(barePi, sourceContext, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(unavailable.kind, "unknown");
	assert.equal(unavailable.reason, "unavailable-controller");

	const ambiguousPi: any = { events: { emit: (_topic: string, event: any) => {
		event.responses.push({ kind: "rejected", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, reason: "one" });
		event.responses.push({ kind: "rejected", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, reason: "two" });
	} } };
	const ambiguous = await requestContinue(ambiguousPi, sourceContext, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(ambiguous.kind, "unknown");
	assert.equal(ambiguous.reason, "ambiguous-controller");

	const invalidClaimPi: any = { events: { emit: (_topic: string, event: any) => {
		event.responses.push({ kind: "accepted", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID });
	} } };
	const invalidClaim = await requestContinue(invalidClaimPi, sourceContext, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(invalidClaim.kind, "unknown");
	assert.equal(invalidClaim.reason, "invalid-response");

	const invalidCompletionPi: any = { events: { emit: (_topic: string, event: any) => {
		event.responses.push({
			kind: "accepted", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID,
			activate: () => {}, completion: Promise.resolve({ kind: "replaced" }),
		});
	} } };
	const invalidCompletion = await requestContinue(invalidCompletionPi, sourceContext, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(invalidCompletion.kind, "unknown");
	assert.equal(invalidCompletion.reason, "invalid-response");

	const mismatchPi: any = { events: { emit: (_topic: string, event: any) => {
		event.responses.push({ kind: "rejected", requestId: "different", sourceSessionId: SOURCE_ID, reason: "wrong" });
	} } };
	const mismatch = await requestContinue(mismatchPi, sourceContext, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(mismatch.kind, "unknown");
	assert.equal(mismatch.reason, "correlation-mismatch");

	const mismatchedCompletionPi: any = { events: { emit: (_topic: string, event: any) => {
		event.responses.push({
			kind: "accepted", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, activate: () => {},
			completion: Promise.resolve({
				kind: "replaced", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID,
				oldSessionId: "different-source", replacementSessionId: "replacement-session",
				replacementSessionFile: "/sessions/new.jsonl", delivery: "sent",
			}),
		});
	} } };
	const mismatchedCompletion = await requestContinue(mismatchedCompletionPi, sourceContext, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(mismatchedCompletion.kind, "unknown");
	assert.equal(mismatchedCompletion.reason, "correlation-mismatch");

	for (const options of [
		{ pending: true },
		{ draft: "unsent draft" },
	]) {
		const harness = continuationHarness(options);
		const result = await requestContinue(harness.pi, harness.ctx, {
			operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
		});
		assert.equal(result.kind, "stayed");
		assert.equal(result.outcome, "stale-request");
	}

	const stale = continuationHarness();
	const result = await requestContinue(stale.pi, stale.ctx, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: "stale-source", targetSeat: TARGET_SEAT,
	});
	assert.equal(result.kind, "stayed");
	assert.equal(result.outcome, "stale-request");
});

test("duplicate native controllers are rejected without effects or reservation leaks", async () => {
	const harness = continuationHarness({ controllers: 2 });
	const result = await requestContinue(harness.pi, harness.ctx, {
		operation: "normal-continue", requestId: REQUEST_ID, sourceSessionId: SOURCE_ID, targetSeat: TARGET_SEAT,
	});
	assert.equal(result.kind, "unknown");
	assert.equal(result.reason, "ambiguous-controller");
	assert.deepEqual(harness.execs, []);
	assert.equal(harness.getEditor(), "");
	assert.equal(harness.getHandovers(), 0);

	await harness.commands.get("continue")!("-e", harness.ctx);
	assert.match(harness.getEditor(), /Continue safely/);
	assert.equal(harness.getHandovers(), 1);
});

test("request event name is separate from lifecycle traffic", () => {
	assert.notEqual(CONTINUE_REQUEST_EVENT, "mission-stack:continue");
});
