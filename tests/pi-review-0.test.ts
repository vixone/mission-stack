import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";

const resolverPath = "../scripts/resolve-installed-pi.mjs";
const { resolveInstalledPi }: { resolveInstalledPi(options: { repo: string }): { version: string; declaration: string } } = await import(resolverPath);
const repo = dirname(import.meta.dirname);
const briefType = "mission-memory-brief-v2";
const prompt = "Review the cassette validation procedure.";
const block = `<memory-brief>\n${"a".repeat(272)} [memory:old@1]\n</memory-brief>\n`;

test("installed Pi mission-stack briefing hooks", async t => {
	let runtime: ReturnType<typeof resolveInstalledPi>;
	try {
		runtime = resolveInstalledPi({ repo });
	} catch (error) {
		if (process.env.PI_RUNTIME_ROOT) throw error;
		t.skip("Set PI_RUNTIME_ROOT to an installed Pi SDK to run this integration test");
		return;
	}
	const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(pathToFileURL(join(dirname(runtime.declaration), "index.js")).href);
	const aiUrl = execFileSync(process.execPath, ["--input-type=module", "-e",
		'process.stdout.write(import.meta.resolve("@earendil-works/pi-ai"))'], { cwd: dirname(runtime.declaration), encoding: "utf8" });
	const ai: typeof import("@earendil-works/pi-ai") = await import(aiUrl);
	t.diagnostic(`Pi ${runtime.version}`);

	await t.test("the local package discovers its public extensions and skills", async t => {
		const dir = mkdtempSync(join(tmpdir(), "pi-public-package-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const checkout = join(realpathSync(dir), "checkout");
		mkdirSync(checkout);
		for (const path of ["package.json", "adapters", "contracts", "lib", "skills"]) {
			cpSync(join(repo, path), join(checkout, path), { recursive: true });
		}
		const loader = new sdk.DefaultResourceLoader({
			cwd: dir, agentDir: dir, noContextFiles: true,
			settingsManager: sdk.SettingsManager.inMemory({ packages: [checkout] }),
		});
		await loader.reload();
		const { errors, extensions } = loader.getExtensions();
		assert.deepEqual(errors, []);
		assert.deepEqual(extensions.map(extension => extension.path).sort(),
			["mission-goal", "mission-stack", "mission-workflow"].map(name => join(checkout, "adapters", "pi", "extensions", name, "index.ts")));
		assert.deepEqual(loader.getSkills().skills.map(skill => skill.name).sort(),
			["grill-me", "memory", "mission-debug", "mission-execute", "mission-wayfinder", "missions"]);
	});

	async function fixture(t: TestContext, env: Record<string, string>, seed?: (sm: ReturnType<typeof sdk.SessionManager.inMemory>) => void) {
		const dir = mkdtempSync(join(tmpdir(), "pi-review-0-"));
		const marker = join(dir, ".pi", "state");
		const state = join(dir, "mx.db.memory-rust-v1");
		mkdirSync(marker, { recursive: true });
		mkdirSync(state, { recursive: true });
		writeFileSync(join(marker, "memory-engine"), "v2\n", { mode: 0o600 });
		// Model an unassociated directory without letting Pi invoke host Git.
		writeFileSync(join(dir, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
		const settings = {
			HOME: dir, PI_CODING_AGENT_DIR: dir, MX_DB: join(dir, "mx.db"),
			// No host Git configuration or unrelated executables in the fixture.
			PATH: dir,
			MX_BIN: join(dir, "mx"),
			MS_MEMORY_ENGINE: "v2", MS_KNOWLEDGE_MAINTENANCE_DISABLED: "1", MS_CONTEXT_COORDINATOR_DISABLED: "0",
			MS_MEMORY_MODE: "layered", MS_AUTO_INJECT_ENABLED: "1", MS_AUTO_INJECT_MIN_PROMPT_CHARS: "20",
			MS_AUTO_INJECT_SKIP_AFTER_FOCUS_MS: "0", MS_CONTEXT_TOKEN_BUDGET: "500", ...env,
		};
		const saved = Object.entries(settings).map(([key, value]) => {
			const old = process.env[key];
			process.env[key] = value;
			return [key, old] as const;
		});
		t.after(() => {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		});
		for (const path of [settings.MX_DB, join(state, "index.db")]) {
			const db = new DatabaseSync(path);
			db.exec("create table fixture (id integer)");
			db.close();
		}
		const hit = { revision: 1, claim: "Verify the cassette boundary." + "x".repeat(66), rationale: "", applies_when: "", source: "fixture", kind: "lesson" };
		const hits = (ids: string[], project?: string) => JSON.stringify({ contract_version: "memory-v2", outcome: "ok", hits: ids.map(id => ({ ...hit, id, project })) });
		writeFileSync(settings.MX_BIN, `#!/bin/sh
if [ "$1 $2 $3" = 'knowledge resolve --mission' ]; then
  case "$4" in
    mission-aaa) printf '%s' '{"project":"a"}' ;;
    mission-bbb) printf '%s' '{"project":"b"}' ;;
    *) exit 1 ;;
  esac
  exit
fi
[ "$1 $2 $3" = 'memory lookup --mode' ] || exit 1
[ "$4" = brief ] || exit 1
case "$8" in
a) printf '%s' '${hits(["old", "fresh"], "a")}' ;;
b) printf '%s' '${hits(["fresh"], "b")}' ;;
*) printf '%s' '${hits(["old", "fresh"])}' ;;
esac
`, { mode: 0o700 });
		// Prime the fixture executables before starting the brief's 350 ms budget.
		for (const executable of [join(dir, "git"), settings.MX_BIN]) {
			assert.equal(spawnSync(executable).status, 1, executable);
		}
		const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store"), allowModelNetwork: false, refreshOnCreate: false });
		const faux = ai.fauxProvider({ provider: "openai", tokensPerSecond: 1000000, models: [{ id: "gpt-5-fixture" }, { id: "unknown-fixture" }] });
		modelRuntime.registerNativeProvider(faux.provider);
		const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, noExtensions: true,
			noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
			additionalExtensionPaths: [join(repo, "adapters/pi/extensions/mission-stack/index.ts")] });
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const sm = sdk.SessionManager.inMemory();
		seed?.(sm);
		const { session } = await sdk.createAgentSession({ cwd: dir, agentDir: dir, modelRuntime,
			model: faux.getModel(), resourceLoader: loader, sessionManager: sm, noTools: "builtin" });
		const errors: unknown[] = [];
		t.after(() => session.dispose());
		await session.bindExtensions({ onError: error => errors.push(error) });
		const run = async () => {
			let transcript: string | undefined;
			faux.setResponses([context => {
				transcript = JSON.stringify(context.messages);
				return ai.fauxAssistantMessage("Done.");
			}]);
			await session.prompt(prompt);
			await session.waitForIdle();
			assert.deepEqual(errors, []);
			assert.ok(transcript, "offline provider was not called");
			return transcript;
		};
		return { sm, session, faux, run };
	}

	for (const mode of ["tool-only", "off", "policy-only"]) {
		await t.test(`${mode} hides retained automatic recall and does not deliver a new brief`, async t => {
			const { run } = await fixture(t, { MS_MEMORY_MODE: mode }, sm => {
				sm.appendCustomMessageEntry(briefType, block, false, { project: null });
			});
			assert.doesNotMatch(await run(), /\[memory:/);
		});
	}
	await t.test("configured prompt minimum still applies", async t => {
		const { run } = await fixture(t, { MS_AUTO_INJECT_MIN_PROMPT_CHARS: "50" });
		assert.doesNotMatch(await run(), /\[memory:/);
	});
	for (const budget of [0, 100, 500, 1000]) {
		await t.test(`delivery budget ${budget}`, async t => {
			const { run } = await fixture(t, { MS_CONTEXT_TOKEN_BUDGET: String(budget) });
			const transcript = await run();
			assert.equal(transcript.includes("[memory:old@1]"), budget >= 500);
			assert.doesNotMatch(transcript, /\[memory:fresh@1\]/, "both blocks exceed the hard 500 cap");
		});
	}

	for (const kind of ["compaction", "branch"] as const) {
		for (const [summary, retained] of [[block, true], [`${"p".repeat(280)} [memory:old@1]`, true], ["Ordinary session recap.", false]] as const) {
			await t.test(`${kind}: ${!retained ? "dropped" : summary === block ? "whole block" : "citation"}`, async t => {
				const { run, sm } = await fixture(t, {}, sm => {
					const base = sm.appendMessage({ role: "user", content: "Keep this", timestamp: 1 });
					sm.appendCustomMessageEntry(briefType, block, false, { project: null });
					if (kind === "compaction") {
						const kept = sm.appendMessage({ role: "user", content: "Tail", timestamp: 2 });
						sm.appendCompaction(summary, kept, 800);
					} else sm.branchWithSummary(base, summary);
				});
				const initialEntries = sm.getEntryCount();
				const transcript = await run();
				assert.equal((transcript.match(/\[memory:old@1\]/g) ?? []).length, 1);
				assert.doesNotMatch(transcript, /\[memory:fresh@1\]/);
				const appended = sm.getEntries().slice(initialEntries);
				assert.equal(appended.some(entry => entry.type === "custom_message" && entry.customType === briefType), !retained);
			});
		}
	}

	await t.test("a short retained citation deduplicates without blocking a different hit", async t => {
		const { run } = await fixture(t, {}, sm => {
			const base = sm.appendMessage({ role: "user", content: "Keep this", timestamp: 1 });
			sm.appendCustomMessageEntry(briefType, block, false, { project: null });
			sm.branchWithSummary(base, "Verify the cassette boundary [memory:old@1].");
		});
		const transcript = await run();
		assert.equal((transcript.match(/\[memory:old@1\]/g) ?? []).length, 1);
		assert.match(transcript, /\[memory:fresh@1\]/);
	});

	await t.test("A → B → no focus and an unknown profile", async t => {
		const { sm, session, faux, run } = await fixture(t, {}, sm => {
			sm.appendCustomEntry("land-focus", { id: "mission-aaa" });
			sm.appendCustomMessageEntry(briefType, block, false, { project: "a" });
			const kept = sm.appendMessage({ role: "user", content: "Unrelated tail", timestamp: 2 });
			sm.appendCompaction("An uncited paraphrase of A guidance.", kept, 800);
			sm.appendCustomMessageEntry(briefType, "A retained raw brief.", false, { project: "a" });
		});
		const a = await run();
		assert.match(a, /uncited paraphrase of A guidance/);
		assert.match(a, /A retained raw brief/);
		sm.appendCustomEntry("land-focus", { id: "mission-bbb" });
		const b = await run();
		assert.doesNotMatch(b, /uncited paraphrase|A retained raw brief/);
		assert.match(b, /\[memory:fresh@1\]/);
		const unknown = faux.getModel("unknown-fixture");
		assert.ok(unknown);
		await session.setModel(unknown);
		assert.doesNotMatch(await run(), /uncited paraphrase|A retained raw brief|\[memory:/);
		const explicit = { role: "toolResult", toolName: "memory_search", toolCallId: "fixture-explicit", isError: false,
			content: [{ type: "text", text: "Explicit lookup [memory:old@1]" }], timestamp: 3 } as const;
		const filtered = await session.extensionRunner.emitContext([...sm.buildSessionProjection().messages, { ...explicit, content: [...explicit.content] }]);
		assert.deepEqual(filtered.find(message => message.role === "toolResult"), explicit);
		sm.appendCustomEntry("land-focus", null);
		await session.setModel(faux.getModel());
		const global = await run();
		assert.doesNotMatch(global, /uncited paraphrase|A retained raw brief|\[memory:fresh@1\]/);
		assert.match(global, /\[memory:old@1\]/);
	});
});
