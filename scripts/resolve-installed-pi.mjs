import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";

const sdkName = "@earendil-works/pi-coding-agent";
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][\w.+-]+)?$/;

function readRuntime(path) {
	const root = realpathSync(path);
	const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	if (pkg.name !== sdkName || typeof pkg.version !== "string" || !versionPattern.test(pkg.version)) {
		throw new Error(`Not a Pi SDK package: ${root}`);
	}
	const declaration = realpathSync(join(root, "dist/index.d.ts"));
	if (!declaration.startsWith(root + sep) || !statSync(declaration).isFile()) {
		throw new Error(`Invalid Pi SDK declaration: ${declaration}`);
	}
	return { root, version: pkg.version, declaration, bin: pkg.bin?.pi };
}

function activeExecutable(path, repo) {
	// npm run prepends these directories. They contain dev dependencies, not the installed runtime.
	const localBins = new Set();
	for (let dir = repo; ; dir = dirname(dir)) {
		localBins.add(join(dir, "node_modules/.bin"));
		if (dirname(dir) === dir) break;
	}
	for (const dir of path.split(delimiter)) {
		if (!dir || localBins.has(resolve(dir))) continue;
		const candidate = join(dir, "pi");
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return realpathSync(candidate);
		} catch (error) {
			if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
		}
	}
	throw new Error("No installed Pi on PATH");
}

function managedLauncher(install) {
	try {
		return join(realpathSync(dirname(install)), "bin/pi");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	}
}

function runtimeForExecutable(executable, install) {
	if (executable === managedLauncher(install)) {
		const version = readFileSync(join(install, "current-version"), "utf8").trim();
		if (!versionPattern.test(version)) throw new Error("Invalid managed Pi version");
		const modules = join(install, "releases", version, "node_modules");
		const runtime = readRuntime(join(modules, sdkName));
		if (runtime.version !== version) throw new Error("Managed Pi version does not match the installed SDK");
		assertExecutable(runtime, realpathSync(join(modules, ".bin/pi")));
		return runtime;
	}

	// npm's global bin link, including under Homebrew, resolves inside the SDK package.
	for (let dir = dirname(executable); dirname(dir) !== dir; dir = dirname(dir)) {
		if (basename(dir) !== "pi-coding-agent" || basename(dirname(dir)) !== "@earendil-works") continue;
		const runtime = readRuntime(dir);
		assertExecutable(runtime, executable);
		return runtime;
	}
	throw new Error(`Unrecognized Pi executable: ${executable}`);
}

function assertExecutable({ root, bin }, executable) {
	if (typeof bin !== "string" || !executable.startsWith(root + sep) || realpathSync(resolve(root, bin)) !== executable) {
		throw new Error(`Pi executable does not match the SDK's declared bin: ${executable}`);
	}
	accessSync(executable, constants.X_OK);
}

export function resolveInstalledPi({ repo, env = process.env, home = homedir() }) {
	try {
		let runtime;
		if (env.PI_RUNTIME_ROOT !== undefined) {
			if (!isAbsolute(env.PI_RUNTIME_ROOT)) throw new Error("PI_RUNTIME_ROOT must be an absolute SDK package path");
			runtime = readRuntime(env.PI_RUNTIME_ROOT);
		} else {
			const install = env.PI_MANAGED_INSTALL_ROOT || join(home, ".pi/agent/install");
			runtime = runtimeForExecutable(activeExecutable(env.PATH ?? "", repo), install);
		}
		return { version: runtime.version, declaration: runtime.declaration };
	} catch (error) {
		throw new Error(`${error.message}. Set PI_RUNTIME_ROOT to the installed Pi SDK package directory.`, { cause: error });
	}
}
