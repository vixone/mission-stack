import { isBashToolResult, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BriefSignal } from "./context-coordinator.ts";

const READ_ONLY_COMMANDS = /^\s*(cat|ls|find|grep|rg|head|tail|wc|file|stat|du|df|which|type|echo|printf|date|whoami|id|pwd|env|printenv|jq|yq|column|sort|uniq|tr|cut|awk|sed\s+-n)\b/;

function extractErrorContext(command: string, output: string): string | null {
	// Skip very short or empty output
	if (!output || output.length < 20) return null;

	// Skip multi-line scripts (same as mutation guard)
	const lines = command.trim().split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
	if (lines.length > 6) return null;

	// Skip read-only commands — their failures are never knowledge-graph-worthy
	const lastCmd = lines[lines.length - 1] ?? command;
	if (READ_ONLY_COMMANDS.test(lastCmd)) return null;

	// Route by command context first to avoid cross-matching
	const isTerraform = /terraform\s/i.test(command);
	const isKubectl = /kubectl\s/i.test(command);
	const isGit = /git\s+(push|pull|merge|rebase|branch|checkout)/i.test(command);
	const isHelm = /helm\s/i.test(command);
	const isAws = /aws\s+\w/i.test(command);

	// Terraform errors (│ prefix from terraform output)
	if (isTerraform) {
		const tfError = output.match(/│?\s*Error:\s*(.+?)(?:\n|$)/i);
		if (tfError) {
			const parts: string[] = ["terraform"];
			// Add resource type if present
			const resource = output.match(/resource\s+"([^"]+)"/i);
			if (resource) parts.push(resource[1]);
			// Add variable name if present
			const varName = output.match(/variable\s+"([^"]+)"/i);
			if (varName) parts.push(varName[1]);
			// Add error summary
			parts.push(tfError[1]);
			// Grab additional context lines (│ prefixed, non-empty)
			const contextLines = output.match(/│\s+(.{10,80})/g);
			if (contextLines) {
				// Take last 2 context lines (usually the most specific)
				const useful = contextLines
					.map(l => l.replace(/^│\s+/, "").trim())
					.filter(l => !l.startsWith("on ") && !l.match(/^\d+:/))
					.slice(-2);
				parts.push(...useful);
			}
			return parts.join(" ").slice(0, 250);
		}
	}

	// kubectl errors
	if (isKubectl) {
		const k8sError = output.match(/error[:\s]+(.+?)(?:\n|$)/i);
		if (k8sError) return `kubernetes ${k8sError[1]}`.slice(0, 200);
	}

	// git errors
	if (isGit) {
		const gitError = output.match(/(?:error|fatal|rejected):\s*(.+?)(?:\n|$)/i);
		if (gitError) return `git ${gitError[1]}`.slice(0, 200);
	}

	// helm errors
	if (isHelm) {
		const helmError = output.match(/Error:\s*(.+?)(?:\n|$)/i);
		if (helmError) return `helm ${helmError[1]}`.slice(0, 200);
	}

	// AWS CLI errors
	if (isAws) {
		const awsError = output.match(/(?:An error occurred|InvalidParameter|AccessDenied|ValidationError)\s*\(?([^)\n]+)\)?[:\s]*(.+?)(?:\n|$)/i);
		if (awsError) return `AWS ${awsError[1]} ${awsError[2]}`.slice(0, 200);
	}

	// Python errors — skip trivial dependency issues, reformulate others
	const isPython = /python[23]?\s/i.test(command) || /\.py\b/.test(command);
	if (isPython) {
		// ModuleNotFoundError / ImportError with "No module named" = pip install, never useful
		if (/ModuleNotFoundError|No module named/i.test(output)) return null;
		const pyError = output.match(/(AttributeError|TypeError|FileNotFoundError|PermissionError|ValueError|KeyError|RuntimeError|ImportError):\s*(.+?)(?:\n|$)/);
		if (pyError) return `python ${pyError[1]} ${pyError[2]}`.slice(0, 200);
	}

	// Generic: use last meaningful error line + command base
	const lastLines = output.trim().split("\n").filter(l => l.trim()).slice(-3);
	const errorLine = lastLines.find(l => /error|fail|denied|invalid|cannot|unable/i.test(l)) ?? lastLines.pop() ?? "";
	if (errorLine.length > 15) {
		const baseCmd = command.match(/(?:^|\|\s*|&&\s*)([a-z][a-z0-9_-]+)/i)?.[1] ?? "";
		return `${baseCmd} ${errorLine}`.slice(0, 200);
	}

	return null;
}

// --------------------------------------------------------------------------
// Trigger 1: Mutation guard — mutating command patterns
// --------------------------------------------------------------------------
const MUTATING_PATTERNS: { regex: RegExp; extractor: (cmd: string) => string | null }[] = [
	{
		// kubectl apply/delete/annotate/patch/create/scale/rollout
		regex: /kubectl\s+(apply|delete|annotate|patch|create|scale|rollout|replace|label|taint)/,
		extractor: (cmd) => {
			const ns = cmd.match(/-n\s+(\S+)|--namespace[= ](\S+)/);
			const resource = cmd.match(/(?:apply|delete|annotate|patch|create|scale|rollout|replace|label|taint)\s+(\S+)/);
			const parts: string[] = [];
			if (ns) parts.push(ns[1] || ns[2]);
			if (resource) parts.push(resource[1]);
			// Also grab -f filename for apply
			const file = cmd.match(/-f\s+(\S+)/);
			if (file) parts.push(file[1].replace(/.*\//, "").replace(/\.(ya?ml|json)$/, ""));
			return parts.length > 0 ? parts.join(" ") : null;
		},
	},
	{
		// helm upgrade/install/uninstall/rollback
		regex: /helm\s+(upgrade|install|uninstall|rollback)/,
		extractor: (cmd) => {
			const ns = cmd.match(/-n\s+(\S+)|--namespace[= ](\S+)/);
			// helm upgrade RELEASE CHART
			const parts = cmd.match(/helm\s+\w+\s+(\S+)\s+(\S+)/);
			const pieces: string[] = [];
			if (ns) pieces.push(ns[1] || ns[2]);
			if (parts) {
				pieces.push(parts[1]); // release name
				pieces.push(parts[2].replace(/.*\//, "")); // chart name
			}
			return pieces.length > 0 ? pieces.join(" ") : null;
		},
	},
	{
		// terraform apply/destroy/import
		regex: /terraform\s+(apply|destroy|import)/,
		extractor: (cmd) => {
			// Try to get the tfvars file or resource
			const tfvars = cmd.match(/-var-file[= ](\S+)/);
			const resource = cmd.match(/import\s+(\S+)/);
			if (tfvars) return tfvars[1].replace(/.*\//, "").replace(/\.tfvars$/, "");
			if (resource) return resource[1];
			// Fall back to directory name
			return "terraform infrastructure";
		},
	},
	// NOTE: `mx remember` is intentionally NOT in this list. Dedup is the
	// agent's job via `memory_check_duplicate` (calibrated merge/likely/related verdict).
	// memory-guard's generic `memory_search` returned tangential 0.66 hits —
	// pure noise. See the memory skill "Before mx remember".
	{
		// argocd app sync/delete/set/patch
		regex: /argocd\s+app\s+(sync|delete|set|patch|create)/,
		extractor: (cmd) => {
			const app = cmd.match(/app\s+\w+\s+(\S+)/);
			return app ? `argocd ${app[1]}` : "argocd application";
		},
	},
	{
		// aws iam — role/policy mutations
		regex: /aws\s+iam\s+(create-role|attach-role-policy|put-role-policy|create-policy|update-assume-role)/,
		extractor: (cmd) => {
			const role = cmd.match(/--role-name\s+(\S+)/);
			const policy = cmd.match(/--policy-arn\s+(\S+)/);
			const parts: string[] = ["IAM role"];
			if (role) parts.push(role[1]);
			if (policy) parts.push(policy[1].replace(/.*\//, ""));
			return parts.join(" ");
		},
	},
	{
		// aws eks — cluster/nodegroup/addon mutations
		regex: /aws\s+eks\s+(create|update|delete|associate)/,
		extractor: (cmd) => {
			const cluster = cmd.match(/--cluster-name\s+(\S+)/);
			const resource = cmd.match(/eks\s+(\S+)/);
			const parts: string[] = ["EKS"];
			if (resource) parts.push(resource[1]);
			if (cluster) parts.push(cluster[1]);
			return parts.join(" ");
		},
	},
];

function extractSearchQuery(command: string): string | null {
	// Skip multi-line scripts (loops, heredocs, functions) — they often
	// contain mutating keywords inside read-only audit scripts. Only fire
	// on direct single-command invocations.
	const lines = command.trim().split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
	if (lines.length > 4) return null;

	for (const { regex, extractor } of MUTATING_PATTERNS) {
		if (regex.test(command)) {
			return extractor(command);
		}
	}
	return null;
}

export function registerMemoryGuard(pi: ExtensionAPI, brief: BriefSignal): void {
	pi.on("tool_result", event => {
		if (!isBashToolResult(event)) return;
		const command = event.input.command;
		if (typeof command !== "string" || !command) return;
		const output = event.isError
			? event.content.flatMap(part => part.type === "text" ? part.text : []).join("\n")
			: "";
		const query = event.isError ? extractErrorContext(command, output) : extractSearchQuery(command);
		if (query) brief(event.isError ? "error" : "tool", query);
	});
}
