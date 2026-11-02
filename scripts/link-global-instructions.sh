#!/bin/sh
set -eu

MASTER_FILE="$(cd "$(dirname "$0")/.." && pwd)/GLOBAL_INSTRUCTIONS.md"

if [ ! -f "$MASTER_FILE" ]; then
  echo "error: master file not found: $MASTER_FILE" >&2
  exit 1
fi

link_instructions() {
  target="$1"
  mkdir -p "$(dirname "$target")"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    mv "$target" "$target.bak"
    echo "backed up existing file: $target.bak"
  fi
  ln -sfn "$MASTER_FILE" "$target"
  echo "linked: $target -> $MASTER_FILE"
}

link_instructions "$HOME/.claude/CLAUDE.md"
link_instructions "$HOME/.codex/AGENTS.md"
link_instructions "$HOME/.gemini/GEMINI.md"
