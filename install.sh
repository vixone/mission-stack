#!/usr/bin/env bash
set -euo pipefail
umask 077
usage() {
  printf '%s\n' 'Usage: ./install.sh [--pi] [--semantic]' \
    '  --pi        Register the checkout with Pi and install its maintenance script.' \
    '  --semantic  Build mx with local model support. The default build is model-free.'
}
pi=0
semantic=0
help=0
for option in "$@"; do
  case "$option" in
    --pi) pi=1 ;;
    --semantic) semantic=1 ;;
    -h|--help) help=1 ;;
    *) printf 'Unknown option: %s\n' "$option" >&2; usage >&2; exit 2 ;;
  esac
done
if ((help)); then usage; exit 0; fi
root=$(cd "$(dirname "$0")" && pwd -P)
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
cargo_args=(build --release --locked --manifest-path "$root/mx/Cargo.toml" --target-dir "$target")
if ((semantic)); then cargo_args+=(--features semantic); fi
cargo "${cargo_args[@]}"
install -m 755 "$target/release/mx" "$stage/mx"
"$stage/mx" version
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
