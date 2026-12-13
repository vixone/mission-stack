import { isBashToolResult, type ExtensionAPI, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { BriefSignal } from "./context-coordinator.ts";

function extractEntitiesFromBash(command: string): string[] {
	const entities: string[] = [];

	// k8s namespace
	const ns = command.match(/-n\s+(\S+)|--namespace[= ](\S+)/);
	if (ns) entities.push(ns[1] || ns[2]);

	// helm release name (helm upgrade/install RELEASE CHART)
	const helm = command.match(/helm\s+(?:upgrade|install)\s+(\S+)\s+(\S+)/);
	if (helm) entities.push(helm[1]);

	// terraform var-file
	const tfvars = command.match(/-var-file[= ](\S+)/);
	if (tfvars) entities.push(tfvars[1].replace(/.*\//, "").replace(/\.tfvars$/, ""));

	// repo directory under a common checkout root (paths or cd commands)
	const repo = command.match(REPO_DIR);
	if (repo) entities.push(repo[1]);

	// aws service (skip generic ones)
	const awsSvc = command.match(/aws\s+([a-z0-9-]+)\s/);
	if (awsSvc && !["configure", "sts", "s3", "sso"].includes(awsSvc[1])) {
		entities.push(`aws ${awsSvc[1]}`);
	}

	return entities;
}

/** First directory under a common checkout root, e.g. ~/src/<repo>/... */
const REPO_DIR = /\/(?:sandbox|src|code|projects|repos|git)\/([A-Za-z0-9][A-Za-z0-9._-]+)/;

function extractEntitiesFromPath(filePath: string): string[] {
	const entities: string[] = [];
	if (!filePath) return entities;

	const basename = filePath.split("/").pop() ?? "";

	// Key config filenames — include parent dir for disambiguation
	if (/^(kustomization|settings|values[_-]?\w*)\.ya?ml$/.test(basename)) {
		const parent = filePath.split("/").slice(-2, -1)[0] ?? "";
		entities.push(`${parent} ${basename}`.trim());
	}

	// Repo directory name
	const repoMatch = filePath.match(REPO_DIR);
	if (repoMatch) entities.push(repoMatch[1]);

	// Namespace-like directories
	const nsDir = filePath.match(/\/(arc-runners|arc-system|argocd|bootstrap)\//);
	if (nsDir) entities.push(nsDir[1]);

	// tfvars files
	if (filePath.endsWith(".tfvars")) {
		entities.push(basename.replace(/\.tfvars$/, ""));
	}

	return entities;
}

function extractEntities(event: ToolResultEvent): string[] {
	if (isBashToolResult(event)) {
		return typeof event.input.command === "string" ? extractEntitiesFromBash(event.input.command) : [];
	}
	const filePath = event.input.file_path ?? event.input.path;
	return typeof filePath === "string" ? extractEntitiesFromPath(filePath) : [];
}

export function registerFirstContact(pi: ExtensionAPI, brief: BriefSignal): void {
	if (process.env.MS_FIRST_CONTACT === "off") return;
	pi.on("tool_result", event => {
		if (event.isError) return;
		const [entity] = extractEntities(event);
		if (entity) brief("file", entity);
	});
}
