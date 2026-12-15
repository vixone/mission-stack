import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const resolverPath = "../scripts/resolve-installed-pi.mjs";
const { resolveInstalledPi }: { resolveInstalledPi(options: { repo: string }): { declaration: string } } = await import(resolverPath);

const mission = "mission-fixture";

test("installed Pi mission-goal error handling", async t => {
	let runtime: ReturnType<typeof resolveInstalledPi>;
	try {
		runtime = resolveInstalledPi({ repo: dirname(import.meta.dirname) });
	} catch (error) {
		if (process.env.PI_RUNTIME_ROOT) throw error;
		t.skip("Set PI_RUNTIME_ROOT to an installed Pi SDK to run this integration test");
		return;
	}
	const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager }: typeof import("@earendil-works/pi-coding-agent") =
		await import(pathToFileURL(join(dirname(runtime.declaration), "index.js")).href);
	const aiUrl = execFileSync(process.execPath, ["--input-type=module", "-e",
		'process.stdout.write(import.meta.resolve("@earendil-works/pi-ai"))'], { cwd: dirname(runtime.declaration), encoding: "utf8" });
	const { fauxAssistantMessage, fauxProvider }: typeof import("@earendil-works/pi-ai") = await import(aiUrl);

	async function fixture(t: TestContext, retry = false, extension?: string) {
		const dir = mkdtempSync(join(tmpdir(), "mission-goal-"));
		const dbPath = join(dir, "mx.db");
		const previous = process.env.MX_DB;
		process.env.MX_DB = dbPath;
		const db = new DatabaseSync(dbPath);
		t.after(() => {
			if (previous === undefined) delete process.env.MX_DB;
			else process.env.MX_DB = previous;
			db.close();
			rmSync(dir, { recursive: true, force: true });
		});
		db.exec(readFileSync(new URL("../mx/src/schema.sql", import.meta.url), "utf8"));
		db.exec("insert into meta values ('schema_version','1')");
		db.prepare("insert into issues (id, title, issue_type, created_at, updated_at) values (?, 'Fixture', 'epic', 'now', 'now')").run(mission);
		const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store"), allowModelNetwork: false, refreshOnCreate: false });
		const faux = fauxProvider({ provider: "openai", models: [{ id: "goal-fixture" }], tokensPerSecond: 1000000 });
		modelRuntime.registerNativeProvider(faux.provider);
		const extra = extension ? [join(dir, "extension.ts")] : [];
		if (extension) writeFileSync(extra[0], extension);
		const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, noExtensions: true,
			noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
			additionalExtensionPaths: [fileURLToPath(new URL("../adapters/pi/extensions/mission-goal/index.ts", import.meta.url)), ...extra] });
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const sm = SessionManager.inMemory();
		sm.appendCustomEntry("land-focus", { id: mission });
		const { session } = await createAgentSession({ cwd: dir, agentDir: dir, modelRuntime,
			model: faux.getModel(), resourceLoader: loader, sessionManager: sm, noTools: "builtin",
			settingsManager: SettingsManager.inMemory({ retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1 } }) });
		t.after(async () => {
			await session.prompt("/mission-goal off");
			session.dispose();
		});
		const notifications: string[] = [];
		const errors: string[] = [];
		await session.bindExtensions({ onError: error => errors.push(error.error),
			uiContext: { ...session.extensionRunner.createCommandContext().ui, notify: message => notifications.push(message) } });
		const queryStatus = async () => {
			await session.prompt("/mission-goal status");
			return notifications.at(-1);
		};
		return { session, faux, db, notifications, errors, queryStatus };
	}

	for (const errorMessage of ["401 Unauthorized", "429 insufficient_quota: quota exceeded"]) {
		await t.test(`mission goal disarms after a terminal model error: ${errorMessage}`, async t => {
			const { session, faux, db, notifications, errors, queryStatus } = await fixture(t, true);
			faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage })]);
			await session.prompt("/mission-goal");
			await session.waitForIdle();
			assert.equal(faux.state.callCount, 1);
			assert.deepEqual(errors, []);
			assert.match(notifications.at(-1) ?? "", /Mission goal stopped.*model error/);
			assert.equal(await queryStatus(), "Mission goal off.");
			assert.equal(db.prepare("select status from issues where id = ?").get(mission)?.status, "open");
		});
	}

	await t.test("mission goal lets Pi recover a transient model error with its own retry", async t => {
		const { session, faux, db, notifications, errors } = await fixture(t, true);
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
			context => {
				assert.match(JSON.stringify(context.messages), /Mission goal active/);
				db.prepare("update issues set status = 'closed' where id = ?").run(mission);
				return fauxAssistantMessage("Done.");
			}]);
		await session.prompt("/mission-goal");
		await session.waitForIdle();
		assert.equal(faux.state.callCount, 2);
		assert.deepEqual(errors, []);
		assert.match(notifications.at(-1) ?? "", /Mission goal complete/);
	});

	// pi-toolkit's context-budget compacts at agent_end. The compaction aborts the
	// failed run, so Pi neither retries it nor reaches agent_before_settle.
	await t.test("mission goal stops when compaction interrupts a rate-limited run", async t => {
		const compactor = 'export default pi => pi.on("agent_end", (_event, ctx) => ctx.compact({}));\n';
		const { session, faux, db, notifications, errors, queryStatus } = await fixture(t, true, compactor);
		const rateLimit = "429 rate_limit_error: This request would exceed your account's rate limit. Please try again later.";
		faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: rateLimit })));
		await session.prompt("/mission-goal");
		for (let i = 0; i < 200 && !notifications.some(n => n.startsWith("Mission goal stopped")); i++) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		await session.waitForIdle();
		assert.equal(faux.state.callCount, 1);
		assert.deepEqual(errors, []);
		assert.match(notifications.find(n => n.startsWith("Mission goal stopped")) ?? "", /model error/);
		assert.equal(await queryStatus(), "Mission goal off.");
		assert.equal(db.prepare("select status from issues where id = ?").get(mission)?.status, "open");
	});

	await t.test("Escape cancels the turn without disarming the goal", async t => {
		const { session, faux, errors, queryStatus } = await fixture(t);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		faux.setResponses([async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("Cancelled.");
		}]);
		await session.prompt("/mission-goal");
		await started.promise;
		const aborted = session.abort();
		release.resolve();
		await aborted;
		await session.waitForIdle();
		assert.equal(await queryStatus(), `Mission goal: ${mission}`);
		assert.deepEqual(errors, []);
	});

	await t.test("mission goal stops if Pi throws during turn settlement", async t => {
		const { session, faux, notifications, errors, queryStatus } = await fixture(t);
		faux.setResponses([fauxAssistantMessage("Done.")]);
		const prompt = session.agent.prompt.bind(session.agent);
		t.mock.method(session.agent, "prompt", async (...args: Parameters<typeof session.agent.prompt>) => {
			await prompt(...args);
			throw new Error("Turn failed before settlement");
		});
		await session.prompt("/mission-goal");
		await session.waitForIdle();
		assert.equal(faux.state.callCount, 1);
		assert.match(notifications.at(-1) ?? "", /Mission goal stopped.*failed before settlement/);
		assert.equal(await queryStatus(), "Mission goal off.");
		assert.deepEqual(errors, ["Turn failed before settlement"]);
	});

	await t.test("mission goal does not start if mx cannot verify the epic", async t => {
		const { session, faux, db, notifications, queryStatus } = await fixture(t);
		db.prepare("delete from issues where id = ?").run(mission);
		await session.prompt("/mission-goal");
		assert.match(notifications.at(-1) ?? "", /Mission goal stopped.*could not be verified in mx/);
		assert.equal(await queryStatus(), "Mission goal off.");
		assert.equal(faux.state.callCount, 0);
	});

	await t.test("mission goal does not redispatch when Pi could not start the turn", async t => {
		const { session, notifications, errors, queryStatus } = await fixture(t);
		const failedDispatch = t.mock.method(session, "sendCustomMessage", async () => { throw new Error("No model selected"); });
		t.mock.timers.enable({ apis: ["setTimeout"] });
		await session.prompt("/mission-goal");
		t.mock.timers.tick(10000);
		await session.waitForIdle();
		assert.equal(failedDispatch.mock.callCount(), 1);
		assert.deepEqual(errors, ["No model selected"]);
		assert.match(notifications.at(-1) ?? "", /Mission goal stopped.*could not start/);
		assert.equal(await queryStatus(), "Mission goal off.");
	});
});
