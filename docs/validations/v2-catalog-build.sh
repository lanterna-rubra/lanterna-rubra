#!/usr/bin/env bash
# V2 — catalog build inside the compiled executable.
#
# Installs a control repo's dependencies (lifecycle scripts disabled) and bundles its recipes
# using nothing but the compiled `lr` executable: no `bun` on PATH, an empty HOME.
#
#   bun run build:cli && bash docs/validations/v2-catalog-build.sh [path-to-lr]
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"; ARCH="$(uname -m)"; [ "$ARCH" = "x86_64" ] && ARCH=x64; [ "$ARCH" = "aarch64" ] && ARCH=arm64
LR_SRC="${1:-$REPO/dist/lr-$OS-$ARCH}"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/pack" "$WORK/home" "$WORK/bin"
cp "$LR_SRC" "$WORK/bin/lr"

for p in core declarative sdk; do (cd "$REPO/packages/$p" && bun pm pack --destination "$WORK/pack" >/dev/null 2>&1); done

# From here on: no bun, a minimal PATH, an empty HOME (so no warm package cache either).
clean() { env -i PATH=/usr/bin:/bin HOME="$WORK/home" NO_COLOR=1 "$@"; }
clean sh -c 'command -v bun >/dev/null && { echo "bun is on PATH"; exit 1; } || echo "bun on PATH: no"'

cd "$WORK"
clean "$WORK/bin/lr" init control >/dev/null
cd control
clean "$WORK/bin/lr" recipe new v2-code >/dev/null

# Point at the packed packages, and add a dependency that has an install script.
python3 - "$WORK" <<'PY'
import json, sys
work = sys.argv[1]
j = json.load(open("package.json"))
j["devDependencies"]["@lanterna-rubra/sdk"] = f"file:{work}/pack/lanterna-rubra-sdk-0.1.0.tgz"
j["devDependencies"]["esbuild"] = "0.25.0"
j["overrides"] = {
    "@lanterna-rubra/core": f"file:{work}/pack/lanterna-rubra-core-0.1.0.tgz",
    "@lanterna-rubra/declarative": f"file:{work}/pack/lanterna-rubra-declarative-0.1.0.tgz",
}
json.dump(j, open("package.json", "w"), indent=2)
PY

echo "--- install (cold cache), from the executable acting as bun"
time clean BUN_BE_BUN=1 "$WORK/bin/lr" install --ignore-scripts 2>&1 | tail -4
echo "--- esbuild's postinstall replaces bin/esbuild with a native binary; with scripts disabled it must still be the JS shim:"
file node_modules/esbuild/bin/esbuild | sed "s#$WORK/##"

echo "--- reinstall from the lockfile (warm cache)"
rm -rf node_modules
time clean BUN_BE_BUN=1 "$WORK/bin/lr" install --ignore-scripts --frozen-lockfile 2>&1 | tail -2

echo "--- bundle and load the recipes"
time clean "$WORK/bin/lr" validate
ls .lanterna-rubra/cache/bundles | sed 's/^/bundle: /'
echo "--- run the tests through the executable"
clean "$WORK/bin/lr" test 2>&1 | tail -4
