import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const repo = realpathSync(dirname(import.meta.dirname));
const installer = join(repo, "install.sh");

function fixture(t: TestContext) {
	const home = mkdtempSync(join(tmpdir(), "mission-stack-install-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const shim = join(home, "shims");
	const bin = join(home, ".local", "bin");
	const agent = join(home, "agent");
	const settings = join(agent, "settings.json");
	mkdirSync(shim);
	writeFileSync(join(shim, "go"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
	const binary = '#!/bin/sh\ntouch "$HOME/ran"\n[ "$1" = version ] || exit 1\necho "mx version $REPORTED_VERSION"\n';
	const hash = createHash("sha256").update(binary).digest("hex");
	writeFileSync(join(shim, "binary"), binary);
	writeFileSync(join(shim, "getconf"), '#!/bin/sh\necho "${LIBC-glibc 2.35}"\n', { mode: 0o755 });
	writeFileSync(join(shim, "uname"), `#!/bin/sh
case "$1" in -s) echo "$OS_NAME" ;; -m) echo "$CPU" ;; *) exit 1 ;; esac
`, { mode: 0o755 });
	writeFileSync(join(shim, "curl"), `#!/bin/sh
set -eu
while [ "$1" != --output ]; do shift; done
out=$2
url=$3
base=https://github.com/vixone/mission-stack/releases/download/v$RELEASE
asset=mx-$TRIPLE
if [ "\${EXPECT_SEMANTIC:-0}" = 1 ]; then asset=$asset-semantic; fi
echo "$url" >> "$HOME/downloads"
case "$url" in
  "$base/SHA256SUMS")
    echo '${hash}  mx-other' > "$out"
    case "\${BAD:-}" in
      missing) exit 0 ;;
      duplicate) echo "${hash}  $asset" >> "$out" ;;
      malformed) echo "invalid  $asset" >> "$out"; exit 0 ;;
    esac
    echo "${hash}  $asset" >> "$out" ;;
  "$base/$asset")
    [ "\${BAD:-}" != network ] || exit 22
    cp "$HOME/shims/binary" "$out"
    if [ "\${BAD:-}" = mismatch ]; then echo '# corrupt' >> "$out"; fi ;;
  *) exit 7 ;;
esac
`, { mode: 0o755 });
	writeFileSync(join(shim, "cargo"), `#!/bin/sh
touch "$HOME/cargo-ran"
[ "\${FAIL_CARGO:-0}" = 0 ] || exit 3
[ "$1" = build ] && [ "$2" = --release ] && [ "$3" = --locked ] &&
  [ "$4" = --manifest-path ] && [ "$5" = "$FIXTURE_REPO/mx/Cargo.toml" ] &&
  [ "$6" = --target-dir ] && [ "$7" = "$MX_TARGET_DIR" ] || exit 4
shift 7
if [ "\${EXPECT_SEMANTIC:-0}" = 1 ]; then
  [ "$#" = 2 ] && [ "$1" = --features ] && [ "$2" = semantic ] || exit 5
else
  [ "$#" = 0 ] || exit 5
fi
mkdir -p "$MX_TARGET_DIR/release"
printf '#!/bin/sh\n[ "$1" = version ]\n' > "$MX_TARGET_DIR/release/mx"
`, { mode: 0o755 });
	const install = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) => spawnSync("bash", [installer, ...args], {
		cwd: home,
		env: {
			HOME: home, MX_DB: join(home, "mx.db"), PI_CODING_AGENT_DIR: agent,
			MX_TARGET_DIR: join(home, "target"), FIXTURE_REPO: repo,
			OS_NAME: "Darwin", CPU: "arm64", TRIPLE: "aarch64-apple-darwin",
			RELEASE: "0.1.0", REPORTED_VERSION: "0.1.0",
			PATH: [shim, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), ...extra,
		},
		encoding: "utf8",
	});
	return { home, shim, bin, agent, settings, install };
}

test("installer and portable smoke script pass bash syntax checks", () => {
	for (const path of [installer, join(repo, "scripts", "test-portable-install.sh")]) {
		const result = spawnSync("bash", ["-n", path], { encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
	}
});

test("core install ships model-free mx without Go, Node or Pi", t => {
	const f = fixture(t);
	writeFileSync(join(f.shim, "node"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
	const result = f.install();
	assert.equal(result.status, 0, result.stderr);
	assert.ok(existsSync(join(f.bin, "mx")));
	assert.ok(!existsSync(join(f.bin, "memory-server")));
	assert.ok(!existsSync(join(f.bin, "knowledge-maintain.mjs")));
	assert.ok(!existsSync(f.agent));
	assert.ok(!existsSync(join(f.home, ".pi")));
	assert.ok(!existsSync(join(f.home, "mx.db")));
	assert.ok(!existsSync(join(f.home, "cargo-ran")));
	assert.ok(existsSync(join(f.home, "ran")));
	assert.match(readFileSync(join(f.home, "downloads"), "utf8"), /v0\.1\.0\/mx-aarch64-apple-darwin\n/);
});

test("--semantic selects the pinned binary for each supported Unix host", t => {
	const f = fixture(t);
	for (const [OS_NAME, CPU, TRIPLE] of [
		["Darwin", "x86_64", "x86_64-apple-darwin"], ["Darwin", "arm64", "aarch64-apple-darwin"],
		["Linux", "x86_64", "x86_64-unknown-linux-gnu"], ["Linux", "aarch64", "aarch64-unknown-linux-gnu"],
	]) {
		const result = f.install(["--version", "1.2.3", "--semantic"], {
			OS_NAME, CPU, TRIPLE, RELEASE: "1.2.3", REPORTED_VERSION: "1.2.3", EXPECT_SEMANTIC: "1",
		});
		assert.equal(result.status, 0, result.stderr);
	}
	assert.ok(!existsSync(join(f.home, "cargo-ran")));
	assert.ok(!existsSync(f.agent));
});

test("download and checksum errors never execute the download, replace mx or fall back to Cargo", t => {
	const f = fixture(t);
	mkdirSync(f.bin, { recursive: true });
	writeFileSync(join(f.bin, "mx"), "old");
	for (const BAD of ["network", "missing", "malformed", "duplicate", "mismatch"]) {
		const result = f.install([], { BAD });
		assert.notEqual(result.status, 0, BAD);
		assert.ok(!existsSync(join(f.home, "ran")), BAD);
		assert.ok(!existsSync(join(f.home, "cargo-ran")), BAD);
		assert.equal(readFileSync(join(f.bin, "mx"), "utf8"), "old");
		assert.ok(!existsSync(join(f.bin, ".mission-stack-install.lock")));
	}
});

test("unsupported platforms and invalid versions fail before downloading", t => {
	const f = fixture(t);
	for (const extra of [{ OS_NAME: "FreeBSD" }, { CPU: "riscv64" }]) {
		assert.match(f.install([], extra).stderr, /unsupported.*--source/i);
	}
	for (const LIBC of ["", "musl", "glibc 2.34"]) {
		const result = f.install([], { OS_NAME: "Linux", CPU: "x86_64", LIBC });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /glibc.*--source/);
	}
	for (const args of [["--version"], ["--version", "../../bad"], ["--source", "--version", "1.2.3"]]) {
		assert.equal(f.install(args).status, 2);
	}
	assert.ok(!existsSync(join(f.home, "downloads")));
	assert.ok(!existsSync(join(f.home, "cargo-ran")));
});

test("--source builds locally, including semantic support on request, without downloads", t => {
	const f = fixture(t);
	const standard = f.install(["--source"]);
	assert.equal(standard.status, 0, standard.stderr);
	const semantic = f.install(["--semantic", "--source"], { EXPECT_SEMANTIC: "1" });
	assert.equal(semantic.status, 0, semantic.stderr);
	assert.ok(existsSync(join(f.home, "cargo-ran")));
	assert.ok(!existsSync(join(f.home, "downloads")));
	assert.ok(!existsSync(f.agent));
});

test("--semantic alone does not enable Pi", t => {
	const f = fixture(t);
	const result = f.install(["--semantic"], { EXPECT_SEMANTIC: "1" });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(existsSync(join(f.bin, "mx")));
	assert.ok(!existsSync(f.agent));
});

test("--pi registers the checkout once, keeps user settings and protocol, and adds maintenance", t => {
	const f = fixture(t);
	mkdirSync(f.agent);
	writeFileSync(f.settings, JSON.stringify({ packages: ["npm:other-package"], theme: "user-theme" }));
	writeFileSync(join(f.home, "Missions.md"), "Customized protocol\n");
	const standard = f.install(["--pi"]);
	assert.equal(standard.status, 0, standard.stderr);
	const semantic = f.install(["--semantic", "--pi"], { EXPECT_SEMANTIC: "1" });
	assert.equal(semantic.status, 0, semantic.stderr);
	assert.deepEqual(JSON.parse(readFileSync(f.settings, "utf8")), { packages: ["npm:other-package", repo], theme: "user-theme" });
	assert.equal(readFileSync(join(f.home, "Missions.md"), "utf8"), "Customized protocol\n");
	for (const name of ["mx", "knowledge-maintain.mjs"]) assert.ok(existsSync(join(f.bin, name)), name);
	for (const name of ["memory-server", "memory-import", "memory-export"]) assert.ok(!existsSync(join(f.bin, name)), name);
});

test("failed builds, wrong versions and invalid Pi settings preserve the previous install", t => {
	const f = fixture(t);
	mkdirSync(f.bin, { recursive: true });
	mkdirSync(f.agent);
	writeFileSync(f.settings, "invalid JSON");
	for (const name of ["mx", "memory-server"]) writeFileSync(join(f.bin, name), name);
	for (const [args, extra] of [
		[["--source"], { FAIL_CARGO: "1" }], [[], { REPORTED_VERSION: "9.9.9" }], [["--pi"], {}],
	] satisfies [string[], NodeJS.ProcessEnv][]) {
		const result = f.install(args, extra);
		assert.notEqual(result.status, 0);
		for (const name of ["mx", "memory-server"]) assert.equal(readFileSync(join(f.bin, name), "utf8"), name);
		assert.ok(!existsSync(join(f.bin, "knowledge-maintain.mjs")));
		assert.ok(!existsSync(join(f.bin, ".mission-stack-install.lock")));
	}
	assert.equal(readFileSync(f.settings, "utf8"), "invalid JSON");
});

test("help and invalid options do not write to the home directory", t => {
	const f = fixture(t);
	const help = f.install(["--help"]);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /--semantic/);
	for (const option of ["--unknown", "--engine"]) {
		const result = f.install(["--pi", option]);
		assert.equal(result.status, 2, result.stderr);
		assert.match(result.stderr, /Unknown option:/);
	}
	assert.ok(!existsSync(f.bin));
	assert.ok(!existsSync(f.agent));
});
