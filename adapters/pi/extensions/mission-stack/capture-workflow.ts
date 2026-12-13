import { spawn } from "node:child_process";
import { Type } from "typebox";
import { isBashToolResult, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaultMxDb, mxBin, openStore } from "../../../../lib/mx-store.ts";
import { buildCapture, hashSource, type SourcedCapture } from "./knowledge-capture.ts";
import { isJsonObject } from "./memory-contract.ts";
import { resolveMemoryProject } from "./memory-client.ts";
import { scanForSecrets } from "./remember-gate.ts";

export type KnowledgeWriter = (subcommand: "apply" | "feedback", body: object, opts: {
	cwd?: string;
	signal?: AbortSignal;
	attestUser?: boolean;
}) => Promise<unknown>;

/** Pi's exec API has no stdin. Keep the sourced request off argv and never
 * return child diagnostics that might contain the request. */
const writeKnowledge: KnowledgeWriter = (command, body, opts) => new Promise((resolve, reject) => {
	const timeout = AbortSignal.timeout(4_000);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
	const args = ["knowledge", command, "--json", ...(opts.attestUser ? ["--attest-user"] : [])];
	const child = spawn(mxBin(), args, {
		cwd: opts.cwd, signal, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"],
		env: { ...process.env, MX_DB: defaultMxDb() },
	});
	const chunks: Buffer[] = [];
	let size = 0;
	child.stdout.on("data", (chunk: Buffer) => {
		size += chunk.length;
		if (size > 64 * 1024) child.kill("SIGKILL");
		else chunks.push(chunk);
	});
	child.stdin.on("error", reject);
	child.on("error", reject);
	child.on("close", code => {
		if (code !== 0 || size > 64 * 1024) return reject(new Error("mx rejected the knowledge write"));
		try {
			resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		} catch {
			reject(new Error("invalid knowledge response"));
		}
	});
	child.stdin.end(JSON.stringify(body));
});

const sourceIdPattern = /^(issue|lesson|comment):([\w.:-]{1,190})$/;
const output = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: {}, isError });

/** Return null unless this was a plain mx close with JSON output, not a
 * compound command or a CLI pointed at another database. */
function closedIssues(command: string, stdout: string): string[] {
	if (!/^mx close(?: mission-[a-z\d-]+(?:\.\d+)*| --json)+\s*$/i.test(command) || !command.includes(" --json")) return [];
	try {
		const rows: unknown = JSON.parse(stdout);
		if (!Array.isArray(rows)) return [];
		return rows.flatMap((row: unknown) => isJsonObject(row) && typeof row.id === "string" && command.split(/\s+/).includes(row.id) ? [row.id] : []).slice(0, 4);
	} catch {
		return [];
	}
}

export function registerKnowledgeCapture(pi: ExtensionAPI, maintain: () => void, write = writeKnowledge): void {
	const exec = pi.exec.bind(pi);
	async function capture(sourceId: string, ctx: ExtensionContext, preference = false) {
		const source = sourceIdPattern.exec(sourceId);
		if (!source) return output("Invalid knowledge source ID.", true);
		const [, sourceKind, id] = source;
		const store = openStore();
		const raw = store.knowledgeSource(sourceId);
		if (!raw || scanForSecrets(raw)) return output("Source missing or withheld by the secret check.", true);
		const issue = sourceKind === "issue" ? store.showIssue(id) : null;
		const sourceMission = sourceKind === "comment" ? store.knowledgeCommentIssue(id) : issue?.id;
		if (sourceMission === null) return output("Comment source has no parent issue.", true);
		const scope = sourceMission ? await resolveMemoryProject(exec, { cwd: ctx.cwd, mission: sourceMission }, false) : { ok: true, project: null };
		if (!scope.ok) return output("Could not verify the source project association.", true);
		const typed = (kind: string) => issue?.status === "closed" &&
			(issue.issue_type === kind || issue.title.toLowerCase().startsWith(`[${kind}] `) || issue.labels.includes(kind));
		// Ticket metadata classifies the proposal only. It does not attest to the claim.
		const kind = preference ? "preference" : typed("decision") ? "decision" : typed("finding") ? "fact" : "lesson";
		const meta: SourcedCapture = { sourceId, raw, project: scope.project ?? undefined, kind, provenance: "unverified" };
		let body = buildCapture(meta);
		if (!body) return output("Source needs one Claim, Rationale and Applies when line. Nothing was written.", true);
		if (preference) {
			const review = `Claim: ${body.claim}\nRationale: ${body.rationale}\nApplies when: ${body.applies_when}`;
			if (sourceKind !== "comment" || !ctx.hasUI || !await ctx.ui.confirm("Capture an explicit user preference?", review)) {
				return output("Preference not recorded. Explicit user confirmation of an mx comment is required.", true);
			}
			body = buildCapture({ ...meta, provenance: "user-confirmed-comment" });
			if (!body) return output("Preference could not be recorded.", true);
		}
		const response = await write("apply", body, { cwd: ctx.cwd, signal: ctx.signal, attestUser: preference });
		if (!isJsonObject(response) || response.id !== body.id || response.revision !== 1) return output("Knowledge write could not be verified. Retry with the same source.", true);
		maintain();
		return output(`Recorded ${body.status} knowledge ${body.id}@1.`);
	}

	pi.registerTool({
		name: "memory_capture", label: "Memory · Capture",
		description: "Capture a reusable claim from a persisted mx issue, lesson or comment. Include Claim:, Rationale:, and Applies when: lines. Issues, lessons and unconfirmed comments stay proposed. Use preference only for explicit user direction in a comment that the user can confirm.",
		parameters: Type.Object({ source: Type.String({ pattern: sourceIdPattern.source }), preference: Type.Optional(Type.Boolean()) }),
		async execute(_id, args, _signal, _update, ctx) {
			try {
				return await capture(args.source, ctx, args.preference);
			} catch {
				return output("Knowledge capture is pending. The source remains in mx; resolve the write error and retry.", true);
			}
		},
	});

	pi.registerTool({
		name: "memory_feedback", label: "Memory · Evidence",
		description: "Record application, confirmation or contradiction of a specific knowledge revision using persisted, current mx evidence. Retrieval alone is never feedback.",
		parameters: Type.Object({
			id: Type.String({ pattern: "^[a-zA-Z0-9._:-]{1,200}$" }), revision: Type.Integer({ minimum: 1 }),
			kind: Type.Union([Type.Literal("applied"), Type.Literal("confirmed"), Type.Literal("contradicted")]),
			source: Type.String({ pattern: sourceIdPattern.source }),
		}),
		async execute(_id, args, signal, _update, ctx) {
			try {
				const raw = openStore().knowledgeSource(args.source);
				if (!raw || scanForSecrets(raw)) return output("Evidence missing or withheld by the secret check.", true);
				const { id, revision, kind } = args;
				const source = { id: args.source, hash: hashSource(raw) };
				const body = { id, revision, kind, source };
				const event_id = `pi:${hashSource(JSON.stringify(body))}`;
				const response = await write("feedback", { ...body, event_id }, { cwd: ctx.cwd, signal });
				if (!isJsonObject(response) || response.event_id !== event_id) return output("Could not verify feedback write.", true);
				maintain();
				return output(`Recorded ${kind} evidence for ${id}@${revision}.`);
			} catch {
				return output("mx rejected the feedback. Check the revision and independent evidence, then retry.", true);
			}
		},
	});

	pi.on("tool_result", (event, ctx) => {
		if (!isBashToolResult(event) || event.isError || typeof event.input.command !== "string") return;
		const stdout = event.content.map(part => part.type === "text" ? part.text : "").join("\n");
		const ids = closedIssues(event.input.command, stdout);
		for (const id of ids) {
			const issue = openStore().showIssue(id);
			if (!issue || !/^Claim:\s*\S/m.test(issue.description)) continue;
			// Write from the authoritative row, not from bash output or recalled text.
			void capture(`issue:${id}`, ctx).then(result => {
				if (result.isError && ctx.hasUI) ctx.ui.notify(`Knowledge capture pending for ${id}. Retry with memory_capture.`, "warning");
			}).catch(() => {
				if (ctx.hasUI) ctx.ui.notify(`Knowledge capture pending for ${id}. Retry with memory_capture.`, "warning");
			});
		}
	});
}
