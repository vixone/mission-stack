# Run mx with Docker Desktop

Use Linux containers and run these commands in PowerShell 7.4+ from the repository root.
Keep the error settings below for all examples so a failed Docker command stops the script.
The build downloads the Rust toolchain image and locked crates. The runtime
contains a single executable, runs as UID 65532 and needs no network access.
This is the CLI, not a way to install the Pi extension. Both images were tested in Docker Desktop on Linux arm64.
Native Windows execution, PowerShell and Linux amd64 have not been verified.

## Start a new store

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
docker build -t mx:local ./mx
$store = docker volume create ("mx-data-" + [guid]::NewGuid())
Write-Host "Save this volume name: $store"
function Invoke-Mx {
    docker run --rm -i --network none -v "${store}:/data" mx:local @args
}
Invoke-Mx version
Invoke-Mx knowledge init --json
$id = Invoke-Mx create "Plan a release" --type epic --silent
Invoke-Mx show $id --json
Invoke-Mx knowledge associate --project demo --mission $id
Invoke-Mx memory reconcile --no-model --json
Invoke-Mx memory lookup --mode archive --project demo --query release --no-model --json
```

Every command starts a fresh container. In a new PowerShell session, set
`$store` to the saved volume name and repeat the function definition and
error settings, not the initialization commands.
In Bash, create a fresh volume with `store=$(docker volume create)` and use
`mx() { docker run --rm -i --network none -v "$store:/data" mx:local "$@"; }`.

Mount the whole volume at `/data`. Docker seeds the private directory
`/data/.missions` on first use. It holds `mx.db`, SQLite sidecars, the derived
index and backups. Don't mount just the DB file or put it on a Windows shared
folder. Keep the volume private. Data is plaintext and deleting the volume
deletes the store and its local backups. Without the mount, `--rm` discards
your writes.

## Save a backup outside Docker

The first committed write each UTC day creates a snapshot. mx retains the
latest 14. A snapshot does **not** contain later writes. Check the date and
watch for backup warnings. Stop writers before copying. Use a new private
directory outside the checkout. On Windows first check that the parent
directory's inherited ACL restricts access to you and trusted administrators.

```powershell
$out = Join-Path $HOME ("mx-backup-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $out
if (!$IsWindows) { chmod 700 $out }
$copy = docker create -v "${store}:/data" mx:local version
try { docker cp "${copy}:/data/.missions/backup/." $out }
finally { docker rm $copy }
Get-ChildItem $out
```

## Restore to a new volume

Replace `mx-YYYYMMDD.db` below with the name of a trusted daily snapshot.
Check its integrity with Python 3 or another SQLite client. The Alpine helper
runs as container root to read the private file and set ownership in a new
volume. It mounts the snapshot read-only. The mx image has no shell.
Do not copy a live `mx.db` alone or reuse a previous index.

```powershell
$snapshot = (Resolve-Path -LiteralPath (Join-Path $out 'mx-YYYYMMDD.db')).Path
python -c '
import pathlib, sqlite3, sys
uri = pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro"
db = sqlite3.connect(uri, uri=True)
db.execute("select 1 from issues limit 1")
if db.execute("pragma integrity_check").fetchall() != [("ok",)]:
    sys.exit("Snapshot failed SQLite integrity check")
' $snapshot
$restore = "mx-restore-" + [guid]::NewGuid()
docker volume create $restore
docker run --rm -v "${restore}:/data" mx:local version
$helper = "alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf"
docker run --rm --network none -v "${restore}:/data" -v "${snapshot}:/snapshot:ro" $helper sh -ec 'test ! -e /data/.missions/mx.db; install -o 65532 -g 65532 -m 600 /snapshot /data/.missions/mx.db'
docker run --rm -v "${restore}:/data" mx:local list --json
docker run --rm -v "${restore}:/data" mx:local memory rebuild --json
```

Rebuild requires a v2 store. Leave the original volume untouched.
After checking the restored records, set `$store = $restore` to use the new volume.

## Optional semantic recall

Build the Candle variant and mount [prepared model files](../README.md#semantic-recall-and-duplicate-checks)
read-only. Choose the **parent** of `fast-bge-base-en-v1.5`. The user inside
the container needs read access. Neither image contains weights.

```powershell
docker build --build-arg SEMANTIC=1 -t mx:semantic ./mx
$models = (Resolve-Path 'C:\path\to\models').Path
function Invoke-MxSemantic {
    docker run --rm -i --network none -v "${store}:/data" -v "${models}:/models:ro" -e MEMORY_MODEL_DIR=/models mx:semantic @args
}
Invoke-MxSemantic memory reconcile --json
Invoke-MxSemantic memory status --verify --json
```

Repeat reconciliation until each nonempty collection reports `ready` and
zero pending passages. Rebuilding the keyword index removes vectors.

## Check a local build

With Python 3.10+ and Docker, these checks create disposable volumes, verify
lookup across containers, check a snapshot with SQLite and restore it into
a second volume. The second command also checks a model-backed duplicate.

```powershell
python scripts/test-docker.py mx:local
python scripts/test-docker.py mx:semantic --models $models
```
