import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export const CONTINUE_EVENT = "mission-stack:continue";
export const CONTINUE_COMPACTION_SKIP = "mission-stack:continue-compaction-skip";
export const CONTINUE_REQUEST_EVENT = "mission-stack:continue-request";
export const CONTINUE_PREFLIGHT_EVENT = "mission-stack:continue-preflight";

export type ContinueOwner = "manual" | "automatic" | "rig";

export type ContinuePhase =
	| "accepted"
	| "waiting"
	| "handover"
	| "composing"
	| "replacing"
	| "completed"
	| "paused";

export type ContinueOutcome =
	| "busy"
	| "stale-request"
	| "unsafe"
	| "no-work"
	| "never-started"
	| "aborted"
	| "empty-handover"
	| "cancelled"
	| "replacement-cancelled"
	| "replacement-failed"
	| "delivery-failed"
	| "completed";

export type ContinueCancelReason = "disabled" | "threshold-reset" | "source-drift" | "shutdown" | "superseded";

export type ContinueValidationResponse =
	| { kind: "valid" }
	| { kind: "invalid"; reason: string };

export type ContinueLifecycleEvent = {
	kind: "lifecycle";
	active: boolean;
	owner: ContinueOwner;
	requestId: string;
	sourceSessionId: string;
	phase: ContinuePhase;
	outcome?: ContinueOutcome;
	cancellation?: { reason: ContinueCancelReason; willReplay: boolean };
	detail?: string;
};

export type ContinueValidationEvent = {
	kind: "validation";
	active: true;
	owner: "automatic";
	requestId: string;
	sourceSessionId: string;
	responses: ContinueValidationResponse[];
};

export type ContinueCancellationEvent = {
	kind: "cancel";
	active: boolean;
	owner: "automatic";
	requestId: string;
	sourceSessionId: string;
	reason: ContinueCancelReason;
};

export type ContinueControllerEvent = ContinueLifecycleEvent | ContinueValidationEvent | ContinueCancellationEvent;

export type ContinuePreflightOperation = "manual-continue" | "automatic-continue" | "normal-continue";
export type ContinuePreflightPhase = "initial" | "final";
export type ContinuePreflightResponse =
	| { kind: "allow"; stateFingerprint: string }
	| { kind: "deny"; reason: string };

export type ContinuePreflightEvent = {
	kind: "preflight";
	operation: ContinuePreflightOperation;
	phase: ContinuePreflightPhase;
	requestId: string;
	sourceSessionId: string;
	targetSessionId: string;
	targetSeat?: string;
	expectedActivityAt?: string;
	initialFingerprint?: string;
	responses: Array<ContinuePreflightResponse | Promise<ContinuePreflightResponse>>;
};

export type ContinueCompletion =
	| {
		kind: "replaced";
		requestId: string;
		sourceSessionId: string;
		oldSessionId: string;
		replacementSessionId: string;
		replacementSessionFile: string;
		delivery: "sent" | "editor";
	}
	| {
		kind: "stayed";
		requestId: string;
		sourceSessionId: string;
		outcome: Exclude<ContinueOutcome, "completed">;
		detail?: string;
	}
	| {
		kind: "unknown";
		requestId: string;
		sourceSessionId: string;
		reason: "unavailable-controller" | "ambiguous-controller" | "correlation-mismatch" | "invalid-response" | "replacement-unproven";
		detail: string;
	};

export type ContinueRequestInput = {
	operation: "normal-continue";
	requestId: string;
	sourceSessionId: string;
	targetSeat: string;
	expectedActivityAt?: string;
};

export type ContinueRequestClaim =
	| {
		kind: "accepted";
		requestId: string;
		sourceSessionId: string;
		activate: () => void;
		completion: Promise<ContinueCompletion>;
	}
	| {
		kind: "rejected";
		requestId: string;
		sourceSessionId: string;
		outcome?: "busy" | "stale-request" | "unsafe";
		reason: string;
	};

export type ContinueRequestEvent = ContinueRequestInput & {
	kind: "request";
	owner: "rig";
	context: ExtensionCommandContext;
	responses: ContinueRequestClaim[];
};

function isContinueRequestClaim(value: unknown): value is ContinueRequestClaim {
	if (typeof value !== "object" || value === null || !("kind" in value)) return false;
	if (!("requestId" in value) || typeof value.requestId !== "string") return false;
	if (!("sourceSessionId" in value) || typeof value.sourceSessionId !== "string") return false;
	if (value.kind === "accepted") {
		return "activate" in value && typeof value.activate === "function"
			&& "completion" in value && value.completion instanceof Promise;
	}
	if (value.kind !== "rejected") return false;
	if (!("reason" in value) || typeof value.reason !== "string") return false;
	return !("outcome" in value) || value.outcome === undefined
		|| value.outcome === "busy" || value.outcome === "stale-request" || value.outcome === "unsafe";
}

function isStayedOutcome(value: unknown): value is Exclude<ContinueOutcome, "completed"> {
	return value === "busy" || value === "stale-request" || value === "unsafe" || value === "no-work"
		|| value === "never-started" || value === "aborted" || value === "empty-handover"
		|| value === "cancelled" || value === "replacement-cancelled" || value === "replacement-failed"
		|| value === "delivery-failed";
}

function isContinueCompletion(value: unknown): value is ContinueCompletion {
	if (typeof value !== "object" || value === null || !("kind" in value)) return false;
	if (!("requestId" in value) || typeof value.requestId !== "string") return false;
	if (!("sourceSessionId" in value) || typeof value.sourceSessionId !== "string") return false;
	if (value.kind === "replaced") {
		return "oldSessionId" in value && typeof value.oldSessionId === "string"
			&& "replacementSessionId" in value && typeof value.replacementSessionId === "string" && value.replacementSessionId.length > 0
			&& "replacementSessionFile" in value && typeof value.replacementSessionFile === "string" && value.replacementSessionFile.length > 0
			&& "delivery" in value && (value.delivery === "sent" || value.delivery === "editor");
	}
	if (value.kind === "stayed") {
		return "outcome" in value && isStayedOutcome(value.outcome)
			&& (!("detail" in value) || value.detail === undefined || typeof value.detail === "string");
	}
	if (value.kind !== "unknown") return false;
	return "reason" in value && (
		value.reason === "unavailable-controller" || value.reason === "ambiguous-controller"
		|| value.reason === "correlation-mismatch" || value.reason === "invalid-response"
		|| value.reason === "replacement-unproven"
	) && "detail" in value && typeof value.detail === "string";
}

export async function requestContinue(
	pi: Pick<ExtensionAPI, "events">,
	context: ExtensionCommandContext,
	input: ContinueRequestInput,
): Promise<ContinueCompletion> {
	let sourceSessionFile: string | undefined;
	try {
		sourceSessionFile = context.sessionManager.getSessionFile();
	} catch {
		// A retired context cannot establish the source of a new request.
	}
	if (!sourceSessionFile?.trim()) {
		return {
			kind: "unknown",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			reason: "replacement-unproven",
			detail: "The source session file is unavailable. No continuation request was dispatched.",
		};
	}
	const event: ContinueRequestEvent = {
		kind: "request",
		owner: "rig",
		context,
		responses: [],
		...input,
	};
	pi.events.emit(CONTINUE_REQUEST_EVENT, event);
	if (event.responses.length === 0) {
		return {
			kind: "unknown",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			reason: "unavailable-controller",
			detail: "No continuation controller claimed the request. Do not retry without a new readiness check.",
		};
	}
	if (event.responses.length !== 1) {
		return {
			kind: "unknown",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			reason: "ambiguous-controller",
			detail: "More than one continuation controller claimed the request. Do not retry until the duplicate is removed.",
		};
	}
	const claim: unknown = event.responses[0];
	if (!isContinueRequestClaim(claim)) {
		return {
			kind: "unknown",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			reason: "invalid-response",
			detail: "The continuation controller returned an invalid claim. Do not retry blindly.",
		};
	}
	if (claim.requestId !== input.requestId || claim.sourceSessionId !== input.sourceSessionId) {
		return {
			kind: "unknown",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			reason: "correlation-mismatch",
			detail: "The continuation controller returned a mismatched correlation. Do not retry blindly.",
		};
	}
	if (claim.kind === "rejected") {
		return {
			kind: "stayed",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			outcome: claim.outcome ?? "unsafe",
			detail: claim.reason,
		};
	}
	let completion: unknown;
	try {
		claim.activate();
		completion = await claim.completion;
	} catch (error) {
		return {
			kind: "unknown",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			reason: "invalid-response",
			detail: `The continuation controller rejected its completion: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!isContinueCompletion(completion)) {
		return {
			kind: "unknown",
			requestId: input.requestId,
			sourceSessionId: input.sourceSessionId,
			reason: "invalid-response",
			detail: "The continuation controller returned an invalid completion. Do not retry blindly.",
		};
	}
	if (completion.requestId === input.requestId && completion.sourceSessionId === input.sourceSessionId) {
		if (completion.kind !== "replaced") return completion;
		if (completion.oldSessionId === input.sourceSessionId && completion.replacementSessionId !== completion.oldSessionId) {
			if (completion.replacementSessionFile === sourceSessionFile || !completion.replacementSessionFile.trim()) {
				return {
					kind: "unknown",
					requestId: input.requestId,
					sourceSessionId: input.sourceSessionId,
					reason: "replacement-unproven",
					detail: "The controller did not prove a distinct replacement session file. Do not retry blindly.",
				};
			}
			return completion;
		}
	}
	return {
		kind: "unknown",
		requestId: input.requestId,
		sourceSessionId: input.sourceSessionId,
		reason: "correlation-mismatch",
		detail: "The continuation completion did not match the request correlation. Do not retry blindly.",
	};
}

export function isContinueControllerEvent(value: unknown): value is ContinueControllerEvent {
	if (typeof value !== "object" || value === null) return false;
	if (!("kind" in value) || !("active" in value) || typeof value.active !== "boolean") return false;
	if (value.kind !== "lifecycle" && value.kind !== "validation" && value.kind !== "cancel") return false;
	return "requestId" in value && typeof value.requestId === "string"
		&& "sourceSessionId" in value && typeof value.sourceSessionId === "string";
}
