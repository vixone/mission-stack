/** Check the native mx duplicate verdict before a remember and reconcile
 * the configured store after a successful write. mx itself rejects secrets.
 *
 * MS_REMEMBER_GATE_DISABLED=1 disables both hooks. MS_DEDUP_DISABLED=1
 * skips only the duplicate check. MS_DEDUP_TIMEOUT_MS defaults to 3000.
 */

import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType, isBashToolResult } from "@earendil-works/pi-coding-agent";

import { createMemoryClient } from "./memory-client.ts";
import { verdictBlocks, type DuplicateResult, type DuplicateMatch } from "./memory-contract.ts";
import { trackedIndex } from "./knowledge-capture.ts";
import { memoryEngine } from "./stack-config.ts";
import { defaultMxDb } from "../../../../lib/mx-store.ts";

// --------------------------------------------------------------------------
// Config
// --------------------------------------------------------------------------

type GateConfig = {
	enabled: boolean;
	dedupEnabled: boolean;
	dedupTimeoutMs: number;
};

function loadConfig(): GateConfig {
	const enabled = process.env.MS_REMEMBER_GATE_DISABLED !== "1";
	const dedupEnabled = enabled && process.env.MS_DEDUP_DISABLED !== "1";
	const dedupTimeoutMs = clampInt(process.env.MS_DEDUP_TIMEOUT_MS, 3000, 500, 30000);
	return { enabled, dedupEnabled, dedupTimeoutMs };
}

function clampInt(raw: string | undefined, def: number, lo: number, hi: number): number {
	if (!raw) return def;
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n) || n < lo || n > hi) return def;
	return n;
}

// --------------------------------------------------------------------------
// Stage 1: Secret scanner
// --------------------------------------------------------------------------

export type SecretMatch = {
	pattern: string;     // human-readable pattern label
	excerpt: string;     // 80-char window around the match
};

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
	{
		label: "AWS access key ID (AKIA…)",
		regex: /\bAKIA[0-9A-Z]{16}\b/,
	},
	{
		label: "AWS access key (env-var assignment)",
		regex: /\bAWS_(SECRET_)?(ACCESS_)?KEY(_ID)?\s*[=:]\s*['"]?[A-Za-z0-9/+=]{16,}['"]?/i,
	},
	{
		label: "PEM private key block",
		regex: /-----BEGIN\s+([A-Z]+\s+)?PRIVATE\s+KEY-----/,
	},
	{
		label: "GitHub personal access token (ghp_…)",
		regex: /\bghp_[A-Za-z0-9]{36}\b/,
	},
	{
		label: "GitHub fine-grained PAT (github_pat_…)",
		regex: /\bgithub_pat_[A-Za-z0-9_]{82}\b/,
	},
	{
		label: "Slack token (xox[abp]-…)",
		regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
	},
	{
		label: "Bearer-style token (Authorization: Bearer …)",
		regex: /\b[Bb]earer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/,
	},
	{
		label: "Generic password-like assignment",
		regex: /\b(password|passwd|secret|api[_-]?key)\s*[=:]\s*['"][^'"]{8,}['"]/i,
	},
	{
		label: "JWT (eyJ… header)",
		regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
	},
];

// Patterns that may match content but are commonly false-positives in lesson
// bodies (e.g., the literal documentation phrase "AWS_ACCESS_KEY_ID="). If
// a match is followed by a placeholder like <YOUR_KEY>, $VAR, ${VAR}, ..., or
// REDACTED, treat it as not-a-secret.
const PLACEHOLDER_TAIL = /^(\s*[<$]|\s*\.\.\.|\s*REDACTED|\s*\*+|\s*\[REDACTED\])/;

export function scanForSecrets(text: string): SecretMatch | null {
	for (const { label, regex } of SECRET_PATTERNS) {
		const m = text.match(regex);
		if (!m) continue;
		const start = m.index ?? 0;
		const tail = text.slice(start + m[0].length, start + m[0].length + 16);
		if (PLACEHOLDER_TAIL.test(tail)) continue;
		const ctxStart = Math.max(0, start - 20);
		const ctxEnd = Math.min(text.length, start + m[0].length + 20);
		const excerpt = text.slice(ctxStart, ctxEnd).replace(/\s+/g, " ");
		return { pattern: label, excerpt };
	}
	return null;
}

// --------------------------------------------------------------------------
// Bash command parsing
// --------------------------------------------------------------------------

export type MxWriteCandidate = {
	kind: "remember" | "create" | "note" | "comment";
	text: string;
	key?: string;
	/** MX_DB set inline or exported earlier in the same command. */
	db?: string;
};

/** Split a compound shell command on `;`, `&&`, `||`, and newlines. Pipes
 * are NOT split: `mx remember | xargs` etc. is nonsensical, and pipe
 * targets are reads.
 */
function splitSegments(command: string): string[] {
	const parts: string[] = [];
	let quote: "'" | '"' | null = null;
	let start = 0;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		// Backslashes are literal inside single quotes. Outside them, skip
		// escaped characters so '\\'' does not reopen a quote at the escape.
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (c === "\\") {
			i++;
			continue;
		}
		if (quote === '"') {
			if (c === '"') quote = null;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		const paired = (c === "&" || c === "|") && command[i + 1] === c;
		if (c === ";" || c === "\n" || paired) {
			parts.push(command.slice(start, i));
			if (paired) i++;
			start = i + 1;
		}
	}
	parts.push(command.slice(start));
	return parts;
}

/** True if the segment contains shell features that make literal-text
 * extraction unsafe (the rendered text may differ from the source).
 */
function isUnsafeSegment(segment: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < segment.length; i++) {
		const c = segment[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			continue;
		}
		if (c === "\\") {
			i++;
			continue;
		}
		if (quote === '"') {
			if (c === '"') quote = null;
			else if (c === "`" || (c === "$" && segment[i + 1] === "(")) return true;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "`" || (c === "$" && segment[i + 1] === "(")) return true;
		if (c === "<" && segment[i + 1] === "<") {
			let rest = segment.slice(i + 2);
			if (rest.startsWith("-")) rest = rest.slice(1);
			if (/^\s*['"]?\w/.test(rest)) return true;
		}
	}
	return false;
}

/** Quote-aware tokenizer. Handles single-quoted (literal), double-quoted
 * (with \" \\ escapes), and unquoted whitespace-separated tokens.
 */
export function tokenize(segment: string): string[] {
	const tokens: string[] = [];
	let i = 0;
	const n = segment.length;
	while (i < n) {
		// Skip whitespace
		while (i < n && /\s/.test(segment[i])) i++;
		if (i >= n) break;

		let token = "";
		while (i < n && !/\s/.test(segment[i])) {
			const c = segment[i];
			if (c === "'") {
				// Single-quoted: literal until next single quote
				const end = segment.indexOf("'", i + 1);
				if (end === -1) {
					token += segment.slice(i + 1);
					i = n;
				} else {
					token += segment.slice(i + 1, end);
					i = end + 1;
				}
			} else if (c === '"') {
				// Double-quoted: scan until next unescaped quote
				let j = i + 1;
				while (j < n) {
					if (segment[j] === "\\" && j + 1 < n) {
						const next = segment[j + 1];
						if (next === '"' || next === "\\" || next === "$" || next === "`") {
							token += next;
							j += 2;
							continue;
						}
						token += segment[j];
						j++;
						continue;
					}
					if (segment[j] === '"') break;
					token += segment[j];
					j++;
				}
				i = j + 1;
			} else if (c === "\\" && i + 1 < n) {
				token += segment[i + 1];
				i += 2;
			} else {
				token += c;
				i++;
			}
		}
		tokens.push(token);
	}
	return tokens;
}

const isMx = (token: string) => token === "mx" || token.endsWith("/mx");

/** Find the mx subcommand we care about within a token list. Returns the
 * subcommand name and the index of the mx token (so the caller can scan
 * args after it).
 */
function findMxSubcommand(tokens: string[]): { kind: MxWriteCandidate["kind"]; idx: number } | null {
	for (let i = 0; i < tokens.length - 1; i++) {
		if (!isMx(tokens[i])) continue;
		const sub = tokens[i + 1];
		if (sub === "remember" || sub === "create" || sub === "note" || sub === "comment") {
			return { kind: sub, idx: i };
		}
	}
	return null;
}

/** Extract the lesson/note/comment text and any --key flag from the args
 * following `mx <subcommand>`. The "text" is the first non-flag positional;
 * for `mx create`, also concatenate -d/--description.
 */
function extractCandidate(kind: MxWriteCandidate["kind"], args: string[]): MxWriteCandidate | null {
	let positional: string | undefined;
	let description: string | undefined;
	let key: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--key" && i + 1 < args.length) {
			key = args[++i];
			continue;
		}
		if (a.startsWith("--key=")) {
			key = a.slice("--key=".length);
			continue;
		}
		if ((a === "-d" || a === "--description") && i + 1 < args.length) {
			description = args[++i];
			continue;
		}
		if (a.startsWith("--description=")) {
			description = a.slice("--description=".length);
			continue;
		}
		// Other known flags that take a value (skip the value)
		if ((a === "--type" || a === "-t" || a === "--parent" || a === "--labels" || a === "-l" ||
			a === "-p" || a === "--priority" || a === "--title" || a === "--design" ||
			a === "--acceptance" || a === "--notes" || a === "--assignee" || a === "-a") && i + 1 < args.length) {
			i++;
			continue;
		}
		// Boolean flags or unknown long flags — skip
		if (a.startsWith("-")) continue;
		// First non-flag positional = text body
		if (positional === undefined) {
			positional = a;
			continue;
		}
		// Subsequent positionals on `mx note`/`mx comment` look like:
		//   mx note <id> "<text>"  → so the SECOND positional is the body
		// Adjust: if we already captured something that looks like an ID
		// (matches `mission-XXX(.N)?` or 8-char hex), treat the second
		// positional as the body.
		if ((kind === "note" || kind === "comment") &&
			/^(mission-[a-z0-9]+(\.\d+)?|[a-f0-9]{6,12})$/i.test(positional)) {
			positional = a;
		}
	}

	const text = [positional, description].filter(Boolean).join("\n").trim();
	if (!text) return null;
	return { kind, text, key };
}

const MX_DB_ASSIGN = /^MX_DB=(.*)$/;

/** Parse a bash command, return the FIRST safe-to-inspect mx write
 * candidate found. Returns null for: not-an-mx-write, unsafe segments,
 * empty-text writes. `db` is set when MX_DB is assigned inline before mx or
 * exported in an earlier segment.
 */
export function parseMxWrite(command: string): MxWriteCandidate | null {
	let exported: string | undefined;
	for (const seg of splitSegments(command)) {
		const trimmed = seg.trim();
		if (!trimmed) continue;
		const hasMxWrite = /(^|[\s/])mx\s+(remember|create|note|comment)\b/.test(trimmed);
		// If shell state may change the default store, don't guess its identity.
		if (/^unset\s.*\b(?:HOME|MX_DB)\b/.test(trimmed)) return null;
		if (!hasMxWrite && /^(?:HOME|MX_DB)=/.test(trimmed)) return null;
		if (/^export\s/.test(trimmed) && tokenize(trimmed).some(t => t.startsWith("HOME="))) return null;
		if (/^(?:cd|pushd|popd)(?:\s|$)/.test(trimmed) && !isAbsolute(defaultMxDb())) return null;
		if (/^export\s/.test(trimmed) && /\bMX_DB=/.test(trimmed)) {
			if (isUnsafeSegment(trimmed)) return null;
			for (const t of tokenize(trimmed)) {
				const m = t.match(MX_DB_ASSIGN);
				if (m) exported = m[1];
			}
			continue;
		}
		if (!hasMxWrite || isUnsafeSegment(trimmed)) continue;

		const tokens = tokenize(trimmed);
		const found = findMxSubcommand(tokens);
		if (!found) continue;
		const candidate = extractCandidate(found.kind, tokens.slice(found.idx + 2));
		if (!candidate) continue;
		const prefix = tokens.slice(0, found.idx);
		if (prefix.some(t => t.startsWith("HOME=")) ||
			(prefix.includes("env") && prefix.some(t => /^(-i|-u|--ignore-environment|--unset)(?:=|$)/.test(t)))) return null;
		const inline = prefix.map((t) => t.match(MX_DB_ASSIGN)?.[1]).filter((v) => v !== undefined).pop();
		const db = inline ?? exported;
		return db === undefined ? candidate : { ...candidate, db };
	}
	return null;
}

function formatDedupReject(dup: DuplicateResult, top: DuplicateMatch, candidate: MxWriteCandidate): string {
	const proposed = candidate.key ? ` --key ${candidate.key}` : "";
	const verdictLabel = dup.verdict === "merge" ? "merge candidate" : "likely duplicate";
	return [
		`🛑 remember-gate: blocked \`mx remember${proposed}\`: ${verdictLabel} of an existing lesson.`,
		``,
		`Existing lesson: \`${top.key}\` — score ${top.score.toFixed(3)} (verdict: ${dup.verdict}, tiers merge>=${dup.tiers.merge}/likely>=${dup.tiers.likely}).`,
		`> ${top.excerpt}`,
		``,
		`Recommended actions:`,
		`  • Update the existing lesson:  mx remember "<refined text>" --key ${top.key}`,
		`  • If this is genuinely distinct, refine the wording so it's not a near-duplicate, then retry.`,
		``,
		`To bypass this dedup gate: set MS_DEDUP_DISABLED=1 (mx still refuses secrets).`,
	].join("\n");
}

// --------------------------------------------------------------------------
// Register
// --------------------------------------------------------------------------

function usesConfiguredStore(candidate: MxWriteCandidate): boolean {
	return candidate.db === undefined ||
		(candidate.db === defaultMxDb() && !/[$`~]/.test(candidate.db));
}

function warn(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
	else process.stderr.write(`remember-gate: ${message}\n`);
}

export function registerRememberGate(pi: ExtensionAPI, maintainKnowledge?: () => void): void {
	const cfg = loadConfig();
	if (!cfg.enabled) return;

	const memory = createMemoryClient(pi.exec.bind(pi));
	let reconciliation = Promise.resolve();

	pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
		if (!cfg.dedupEnabled || !isToolCallEventType("bash", event)) return;
		const candidate = parseMxWrite(event.input.command ?? "");
		if (candidate?.kind !== "remember" || !usesConfiguredStore(candidate)) return;

		const checked = await memory.checkDuplicateStructured(candidate.text, {
			proposedKey: candidate.key,
			timeout: cfg.dedupTimeoutMs,
			cwd: ctx.cwd,
			signal: ctx.signal,
		});
		if (!checked.ok) {
			warn(ctx, `Duplicate check unavailable. Allowing mx remember: ${checked.error}`);
			return;
		}
		const { duplicate } = checked;
		const top = duplicate.matches[0];
		if (verdictBlocks(duplicate.verdict) && top) {
			return { block: true, reason: formatDedupReject(duplicate, top, candidate) };
		}
	});

	pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
		if (!isBashToolResult(event) || event.isError) return;
		const command = event.input.command;
		if (typeof command !== "string") return;
		const candidate = parseMxWrite(command);
		if (!candidate || !usesConfiguredStore(candidate)) return;
		if (candidate.kind !== "remember") {
			maintainKnowledge?.();
			return;
		}

		if (memoryEngine() !== "v2" || process.env.MS_KNOWLEDGE_MAINTENANCE_DISABLED === "1") return;

		// A remember already schedules reconciliation here, including when mx
		// generates the key. Don't also start the generic maintenance worker.
		const pending = reconciliation.then(async () => {
			let lessonPending = 0;
			const outcome = await trackedIndex(async () => {
				const result = await memory.reconcile({ cwd: ctx.cwd });
				const status = result.ok ? result.status : undefined;
				if (!result.ok || result.outcome !== "ok" || !status?.verified || status.pending !== 0 ||
					!status.source || status.checked !== status.source || !status.lesson_vectors || status.lesson_vectors.state === "invalid") {
					return { code: 1, stdout: "", stderr: result.error ?? "reconcile did not verify the index" };
				}
				lessonPending = status.lesson_vectors.pending;
				return { code: 0, stdout: "", stderr: "" };
			});
			if (!outcome.ok) {
				warn(ctx, `Lesson saved in mx, but memory reconciliation failed after ${outcome.attempts} attempts: ${outcome.error}. Retry with mx memory reconcile.`);
			} else if (lessonPending > 0) {
				warn(ctx, `Lesson saved in mx. Lesson vectors still pending: ${lessonPending}. Run mx memory reconcile with model assets to continue.`);
			}
		});
		reconciliation = pending.catch(() => {});
		await pending;
	});
}
