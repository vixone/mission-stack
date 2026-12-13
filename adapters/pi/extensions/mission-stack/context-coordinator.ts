import { recallIdentity, renderRecallHit, type RecallHit } from "./memory-contract.ts";

export const BRIEF_TYPE = "mission-memory-brief-v2";
export const BRIEF_TOKEN_LIMIT = 500;

/** Each block includes its own separators, citation and instructions. */
export function fitBriefing(rendered: string[], retainedTokens: number, count: (s: string) => number, budget = BRIEF_TOKEN_LIMIT): string[] {
	const fitted: string[] = [];
	let remaining = Math.min(BRIEF_TOKEN_LIMIT, budget) - retainedTokens;
	for (const block of rendered) {
		const tokens = count(block);
		if (tokens > remaining) continue;
		fitted.push(block);
		remaining -= tokens;
	}
	return fitted;
}

// OpenAI's supported text encodings are byte BPE: every token covers at least
// one input byte. Add 32 per custom user message for framing, even when Pi
// packs multiple blocks into one message. Unknown encodings get no briefing.
export function briefingCounter(model?: { provider: string; id: string }): ((s: string) => number) | undefined {
	if (!model || !["openai", "openai-codex"].includes(model.provider) || !/^(?:gpt-4o|gpt-4\.1|gpt-5)(?:[.-]|$)/.test(model.id)) return;
	return text => Buffer.byteLength(text, "utf8") + 32;
}

type BriefMessageView = { role: string; content?: unknown; customType?: unknown; toolName?: unknown; summary?: string };

export function isAutomaticBrief(message: { role: string }): boolean {
	return message.role === "custom" && "customType" in message && message.customType === BRIEF_TYPE;
}

export function briefProject(details: unknown): string | null | undefined {
	if (typeof details !== "object" || details === null || !("project" in details)) return;
	const { project } = details;
	if (project === null || (typeof project === "string" && project.trim())) return project;
}

function citations(text: string): string[] {
	return [...text.matchAll(/\[memory:([^\]\s]+)\]/g)].map(marker => marker[1]);
}

function briefBlocks(text: string): string[] {
	return [...text.matchAll(/<memory-brief>\n[\s\S]*?\n<\/memory-brief>\n?/g)].map(block => block[0]);
}

export function hasBriefMarkers(text: string): boolean {
	return text.includes("<memory-brief>") || citations(text).length > 0;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part: unknown) => {
		if (typeof part !== "object" || part === null || !("type" in part) || part.type !== "text" || !("text" in part)) return "";
		return typeof part.text === "string" ? part.text : "";
	}).join("\n");
}

export function planBriefing(hits: RecallHit[], messages: readonly BriefMessageView[], count: (s: string) => number, maxItems: number, budget = BRIEF_TOKEN_LIMIT): string {
	let retained = 0;
	const seen = new Set<string>();
	for (const message of messages) {
		const auto = isAutomaticBrief(message);
		const explicit = message.role === "toolResult" && "toolName" in message && message.toolName === "memory_search";
		const summary = message.role === "compactionSummary" || message.role === "branchSummary";
		if (!auto && !explicit && !summary) continue;
		const text = summary ? message.summary ?? "" : messageText(message.content);
		if (auto) retained += count(text);
		if (summary) {
			const blocks = briefBlocks(text);
			const remainder = blocks.reduce((rest, block) => rest.replace(block, ""), text);
			// A citation outside a complete block may refer to a paraphrase. Its
			// boundaries are unknown, so charge the whole summary in that case.
			retained += hasBriefMarkers(remainder) ? count(text) : blocks.reduce((sum, block) => sum + count(block), 0);
		}
		for (const citation of citations(text)) seen.add(citation);
	}
	const blocks: string[] = [];
	for (const hit of hits) {
		const key = recallIdentity(hit);
		if (seen.has(key) || !hit.claim.trim() || !hit.source.trim()) continue;
		seen.add(key);
		blocks.push(`<memory-brief>\nVerify this guidance before acting.\n${renderRecallHit(hit)}\n</memory-brief>\n`);
	}
	return fitBriefing(blocks, retained, count, budget).slice(0, maxItems).join("");
}

export type SignalSource = "prompt" | "focus" | "repo" | "file" | "tool" | "error";
export type BriefSignal = (source: SignalSource, query: string) => void;
