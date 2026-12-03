#!/bin/sh
set -eu

BINARY="${1:?usage: smoke-binary.sh <path-to-wf-binary>}"
ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
BINARY="$(cd "$(dirname "$BINARY")" && pwd)/$(basename "$BINARY")"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
cd "$WORK_DIR"

run_clean() {
  env -i PATH=/usr/bin:/bin HOME="$WORK_DIR" "$BINARY" "$@"
}

run_clean --help > help.out
diff -u "$ROOT_DIR/scripts/sea/golden/help.txt" help.out
echo "ok: --help matches golden output"

EXPECTED_VERSION="$(node -p "require('$ROOT_DIR/package.json').version")"
run_clean issue:cowsay 2>/dev/null | grep -F "wf v$EXPECTED_VERSION is installed and working!" > /dev/null
echo "ok: issue:cowsay reports v$EXPECTED_VERSION"

mkdir -p "$WORK_DIR/ui-repo" "$WORK_DIR/.wf/playwright"
(
  cd "$WORK_DIR/ui-repo"
  git init -q
  git config user.email smoke@example.com
  git config user.name smoke
  echo '{"scripts":{"dev":"true"}}' > package.json
  printf 'ai:\n  - provider: anthropic\n    model: claude-sonnet-5-5\nstages:\n  review:\n    provider: anthropic\n    model: claude-sonnet-5-5\n    backend: cli\n' > wf.config.yaml
  git add package.json
  env -i PATH=/usr/bin:/bin HOME="$WORK_DIR" WF_SKIP_PLAYWRIGHT_INSTALL=1 WF_NODE_PATH="$(command -v node)" \
    "$BINARY" issue:review --verify-ui -r "$WORK_DIR/ui-repo" > "$WORK_DIR/verify-ui.out" 2>&1 || true
)
grep -F "[ui-verification] installing Playwright" "$WORK_DIR/verify-ui.out" > /dev/null
if grep -F "not available in the single-binary build" "$WORK_DIR/verify-ui.out" > /dev/null; then
  echo "smoke: --verify-ui still reports the single-binary limitation" >&2
  exit 1
fi
echo "ok: --verify-ui reaches the first-run Playwright install"

file "$BINARY"
if [ "$(uname -s)" = "Darwin" ]; then
  codesign -v "$BINARY"
  echo "ok: codesign verified"
fi
