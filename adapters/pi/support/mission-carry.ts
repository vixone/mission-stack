import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type, { type Static } from "typebox";
import Value from "typebox/value";

const MISSION_TRANSFER = "mission-stack:auto-mission-transfer";
export const MISSION_CARRY = "auto-mission-scope";

const Id = Type.String({ minLength: 1, maxLength: 128 });
const File = Type.String({ minLength: 1 });
const MAX_MISSION_STEPS = 4;
const Scope = Type.Object({
	mission: Id, selected: Type.Array(Id, { minItems: 1, maxItems: 128, uniqueItems: true }),
	remaining: Type.Integer({ minimum: 0, maximum: MAX_MISSION_STEPS - 1 }),
	lastFingerprint: Type.String({ minLength: 1, maxLength: 128 }),
});
const Source = Type.Object({ requestId: Id, sourceSessionId: Id, sourceSessionFile: File });
const Binding = Type.Object({ ...Source.properties, childSessionId: Id, childSessionFile: File });
type SourceIdentity = Static<typeof Source>;
export type KickoffBinding = Static<typeof Binding>;
export const hashNonce = (nonce: string) => createHash("sha256").update(nonce).digest("hex");

export function requestScope(pi: ExtensionAPI, source: SourceIdentity, mission: string) {
	// A listener may grant only during source shutdown, for its exact target file.
	const responses: unknown[] = [];
	pi.events.emit(MISSION_TRANSFER, { ...source, mission, responses });
	return (targetFile: () => string | undefined) => {
		const grants = responses.splice(0);
		const [grant] = grants;
		if (grants.length !== 1 || !Value.Check(Type.Object({ scope: Scope, target: File }), grant)) return;
		const file = targetFile();
		return grant.target === file && grant.scope.mission === mission ? { scope: grant.scope, file } : undefined;
	};
}

// Only the disposable host supplies this method. Its contract is one normal user send,
// then a child-local receipt only for the exact call's persisted, successful kickoff.
export function receiptCapable(next: object): next is {
	sendUserMessageWithReceipt(text: string, binding: KickoffBinding & { receiptNonce: string }): Promise<void>;
} {
	return "sendUserMessageWithReceipt" in next && typeof next.sendUserMessageWithReceipt === "function";
}
