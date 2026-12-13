# Mission Stack

Use `mx` to track missions, search their history and retrieve project guidance. The Rust executable stores your data in SQLite. It runs from a terminal or any agent that can run commands. It needs no API key or model service.

## Install

On macOS or Linux (glibc 2.35 or later, with `getconf`), use Bash, curl and `sha256sum` or `shasum`. Prebuilt binaries support x86_64 and arm64. You don't need Rust, Cargo or a compiler.

```sh
git clone https://github.com/vixone/mission-stack.git
cd mission-stack
./install.sh
export PATH="$HOME/.local/bin:$PATH"
mx version
```

The installer downloads the model-free `mx` for the version in `mx/Cargo.toml` from [GitHub Releases](https://github.com/vixone/mission-stack/releases). It checks the binary against the release's `SHA256SUMS` and runs `mx version` before replacing `~/.local/bin/mx`. A failed download or check stops the install. It never falls back to compilation.

- To select a specific release, run `./install.sh --version 0.1.0`. This selects the executable only. Use a matching checkout for the protocol and Pi adapter.
- To build this checkout instead, run `./install.sh --source`. You need Rust, Cargo and a C compiler for bundled SQLite. You can combine either mode with `--semantic` and `--pi`.

The installer copies the [mission protocol](protocol/Missions.md) to `~/Missions.md` only if missing. It never migrates an existing database. Pi registration is opt-in. Keep `~/.missions` private. Its SQLite files hold plaintext.

### Windows x86_64

Download `mx-x86_64-pc-windows-msvc.exe` and `SHA256SUMS` from the [same release](https://github.com/vixone/mission-stack/releases/latest). For local inference, choose `mx-x86_64-pc-windows-msvc-semantic.exe` instead. In PowerShell, compare `Get-FileHash .\mx-x86_64-pc-windows-msvc.exe -Algorithm SHA256` with the entry for your file. If they match, rename it to `mx.exe`, put it on `PATH` and run `mx version`. A manual download installs only the CLI.

Prefer a container? [Run mx with Docker Desktop](mx/DOCKER.md) on Windows, macOS or Linux. The CLI uses a named volume. It does not install or enroll Pi.

## Try it in an empty store

The subshell keeps this example separate from existing work. It prints the temporary directory so you can inspect it afterward.

```sh
(
  set -e
  demo=$(mktemp -d)
  echo "$demo"
  export HOME="$demo" MX_DB="$demo/mx.db" MX_BACKUP_DIR="$demo/backup"
  id=$(mx create 'Plan a release' --type epic --silent)
  mx create '[action] Write release notes' --parent "$id"
  mx children "$id"
  mx knowledge init --json
  mx knowledge associate --project demo --mission "$id"
  mx memory reconcile --no-model --json
  mx memory lookup --mode archive --project demo --query release --no-model --json
)
```

## Memory delivery

The authoritative store is `~/.missions/mx.db` unless you set `MX_DB`. Run
`mx memory reconcile --no-model --json` to refresh the keyword index and
`mx memory status --verify --json` to check it against the current store.
The index is rebuildable. Never copy it in place of a store backup.

Use `archive` for past work, `recall` for project guidance and `brief` for a short automatic selection. See the [memory skill](skills/memory/SKILL.md), [context policy](policies/context-selection.md) and [capture policy](policies/knowledge-capture.md). Associate projects explicitly with `mx knowledge associate`. A working directory name alone does not establish a project.

For an existing store, back it up and verify all clients support schema v2 before `mx knowledge init`. The installer does not copy old Pi indexes, models or domain overrides. Rebuild the index from `mx`, set `MEMORY_MODEL_DIR` to reuse a model cache, and review any custom registry before copying it to `~/.missions/knowledge/domains.json`.

### Semantic recall and duplicate checks

Run `./install.sh --semantic` to download the Candle variant or `./install.sh --source --semantic` to compile it. Neither includes model weights.
Candle runs in a bounded worker of the same executable. Set
`MEMORY_MODEL_DIR` to a directory containing
`fast-bge-base-en-v1.5/{config.json,tokenizer.json,model.safetensors}`
from the [pinned conversion](mx/MODEL.md).
`mx` does not download assets. Pi inherits this variable and uses `MX_BIN`
if set, otherwise the local installation or `mx` on PATH.

```sh
mx memory reconcile --json
mx memory status --verify --json
mx memory lookup --mode recall --project demo --query "release process" --diagnostic --json
mx memory check-duplicate --text "Review the release notes" --key release-review --json
```

Each reconcile embeds up to eight changed passages per collection. Repeat
until each nonempty collection reports `state: ready` and `pending: 0`.
`status.vectors` covers established guidance. `status.lesson_vectors`
covers raw lessons for duplicate checks. A verified keyword index alone
does not establish semantic readiness. Check the `semantic` diagnostic on
a non-exact recall query with eligible guidance.

Duplicate checks compare passages, trim explicit keys and detect collisions
with the default `mx remember` slug. Without a key, only the text is embedded.
An unavailable model or incomplete, stale or damaged lesson coverage returns
a nonzero exit with no verdict. Postpone the write until the check succeeds.
A preview never writes a lesson.

### Index integrity

Maintenance reads the store and publishes one private
`<MX_DB>.memory-rust-v1/index.db` beside the resolved database. On Unix,
use a store directory you own that isn't group- or world-writable.
`mx memory rebuild` starts a fresh keyword index without vectors.
Reconcile prunes obsolete vectors even with `--no-model`. A failed batch
leaves the previous index in place. The next writer can recover an
interrupted staging file.

Stale or damaged keyword indexes cause lookup to return `degraded` with
results from the current store. Verified status counts stale entries,
references and relationship pins. A generation-only mismatch or unreadable
diff counts as one pending check. Archive can read a store before knowledge
initialization. Recall and maintenance require schema 2.

## Connect an agent

Give the agent the protocol and the relevant directories under [skills](skills/). Use explicit mission IDs and `--json` for programmatic calls. Harnesses without slash commands can use `mx create`, `mx show`, `mx note` and `mx children` directly. Keep the current mission ID in session state. The [contracts](contracts/) describe the structured interfaces.

### Optional Pi adapter

With Pi and a Node.js release supporting `node:sqlite` installed, run `./install.sh --pi` or `./install.sh --semantic --pi`. This also registers this checkout in Pi settings and installs the Node maintenance worker. Keep the checkout in place. Restart Pi or run `/reload`. The [adapter](adapters/pi/) adds `/start`, `/focus`, `/land`, `/continue` and memory tools. Registration does not enable automatic memory delivery. Automatic recall
and scheduled maintenance still require the private enrollment marker.
Set `MS_MEMORY_ENGINE=disabled` to opt out. The Pi write hook blocks merge
and likely verdicts. If a check fails it warns but allows the command, so
run the explicit duplicate check before writing a lesson.

If replacing an older combined package, remove its registration before loading the new adapter. Avoid loading two providers for the same commands. Personal UI extensions and shell configuration are separate.

## Verify

Run `scripts/test-portable-install.sh` to test a release install and upgrade in a disposable home with Cargo, Rust, Go and Node blocked. Pass `--semantic` to test the Candle binary without weights.

For source builds:

```sh
cargo test --locked --manifest-path mx/Cargo.toml
cargo test --locked --manifest-path mx/Cargo.toml --features semantic
scripts/test-portable-install.sh --source
```

For the optional adapter, run `npm ci`, `npm run typecheck` and `npm test`.
Set `TEST_MX_BIN` to an absolute path to a built binary to include the
Pi client integration test. Set `TEST_MX_MODELS` to a staged model directory
to also check duplicate verdicts before and after an update.

To check keyword ranking, index repair and Pi briefing limits against a
disposable store, set `MX_BIN` to the built executable and run
`node_modules/.bin/tsx scripts/memory-eval.mjs --native`.

## License

Mission Stack is available under the [MIT License](LICENSE).
Third-party dependencies and model weights retain their own licenses.
