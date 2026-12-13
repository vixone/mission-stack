import { lstatSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ContextEvent, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { defaultMxDb } from "../../../../lib/mx-store.ts";
import { BRIEF_TYPE, briefProject, briefingCounter, hasBriefMarkers, isAutomaticBrief, planBriefing, type BriefSignal, type SignalSource } from "./context-coordinator.ts";
import { getFocusedMission } from "./focus-land.ts";
import { createMemoryClient, resolveMemoryProject } from "./memory-client.ts";
import { scanForSecrets } from "./remember-gate.ts";
import { loadStackConfig } from "./stack-config.ts";

const DEADLINE_MS = 350;
const priority: SignalSource[] = ["error", "tool", "file", "prompt", "focus", "repo"];
type Message = ContextEvent["messages"][number];
type Project = string | null | undefined; // undefined means unresolved or disabled

function isSummary(message: Message) {
	return message.role === "compactionSummary" || message.role === "branchSummary";
}

function scopeFilter(ctx: ExtensionContext, project: Project) {
	const session = ctx.sessionManager;
	const path = session.getBranch();
	const unsafe = new Map<string, boolean>();
	const allowed = (details: unknown) => project !== undefined && briefProject(details) === project;

	function containsHiddenBrief(entry: SessionEntry): boolean {
		if (entry.type === "custom_message") return entry.customType === BRIEF_TYPE && !allowed(entry.details);
		if (entry.type !== "compaction" && entry.type !== "branch_summary") return false;
		const cached = unsafe.get(entry.id);
		if (cached !== undefined) return cached;
		// Default to hidden while walking provenance, including malformed cycles.
		unsafe.set(entry.id, true);
		let sources: SessionEntry[];
		if (entry.type === "compaction") {
			const ancestors = entry.parentId ? session.getBranch(entry.parentId) : [];
			const cut = ancestors.findIndex(source => source.id === entry.firstKeptEntryId);
			sources = cut < 0 ? ancestors : ancestors.slice(0, cut);
			// Pi can fold the preceding summary in even when its entry is after the cut.
			const prior = ancestors.findLast(source => source.type === "compaction");
			if (prior) sources.push(prior);
		} else {
			const kept = new Set(entry.parentId ? session.getBranch(entry.parentId).map(source => source.id) : []);
			sources = session.getBranch(entry.fromId).filter(source => !kept.has(source.id));
		}
		const hidden = sources.some(containsHiddenBrief);
		unsafe.set(entry.id, hidden);
		return hidden;
	}

	return (message: Message): boolean => {
		if (isAutomaticBrief(message)) return "details" in message && allowed(message.details);
		if (!isSummary(message)) return true;
		const entries = path.filter(entry => Date.parse(entry.timestamp) === message.timestamp && (
			(message.role === "compactionSummary" && entry.type === "compaction" && entry.tokensBefore === message.tokensBefore) ||
			(message.role === "branchSummary" && entry.type === "branch_summary" && entry.fromId === message.fromId)
		));
		// A native summary can paraphrase a brief without retaining any marker.
		// Do not send a mixed summary if any of its sources are out of scope.
		return !entries.some(containsHiddenBrief) && (entries.length > 0 || !hasBriefMarkers(message.summary));
	};
}

// Automatic briefs require a local index. mx verifies it on lookup.
function hasRecallStore(cwd: string): boolean {
	try {
		const sourcePath = realpathSync(resolve(cwd, defaultMxDb()));
		const source = statSync(sourcePath);
		const index = lstatSync(join(`${sourcePath}.memory-rust-v1`, "index.db"));
		return source.isFile() && source.size > 0 && index.isFile() && index.size > 0;
	} catch {
		return false;
	}
}

export function createBriefDelivery(pi: ExtensionAPI, enabled: boolean) {
	const exec = pi.exec.bind(pi);
	const memory = createMemoryClient(exec);
	const config = loadStackConfig();
	const signals = new Map<SignalSource, string>();
	let focusQuery: string | null = null;
	let active: AbortController | undefined;
	const submit: BriefSignal = (source, query) => {
		if (query.trim() && !scanForSecrets(query)) signals.set(source, query.trim().slice(0, 1000));
	};

	function focus(query: string | null) {
		active?.abort();
		signals.clear();
		focusQuery = query;
	}

	async function propose(ctx: ExtensionContext, messages: () => readonly Message[]) {
		const count = briefingCounter(ctx.model);
		if (!enabled || config.tokenBudget === 0 || !count || active || ctx.signal?.aborted) return;
		const queries = [...new Set(priority.flatMap(source => signals.get(source) ?? []))];
		signals.clear();
		if (queries.length === 0 || !hasRecallStore(ctx.cwd)) return;
		const controller = new AbortController();
		active = controller;
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
		const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
		const cancelled = new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
		const mission = getFocusedMission(ctx.sessionManager.getBranch())?.id;
		const leaf = ctx.sessionManager.getLeafId();
		const opts = { cwd: ctx.cwd, signal, timeout: DEADLINE_MS, mission };
		try {
			return await Promise.race([cancelled, (async () => {
				const scope = await resolveMemoryProject(exec, opts);
				if (!scope.ok || signal.aborted) return;
				for (const query of queries) {
					const result = await memory.lookup(query, { ...opts, mission: undefined, project: scope.project ?? "", mode: "brief", noModel: true });
					if (signal.aborted || leaf !== ctx.sessionManager.getLeafId()) return;
					if (!result.ok || result.outcome !== "ok") continue;
					const candidates = result.hits.filter(hit => !hit.project || hit.project === scope.project);
					const visible = messages().filter(scopeFilter(ctx, scope.project));
					const content = planBriefing(candidates, visible, count, config.maxItemsPerSelection, config.tokenBudget);
					if (content) return { customType: BRIEF_TYPE, content, display: false, details: { project: scope.project } };
				}
			})()]);
		} finally {
			clearTimeout(timer);
			active = undefined;
		}
	}

	return { focus, submit, register() {
		pi.on("session_shutdown", () => focus(null));
		pi.on("session_before_tree", () => { active?.abort(); });
		pi.on("session_compact", () => { active?.abort(); signals.clear(); });
		pi.on("context", async (event, ctx) => {
			if (!event.messages.some(message => isAutomaticBrief(message) || isSummary(message))) return;
			const withoutBriefs = event.messages.filter(scopeFilter(ctx, undefined));
			if (withoutBriefs.length === event.messages.length) return;
			let project: Project;
			if (enabled && config.tokenBudget > 0 && briefingCounter(ctx.model) && !ctx.signal?.aborted && hasRecallStore(ctx.cwd)) {
				const session = ctx.sessionManager;
				const leaf = session.getLeafId();
				const mission = getFocusedMission(session.getBranch())?.id;
				const signal = AbortSignal.any([AbortSignal.timeout(DEADLINE_MS), ...(ctx.signal ? [ctx.signal] : [])]);
				const scope = await resolveMemoryProject(exec, { cwd: ctx.cwd, mission, timeout: DEADLINE_MS, signal });
				if (scope.ok && !signal.aborted && leaf === session.getLeafId()) project = scope.project;
			}
			return { messages: project === undefined ? withoutBriefs : event.messages.filter(scopeFilter(ctx, project)) };
		});
		pi.on("before_agent_start", async (_event, ctx) => {
			if (focusQuery) submit("focus", focusQuery);
			const message = await propose(ctx, () => ctx.sessionManager.buildSessionProjection().messages);
			if (message) return { message };
		});
		pi.on("turn_end", async (event, ctx) => {
			if (event.outcome !== "completed" || (event.toolResults.length === 0 && !event.continue)) {
				signals.clear();
				return;
			}
			const message = await propose(ctx, () => [...event.context.contextMessages, ...event.context.pendingMessages]);
			if (message) return { entries: [...event.entries, { type: "custom_message", ...message }] };
		});
	} };
}
