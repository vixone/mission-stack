import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { resolveInstalledPi } from "./resolve-installed-pi.mjs";

const name = "@earendil-works/pi-coding-agent";

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "land-pi-test-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, "repo");
	mkdirSync(repo);
	const put = (path, text, mode) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text, { mode });
	};
	const link = (path, target) => {
		mkdirSync(dirname(path), { recursive: true });
		symlinkSync(target, path);
	};
	const sdk = (pkg, bin = "dist/bundle/cli.js") => {
		put(join(pkg, "package.json"), JSON.stringify({ name, version: "1.6.0", bin: { pi: bin } }));
		put(join(pkg, bin), "exit 27\n", 0o755);
		put(join(pkg, "dist/index.d.ts"), "export {};\n");
		return join(pkg, bin);
	};
	const resolve = (env) => resolveInstalledPi({ env, repo, home: join(root, "home") });
	return { root, repo, put, link, sdk, resolve };
}

test("selects the managed release without running the launcher or a repo-local Pi", t => {
	const { root, repo, put, link, sdk, resolve } = fixture(t);
	const agent = join(root, "home/.pi/agent");
	const modules = join(agent, "install/releases/1.6.0/node_modules");
	const pkg = join(modules, name);
	put(join(agent, "bin/pi"), "exit 26\n", 0o755);
	put(join(agent, "install/current-version"), "1.6.0\n");
	link(join(modules, ".bin/pi"), sdk(pkg));
	const local = join(repo, "node_modules/.bin");
	link(join(local, "pi"), sdk(join(repo, "node_modules", name)));
	const bin = join(root, "home/.local/bin");
	link(join(bin, "pi"), join(agent, "bin/pi"));
	assert.deepEqual(resolve({ PATH: [local, bin].join(delimiter) }), { version: "1.6.0", declaration: join(pkg, "dist/index.d.ts") });
	assert.equal(resolve({ PATH: join(modules, ".bin") }).declaration, join(pkg, "dist/index.d.ts"));
	put(join(agent, "install/current-version"), "..\n");
	assert.throws(() => resolve({ PATH: bin }), /version/);
});

test("follows the active Homebrew-prefix npm executable, not a stale managed marker", t => {
	const { root, put, link, sdk, resolve } = fixture(t);
	const prefix = join(root, "opt/homebrew");
	const pkg = join(prefix, "lib/node_modules", name);
	link(join(prefix, "bin/pi"), sdk(pkg, "dist/cli.js"));
	assert.equal(resolve({ PATH: join(prefix, "bin") }).declaration, join(pkg, "dist/index.d.ts"));
	put(join(root, "home/.pi/agent/install/current-version"), "stale\n");
	assert.equal(resolve({ PATH: join(prefix, "bin") }).declaration, join(pkg, "dist/index.d.ts"));
});

test("takes an explicit package root and never falls back on a bad override", t => {
	const { root, sdk, resolve } = fixture(t);
	const pkg = join(root, "explicit");
	sdk(pkg);
	assert.equal(resolve({ PI_RUNTIME_ROOT: pkg }).declaration, join(pkg, "dist/index.d.ts"));
	assert.throws(() => resolve({ PI_RUNTIME_ROOT: "relative" }), /absolute/);
	assert.throws(() => resolve({ PI_RUNTIME_ROOT: "" }), /absolute/);
	assert.throws(() => resolve({ PI_RUNTIME_ROOT: join(root, "no-sdk") }), /PI_RUNTIME_ROOT/);
});

test("refuses a missing or unrecognized active Pi rather than guessing a second install", t => {
	const { root, put, link, sdk, resolve } = fixture(t);
	const wrapper = join(root, "wrapper/bin");
	const valid = join(root, "valid/bin");
	put(join(wrapper, "pi"), "exit 25\n", 0o755);
	link(join(valid, "pi"), sdk(join(root, "valid/lib/node_modules", name)));
	assert.throws(() => resolve({ PATH: "" }), /No installed Pi/);
	assert.throws(() => resolve({ PATH: [wrapper, valid].join(delimiter) }), /PI_RUNTIME_ROOT/);
});

test("rejects an SDK whose executable or declarations do not match", t => {
	const { root, put, link, sdk, resolve } = fixture(t);
	const bin = join(root, "opt/homebrew/bin");
	const pkg = join(root, "opt/homebrew/lib/node_modules", name);
	sdk(pkg);
	const other = join(pkg, "dist/other.js");
	put(other, "exit 25\n", 0o755);
	link(join(bin, "pi"), other);
	assert.throws(() => resolve({ PATH: bin }), /declared bin/);
	rmSync(join(pkg, "dist/index.d.ts"));
	assert.throws(() => resolve({ PI_RUNTIME_ROOT: pkg }), /dist\/index\.d\.ts/);
});
