/** Native Pi tools for explicit recall, archive and duplicate checks. */

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createMemoryClient, resolveMemoryProject, type RecallMode, type SearchOptions } from "./memory-client.ts";
import { renderRecallHit, verdictBlocks, type DuplicateResult, type RecallHit } from "./memory-contract.ts";
import { openStore } from "../../../../lib/mx-store.ts";
import { getFocusedMission } from "./focus-land.ts";

// --------------------------------------------------------------------------
// Config
// --------------------------------------------------------------------------

type ToolsConfig = {
	enabled: boolean;
	timeoutMs: number;
};

function loadConfig(): ToolsConfig {
	const enabled = process.env.MS_MEMORY_TOOLS_DISABLED !== "1";
	const raw = process.env.MS_MEMORY_TOOL_TIMEOUT_MS;
	let timeoutMs = 10_000;
	if (raw) {
		const n = Number.parseInt(raw, 10);
		if (Number.isFinite(n) && n >= 500 && n <= 60_000) timeoutMs = n;
	}
	return { enabled, timeoutMs };
}

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

/** Standard "no results" surface for empty graphs / no-hit queries.
 * Keeps the tool output predictable so the agent can branch on it. */
const EMPTY_MARKER = "_No relevant prior art found in the memory graph._";

function renderDuplicate(duplicate: DuplicateResult): string {
	if (duplicate.verdict === "none") return "No similar lessons found.";
	const top = duplicate.matches[0];
	return [
		duplicate.exact_key
			? `Existing key: \`${duplicate.exact_key.key}\`. Update it in place.`
			: `Duplicate verdict: ${duplicate.verdict}.`,
		...duplicate.matches.map(hit => `- ${hit.tier} (${hit.score.toFixed(3)}) \`${hit.key}\`\n  ${hit.excerpt}`),
		top && verdictBlocks(duplicate.verdict) ? `Update \`${top.key}\` instead of creating a new key.` : "",
	].filter(Boolean).join("\n\n");
}

async function renderRelatedMissions(
	hits: RecallHit[], project: string | null, exec: Parameters<typeof resolveMemoryProject>[0], options: SearchOptions,
): Promise<string> {
	if (!hits.length) return "";
	const store = openStore();
	const groups = new Map<string, { title: string; sources: Set<string> }>();
	for (const hit of hits) {
		if ((project !== null && hit.project !== project) || hit.revision !== 0) continue;
		let id = hit.source === `issue:${hit.id}` ? hit.id :
			hit.source === `comment:${hit.id}` ? store.knowledgeCommentIssue(hit.id) : null;
		const visited = new Set<string>();
		while (id && !visited.has(id)) {
			visited.add(id);
			const issue = store.showIssue(id);
			if (!issue) break;
			if (issue.issue_type === "epic") {
				let group = groups.get(id);
				if (!group) {
					group = { title: issue.title, sources: new Set<string>() };
					groups.set(id, group);
				}
				group.sources.add(hit.source);
				break;
			}
			id = issue.parent;
		}
	}
	// A child can be associated with a project even when its epic isn't.
	// Unassociated sessions search every project and label each epic instead.
	const rows = await Promise.all([...groups].map(async ([id, group]) => {
		const scope = await resolveMemoryProject(exec, { ...options, mission: id }, false);
		if (!scope.ok) throw new Error(scope.error);
		if (project !== null && scope.project !== project) return "";
		const label = project === null && scope.project ? ` [${scope.project}]` : "";
		return `### ${id}: ${group.title}${label}\nMatches: ${[...group.sources].join(", ")}`;
	}));
	return rows.filter(Boolean).join("\n\n");
}

// --------------------------------------------------------------------------
// Register
// --------------------------------------------------------------------------

export function registerMemoryTools(pi: ExtensionAPI): void {
	const cfg = loadConfig();
	if (!cfg.enabled) return;

	const exec = pi.exec.bind(pi);
	const memory = createMemoryClient(exec);
	async function lookup(ctx: ExtensionContext, query: string, mode: RecallMode, options: SearchOptions, diagnostic?: boolean) {
		const mission = getFocusedMission(ctx?.sessionManager?.getBranch() ?? [])?.id;
		const scope = await resolveMemoryProject(exec, { ...options, cwd: ctx?.cwd, mission });
		if (!scope.ok) return scope;
		// No association: archive searches every project and labels each hit.
		const allProjects = !scope.project && mode === "archive";
		const project = scope.project ?? "";
		const result = await memory.lookup(query, { ...options, mode, cwd: ctx.cwd, project, diagnostic, allProjects });
		return result.ok ? { ...result, project: allProjects ? null : project } : result;
	}

	async function explicit(label: string, ctx: ExtensionContext, query: string, mode: RecallMode, options: SearchOptions,
		diagnostic?: boolean,
		formatHits?: (hits: RecallHit[], project: string | null) => Promise<string>) {
		const result = await lookup(ctx, query, mode, options, diagnostic);
		if (!result.ok || result.outcome === "unavailable" || result.outcome === "error") {
			const error = result.error ?? "mx memory unavailable";
			return { content: [{ type: "text" as const, text: `${label} failed: ${error}` }], details: { error }, isError: true };
		}
		const text = formatHits ? await formatHits(result.hits, result.project) : result.hits.map(hit => mode === "archive"
			? `${hit.id}${hit.title ? `: ${hit.title}` : ""}${result.project === null && hit.project ? ` [${hit.project}]` : ""}\n${hit.claim}\nSource: ${hit.source}`
			: renderRecallHit(hit)).join("\n\n");
		const notice = result.outcome === "degraded" ? `Memory recall degraded${result.error ? `: ${result.error}` : "."}` : "";
		const diagnostics = diagnostic ? result.diagnostics?.map(({ id, reason, terms, coverage, cosine }) =>
			`${id}: ${reason}${terms === undefined ? "" : `, terms=${terms}`}${coverage === undefined ? "" : `, coverage=${coverage}`}${cosine === undefined ? "" : `, cosine=${cosine}`}`,
		).join("\n") : undefined;
		return {
			content: [{ type: "text" as const, text: [notice, text, diagnostics].filter(Boolean).join("\n\n") || EMPTY_MARKER }],
			details: diagnostic ? result : { outcome: result.outcome },
		};
	}

	pi.registerTool({
		name: "memory_search",
		label: "Memory · Search",
		description:
			"Find scoped guidance to verify. Use archive mode for historical missions, tickets and lessons, including exact IDs.",
		promptSnippet:
			"Find relevant guidance or explicitly search historical evidence.",
		promptGuidelines: [
			"Use memory_search when past evidence could change your next step.",
			"Cite hits inline (\"per `<key>`, ...\") when you act on them so the user can see retrieval was useful.",
		],
		parameters: Type.Object({
			query: Type.String({
				description: "Free-text query. Be specific (concrete error / topic / domain), not just one keyword.",
			}),
			mode: Type.Optional(Type.Union([Type.Literal("recall"), Type.Literal("archive")])),
			diagnostic: Type.Optional(Type.Boolean()),
			domain: Type.Optional(
				Type.String({
					description:
						"Optional domain filter (e.g. arc, argocd, acm, eks, terraform, karpenter, kubernetes, keda, helm, networking, mq, memory, pi, bd, git, docker).",
				}),
			),
			type_filter: Type.Optional(
				Type.String({
					description:
						"Filter by node type: lesson | finding | decision | action | all. Default: all.",
				}),
			),
		}),
		executionMode: "parallel",
		async execute(_id, params, signal, _update, ctx) {
			const typeFilter = params.type_filter === "all" ? undefined : params.type_filter;
			const options = { domain: params.domain, typeFilter, timeout: cfg.timeoutMs, signal: signal ?? undefined };
			const mode = params.mode ?? (typeFilter && typeFilter !== "lesson" ? "archive" : "recall");
			return explicit("memory_search", ctx, params.query, mode, options, params.diagnostic);
		},
	});

	pi.registerTool({
		name: "memory_check_duplicate",
		label: "Memory · Check Duplicate",
		description:
			"Before running `mx remember`, check if a similar lesson already exists. Returns a duplicate verdict from calibrated tiers: >=0.96 merge, >=0.93 likely duplicate, >=0.90 related-but-distinct, else none. This is the SAME passage comparison and verdict the remember-gate enforces, so a 'merge'/'likely' verdict here is exactly what the gate blocks. If a duplicate fires, update the existing key instead of creating a new one (`mx remember '...' --key <existing>`).",
		promptSnippet:
			"Pre-`mx remember` duplicate check; suggest `--key <existing>` updates over near-duplicate creation.",
		promptGuidelines: [
			"Always call memory_check_duplicate before `mx remember` for new lessons. The remember-gate blocks merge/likely-duplicate verdicts anyway, but checking first lets you choose the existing key cleanly.",
		],
		parameters: Type.Object({
			text: Type.String({
				description: "The lesson body you're about to store (what you'd pass to `mx remember`).",
			}),
			proposed_key: Type.Optional(
				Type.String({
					description: "The key you'd use for `mx remember --key`. Used to exclude self-matches when updating.",
				}),
			),
		}),
		executionMode: "parallel",
		async execute(_id, params, signal, _update, ctx) {
			const result = await memory.checkDuplicateStructured(params.text, {
				proposedKey: params.proposed_key,
				timeout: cfg.timeoutMs,
				signal: signal ?? undefined,
				cwd: ctx.cwd,
			});
			if (!result.ok) {
				return {
					content: [{ type: "text", text: `Duplicate check unavailable: ${result.error}` }],
					details: { error: result.error },
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: renderDuplicate(result.duplicate) }],
				details: { duplicate: result.duplicate },
			};
		},
	});

	pi.registerTool({
		name: "memory_related_missions",
		label: "Memory · Related Missions",
		description:
			"Search mission history for prior work on a topic. Uses the associated project, or every project when none is associated. Use for historical context, not durable guidance.",
		promptSnippet:
			"Find past missions related to a topic before starting overlapping work.",
		parameters: Type.Object({
			query: Type.String({
				description: "Describe the work or topic. Plain language; no keywords-only.",
			}),
		}),
		executionMode: "parallel",
		async execute(_id, params, signal, _update, ctx) {
			const options = { timeout: cfg.timeoutMs, signal: signal ?? undefined };
			return explicit("memory_related_missions", ctx, params.query, "archive", options, undefined,
				(hits, project) => renderRelatedMissions(hits, project, exec, { ...options, cwd: ctx.cwd }));
		},
	});
}
