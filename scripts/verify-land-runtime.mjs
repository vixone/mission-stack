import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { resolveInstalledPi } from "./resolve-installed-pi.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version, declaration } = resolveInstalledPi({ repo });
const scratch = mkdtempSync(join(tmpdir(), "land-runtime-types-"));
try {
	const config = {
		extends: join(repo, "tsconfig.json"),
		compilerOptions: {
			typeRoots: [join(repo, "node_modules/@types")],
			paths: { "@earendil-works/pi-coding-agent": [declaration] },
		},
		include: [
			join(repo, "adapters/pi/extensions/mission-stack/focus-land.ts"),
			join(repo, "adapters/pi/extensions/mission-stack/correction-detector.ts"),
			// Typecheck next.ts session_start/newSession usage against installed SDK types.
			join(repo, "adapters/pi/extensions/mission-stack/next.ts"),
		],
	};
	const path = join(scratch, "tsconfig.json");
	writeFileSync(path, JSON.stringify(config));
	execFileSync(join(repo, "node_modules/.bin/tsc"), ["--noEmit", "-p", path], { stdio: "inherit" });
	console.log(`Land runtime hooks typechecked against Pi ${version} (${declaration})`);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
