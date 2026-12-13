#!/usr/bin/env bash
# Run from the checkout root on a native runner. Refuse mismatched tags and hosts.
set -euo pipefail
tag=${1:?expected vMAJOR.MINOR.PATCH}
target=${2:?expected Rust host triple}
dist=${3:?expected new output directory}
version=$(awk -F '"' '/^version = / {print $2; exit}' mx/Cargo.toml)
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || $tag != "v$version" ]]; then
  echo "Expected tag v$version, got $tag" >&2
  exit 1
fi
host=$(rustc -vV | awk '/^host:/ {print $2}')
if [[ $host != "$target" ]]; then echo "Expected $target, got $host" >&2; exit 1; fi
ext=
if [[ $target == *-windows-msvc ]]; then ext=.exe; fi
mkdir "$dist"
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
for suffix in '' -semantic; do
  args=(build --release --locked --manifest-path mx/Cargo.toml --target-dir mx/target)
  if [[ -n $suffix ]]; then args+=(--features semantic); fi
  cargo "${args[@]}"
  mx="$dist/mx-$target$suffix$ext"
  cp "mx/target/release/mx$ext" "$mx"
  (
    export HOME="$sandbox/home$suffix" MX_DB="$sandbox/store$suffix/mx.db" MX_BACKUP_DIR="$sandbox/backup$suffix"
    unset MEMORY_MODEL_DIR
    mkdir -p "$HOME" "$(dirname "$MX_DB")"
    [[ $("$mx" version) == "mx version $version" ]]
    id=$("$mx" create 'Release smoke test' --type epic --silent)
    "$mx" show "$id" --json | grep 'Release smoke test'
    "$mx" knowledge init --json
    "$mx" memory reconcile --no-model --json
    "$mx" memory status --verify --json | grep '"verified":true'
  )
done
