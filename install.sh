#!/usr/bin/env bash
set -euo pipefail
umask 077
usage() {
  printf '%s\n' 'Usage: ./install.sh [--pi] [--semantic] [--version X.Y.Z | --source]' \
    '  --pi        Register the checkout with Pi and install its maintenance script.' \
    '  --semantic  Select local Candle inference, without model weights.' \
    '  --version   Download a specific release (default: the version in mx/Cargo.toml).' \
    '  --source    Build this checkout with Cargo instead of downloading mx.'
}
pi=0
semantic=0
help=0
source_build=0
version=
while (($#)); do
  case "$1" in
    --pi) pi=1 ;;
    --semantic) semantic=1 ;;
    --source) source_build=1 ;;
    --version)
      if [[ ! ${2:-} =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then usage >&2; exit 2; fi
      version=$2
      shift ;;
    -h|--help) help=1 ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done
if ((help)); then usage; exit 0; fi
if ((source_build)) && [[ -n $version ]]; then usage >&2; exit 2; fi
root=$(cd "$(dirname "$0")" && pwd -P)

fetch() {
  curl -q --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
    --output "$stage/$1" "https://github.com/vixone/mission-stack/releases/download/v$version/$1"
}

stage_release() {
  local platform asset expected actual reported libc
  if [[ -z $version ]]; then
    version=$(awk -F '"' '/^version = / {print $2; exit}' "$root/mx/Cargo.toml")
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid mx release version' >&2; exit 1; }
  fi
  platform="$(uname -s)/$(uname -m)"
  case "$platform" in
    Darwin/arm64) asset=mx-aarch64-apple-darwin ;;
    Darwin/x86_64) asset=mx-x86_64-apple-darwin ;;
    Linux/aarch64|Linux/arm64) asset=mx-aarch64-unknown-linux-gnu ;;
    Linux/x86_64) asset=mx-x86_64-unknown-linux-gnu ;;
    *) echo "Unsupported platform $platform. Try ./install.sh --source or download mx manually." >&2; exit 1 ;;
  esac
  if [[ $platform == Linux/* ]]; then
    libc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
    if [[ ! $libc =~ ^glibc\ ([0-9]+)\.([0-9]+) ]] ||
       ((BASH_REMATCH[1] < 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] < 35))); then
      echo 'Linux binaries require glibc 2.35 or later (checked with getconf). Try ./install.sh --source.' >&2
      exit 1
    fi
  fi
  if ((semantic)); then asset+=-semantic; fi
  echo "Downloading $asset from v$version"
  fetch SHA256SUMS
  expected=$(awk -v name="$asset" '$2 == name {print $1}' "$stage/SHA256SUMS")
  if [[ ! $expected =~ ^[0-9a-f]{64}$ ]]; then
    echo "Missing, duplicate or invalid SHA-256 for $asset" >&2; exit 1
  fi
  fetch "$asset"
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum < "$stage/$asset")
  else
    actual=$(shasum -a 256 < "$stage/$asset")
  fi
  if [[ ${actual%% *} != "$expected" ]]; then echo "SHA-256 mismatch for $asset" >&2; exit 1; fi
  mv "$stage/$asset" "$stage/mx"
  chmod 755 "$stage/mx"
  reported=$("$stage/mx" version)
  if [[ $reported != "mx version $version" ]]; then echo "Unexpected mx version: $reported" >&2; exit 1; fi
  echo "$reported"
}

bin="$HOME/.local/bin"
state="$HOME/.missions"
agent="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
target="${MX_TARGET_DIR:-$root/mx/target}"
if ((pi)); then node -e 'require("node:sqlite")'; fi
mkdir -p "$bin" "$state"
stage="$bin/.mission-stack-install.lock"
mkdir "$stage" || { echo "Check for a running or interrupted install at $stage" >&2; exit 1; }
changed=()
finish() {
  local rc=$? name
  trap - EXIT
  if ((rc)); then
    for name in "${changed[@]:-}"; do
      [[ -n "$name" ]] || continue
      if [[ -f "$stage/$name.old" ]]; then mv -f "$stage/$name.old" "$bin/$name"; else rm -f "$bin/$name"; fi
    done
  fi
  rm -rf "$stage"
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if ((source_build)); then
  cargo_args=(build --release --locked --manifest-path "$root/mx/Cargo.toml" --target-dir "$target")
  if ((semantic)); then cargo_args+=(--features semantic); fi
  cargo "${cargo_args[@]}"
  install -m 755 "$target/release/mx" "$stage/mx"
  "$stage/mx" version
else
  stage_release
fi
files=(mx)
if ((pi)); then
  install -m 755 "$root/scripts/knowledge-maintain.mjs" "$stage/knowledge-maintain.mjs"
  files+=(knowledge-maintain.mjs)
fi
for name in "${files[@]}"; do
  dest="$bin/$name"
  if [[ -L "$dest" || ( -e "$dest" && ! -f "$dest" ) ]]; then echo "Refusing to replace $dest" >&2; exit 1; fi
  if [[ -f "$dest" ]]; then cp -p "$dest" "$stage/$name.old"; fi
done
for name in "${files[@]}"; do
  changed+=("$name")
  mv -f "$stage/$name" "$bin/$name"
done
if [[ ! -e "$HOME/Missions.md" && ! -L "$HOME/Missions.md" ]]; then
  cp -n "$root/protocol/Missions.md" "$HOME/Missions.md"
fi
if ((pi)); then
  mkdir -p "$agent"
  node - "$agent/settings.json" "$root" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const [file, root] = process.argv.slice(2);
const stat = fs.lstatSync(file, {throwIfNoEntry:false});
if (stat && !stat.isFile()) throw Error(`Expected a regular file: ${file}`);
const settings = stat ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('Invalid Pi settings');
if (settings.packages === undefined) settings.packages = [];
if (!Array.isArray(settings.packages)) throw Error('Invalid Pi packages');
const registered = settings.packages.some(entry => {
  const source = typeof entry === 'string' ? entry : entry?.source;
  if (typeof source !== 'string') return false;
  const local = path.resolve(path.dirname(file), source.replace(/^~(?=\/|$)/, process.env.HOME));
  return fs.existsSync(local) && fs.realpathSync(local) === root;
});
if (!registered) {
  settings.packages.push(root);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', {flag:'wx', mode:0o600});
  try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, {force:true}); }
}
JS
fi
echo "Installed ${files[*]} in $bin"
