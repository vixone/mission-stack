# Mission Stack

`mx` is a local command-line tool for tracking a project across work sessions. A **mission** holds the goal, the tasks still open and the decisions you want to remember. You can use it in a terminal or share the same history with a coding agent.

## Install

Both [prebuilt binaries](https://github.com/vixone/mission-stack/releases/latest) run locally. Neither needs Rust, a compiler or an API key.

| Choose | macOS or Linux | What you get |
| --- | --- | --- |
| **Standard** | `./install.sh` | Track missions, search history by keyword and look up project guidance. No model needed. |
| **Candle** | `./install.sh --semantic` | Everything in Standard, plus [semantic recall and duplicate checks](#semantic-recall-and-duplicate-checks) with a separate local model. |

Candle considers meaning as well as keywords. For example, a search for *revert a failed deployment* can rank the rule *Roll back the release if deployment fails* higher. You can switch between builds by rerunning the installer.

[Windows and direct downloads](#windows-or-standalone-downloads) · [Install from source](#install-from-source-optional) · [Pi adapter](#optional-pi-adapter)

### macOS and Linux

```sh
git clone --branch v0.1.2 --depth 1 https://github.com/vixone/mission-stack.git
cd mission-stack
```

Run **one** command: `./install.sh` for Standard or `./install.sh --semantic` for Candle. To connect [Pi](#optional-pi-adapter), add `--pi` to your chosen command.

Check that your shell can find `mx`:

```sh
export PATH="$HOME/.local/bin:$PATH"
mx version
```

**Standard:** [Try your first mission](#try-your-first-mission). **Candle:** finish the model setup below.

### Semantic recall and duplicate checks

Candle runs a model on your computer that turns text into lists of numbers called *embeddings*. Comparing those lists lets `mx` find guidance by meaning and flag a new lesson that says nearly the same thing as an existing one. It doesn't generate answers or send your notes to a service.

**The semantic binary includes Candle, not the model.** Without the files, keyword search still works but you won't get semantic matches or a duplicate verdict.

**1. [Prepare the local model](mx/MODEL.md).** You'll need the repository, the exact FastEmbed cache files listed in the guide and Python for a one-time conversion. The converted weights take about 208 MiB. If you already have the converted files, reuse them. `mx` never downloads the model.

**2. Tell `mx` where to find it.** Set `MEMORY_MODEL_DIR` to the parent of `fast-bge-base-en-v1.5`. For the guide's layout, run this in Bash:

```sh
export MEMORY_MODEL_DIR="$HOME/mx-models"
```

In PowerShell, use `$env:MEMORY_MODEL_DIR = "$HOME\mx-models"`. If you use Pi, start it with the same setting.

**3. Index your notes.** New to `mx`? [Try a mission](#try-your-first-mission) and [set up project memory](#memory-delivery) first. Semantic recall needs established guidance, not just task titles. For an existing schema-v2 database, run:

```sh
mx memory reconcile --json
mx memory status --verify --json
```

Repeat both commands until each nonempty collection reports `state: ready` and `pending: 0`. Each pass processes up to eight changed passages per collection. `status.vectors` covers project guidance and `status.lesson_vectors` covers lessons for duplicate checks.

**Try it.** Replace `demo` with your project name and use a query related to your guidance. The second command previews a duplicate check without writing a lesson.

```sh
mx memory lookup --mode recall --project demo --query "revert a failed deployment" --diagnostic --json
mx memory check-duplicate --text "Roll back the release if deployment fails" --key release-rollback --json
```

Look for `"semantic":"ready"` on a recall query that isn't an exact ID. Try the same query with `--no-model` to compare keyword results. Candle helps rank matches, but the query still needs some words in common with the guidance. If the duplicate check exits without a verdict, wait until the model and lesson index are ready before saving the lesson.

### Windows or standalone downloads

Download **one** binary and [SHA256SUMS](https://github.com/vixone/mission-stack/releases/latest/download/SHA256SUMS) from the same release. The CLI works without the installer. If you choose Candle, follow the [model setup](#semantic-recall-and-duplicate-checks) above after verifying the file.

| Platform | Standard | Candle |
| --- | --- | --- |
| Windows, Intel or AMD 64-bit | [Download](https://github.com/vixone/mission-stack/releases/latest/download/mx-x86_64-pc-windows-msvc.exe) | [Download semantic](https://github.com/vixone/mission-stack/releases/latest/download/mx-x86_64-pc-windows-msvc-semantic.exe) |
| macOS, Apple silicon | [Download](https://github.com/vixone/mission-stack/releases/latest/download/mx-aarch64-apple-darwin) | [Download semantic](https://github.com/vixone/mission-stack/releases/latest/download/mx-aarch64-apple-darwin-semantic) |
| macOS, Intel | [Download](https://github.com/vixone/mission-stack/releases/latest/download/mx-x86_64-apple-darwin) | [Download semantic](https://github.com/vixone/mission-stack/releases/latest/download/mx-x86_64-apple-darwin-semantic) |
| Linux (glibc 2.35+), Intel or AMD 64-bit | [Download](https://github.com/vixone/mission-stack/releases/latest/download/mx-x86_64-unknown-linux-gnu) | [Download semantic](https://github.com/vixone/mission-stack/releases/latest/download/mx-x86_64-unknown-linux-gnu-semantic) |
| Linux (glibc 2.35+), ARM64 | [Download](https://github.com/vixone/mission-stack/releases/latest/download/mx-aarch64-unknown-linux-gnu) | [Download semantic](https://github.com/vixone/mission-stack/releases/latest/download/mx-aarch64-unknown-linux-gnu-semantic) |

Use the exact filename you downloaded in the examples below. Compare the hash with the line for that filename in `SHA256SUMS`. If they don't match, don't run the file.

- **Windows:** In PowerShell, run `Get-FileHash .\mx-x86_64-pc-windows-msvc.exe -Algorithm SHA256`. After verification, rename the file to `mx.exe` and run `.\mx.exe version`.
- **macOS or Linux:** Use your downloaded filename, for example `shasum -a 256 mx-aarch64-apple-darwin` or `sha256sum mx-x86_64-unknown-linux-gnu`. After verification, rename the file to `mx`, then run `chmod +x mx` and `./mx version`.

Move the verified executable into a directory on your `PATH` to use `mx` from anywhere. If you prefer a container, see [Run mx with Docker Desktop](mx/DOCKER.md).

<details>
<summary>Installer requirements, verification and version selection</summary>

The macOS and Linux installer downloads a prebuilt `mx`, verifies its SHA-256 checksum and checks the version before replacing `~/.local/bin/mx`.

If `~/.local/bin` isn't already on your `PATH`, add the `export` line to your shell profile. The installer copies the [mission protocol](protocol/Missions.md) to `~/Missions.md` only if it's missing. It doesn't migrate a database. Pi registration requires `--pi`.

You'll need Git for the clone, Bash, curl and either `sha256sum` or `shasum`. Linux binaries require glibc 2.35 or later and the installer checks it with `getconf`.

The installer selects the release matching your checkout. `./install.sh --version 0.1.2` pins only the executable. The protocol and Pi adapter still come from the checkout. If a download or check fails, the installer stops rather than compiling from source.

</details>

## Try your first mission

Create a goal, add a task and see what's left to do. These examples use a temporary database so you can experiment without changing your real missions.

**Bash (macOS or Linux)**

```sh
(
  set -e
  demo=$(mktemp -d)
  export HOME="$demo" MX_DB="$demo/mx.db" MX_BACKUP_DIR="$demo/backup"
  echo "Demo files: $demo"

  id=$(mx create 'Plan a release' --type epic --silent)
  mx create '[action] Write release notes' --parent "$id"
  mx children "$id"
  mx search release
)
```

<details>
<summary>PowerShell (Windows)</summary>

Open a new PowerShell window with `mx` on your `PATH`. Close that window when you're done to return to your usual database.

```powershell
$demo = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString())) -ErrorAction Stop
$env:MX_DB = Join-Path $demo.FullName 'mx.db'
$env:MX_BACKUP_DIR = Join-Path $demo.FullName 'backup'
$id = mx create 'Plan a release' --type epic --silent
mx create '[action] Write release notes' --parent $id
mx children $id
mx search release
```

</details>

You should see `Write release notes` under the new mission. For real work, run the `mx` commands in your normal shell. Use `mx show` followed by a mission ID to see its details. `mx search release --status all` also finds closed work.

By default, `mx` stores your work in `~/.missions/mx.db`. Set `MX_DB` to choose another location. Keep the directory private. The SQLite database contains plaintext.

## Install from source (optional)

Build locally if you're changing the code or a prebuilt binary doesn't fit your system. You'll need Rust, Cargo and a C compiler for bundled SQLite. On macOS or Linux, run one of these commands from the checkout:

```sh
./install.sh --source             # Standard mx
./install.sh --source --semantic  # Include Candle, without model files
```

Both modes build the checked-out source with locked dependencies. Add `--pi` to either command if you also want the Pi adapter.

On Windows, build the CLI with `cargo build --release --locked --manifest-path mx/Cargo.toml` from the repository root. The executable is `mx\target\release\mx.exe`. Add `--features semantic` to include Candle.

## Connect an agent

Give your agent the [mission protocol](protocol/Missions.md) and the relevant directories under [skills](skills/). Use explicit mission IDs and `--json` for programmatic calls. Agents without slash commands can use `mx create`, `mx show`, `mx note` and `mx children` directly. Keep the current mission ID in session state. The [contracts](contracts/) describe the structured interfaces.

### Optional Pi adapter

On macOS or Linux, install Pi and a Node.js release with `node:sqlite` support. From the checkout, run `./install.sh --pi` for standard `mx` or `./install.sh --semantic --pi` for the semantic binary. The installer registers the checkout in Pi settings and installs the Node maintenance worker. Keep the checkout in place and restart Pi or run `/reload`.

The [adapter](adapters/pi/) adds `/start`, `/focus`, `/land`, `/continue` and memory tools. If you're replacing an older combined package, remove its registration first so two providers don't register the same commands. See [memory delivery](#memory-delivery) for automatic recall settings.

## Memory delivery

Use `archive` for past work, `recall` for project guidance and `brief` for a short automatic selection. Only `recall` uses semantic matching. Associate projects explicitly with `mx knowledge associate`. A working directory name alone doesn't establish a project.

For an existing store, back it up and verify all clients support schema v2 before `mx knowledge init`. The installer doesn't copy old Pi indexes, models or domain overrides. Review any custom registry before copying it to `~/.missions/knowledge/domains.json`.

To try indexed search without changing your database, paste these lines **inside the [first mission example](#try-your-first-mission)**, just before the closing `)`. That keeps the temporary database and mission ID in scope.

```sh
  mx knowledge init --json
  mx knowledge associate --project demo --mission "$id"
  mx memory reconcile --no-model --json
  mx memory status --verify --json
  mx memory lookup --mode archive --project demo --query release --no-model --json
```

Pi registration alone doesn't turn on automatic recall or scheduled maintenance. Both require the private enrollment marker. Set `MS_MEMORY_ENGINE=disabled` to opt out. Pi uses `MX_BIN` if set, otherwise the local installation or `mx` on `PATH`.

See the [memory skill](skills/memory/SKILL.md), [context policy](policies/context-selection.md) and [capture policy](policies/knowledge-capture.md) for details.

Duplicate checks trim explicit keys and detect collisions with the default `mx remember` slug. Without a key, only the text is embedded. The Pi hook blocks `merge` and `likely` verdicts but only warns when a check fails.

<details>
<summary>How to check and rebuild the index</summary>

`mx memory reconcile --no-model --json` refreshes the keyword index. `mx memory status --verify --json` checks it against the current store. The index is rebuildable. Never use it as a database backup.

Maintenance publishes a private `<MX_DB>.memory-rust-v1/index.db` beside the resolved database. On Unix, use a store directory you own that isn't group- or world-writable. `mx memory rebuild` starts a fresh keyword index without vectors. Reconcile prunes obsolete vectors even with `--no-model`. A failed batch leaves the previous index in place. The next writer can recover an interrupted staging file.

Stale or damaged indexes cause lookup to return `degraded` with results from the current store. Verified status counts stale entries, references and relationship pins. A generation-only mismatch or unreadable diff counts as one pending check. Archive can read a store before knowledge initialization. Recall and maintenance require schema 2.

</details>

## Verify

<details>
<summary>Test an install, a source build or the Pi adapter</summary>

Run `scripts/test-portable-install.sh` to test a release install and upgrade in a disposable home with Cargo, Rust, Go and Node blocked. Pass `--semantic` to test the Candle binary without weights.

For source builds:

```sh
cargo test --locked --manifest-path mx/Cargo.toml
cargo test --locked --manifest-path mx/Cargo.toml --features semantic
scripts/test-portable-install.sh --source
```

For the optional adapter, run `npm ci`, `npm run typecheck` and `npm test`. Set `TEST_MX_BIN` to an absolute path to a built binary to include the Pi client integration test. Set `TEST_MX_MODELS` to a staged model directory to also check duplicate verdicts before and after an update.

To check keyword ranking, index repair and Pi briefing limits against a disposable store, set `MX_BIN` to the built executable and run `node_modules/.bin/tsx scripts/memory-eval.mjs --native`.

</details>

## License

Mission Stack is available under the [MIT License](LICENSE). Third-party dependencies and model weights retain their own licenses.
