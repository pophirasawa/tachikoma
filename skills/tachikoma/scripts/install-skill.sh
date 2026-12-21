#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CANONICAL="$HOME/.agents/skills/tachikoma"

mkdir -p "$CANONICAL/scripts" "$CANONICAL/bin"
cp "$SRC_DIR/bin/tachikoma-responder.mjs" "$CANONICAL/bin/tachikoma-responder.mjs"
chmod +x "$CANONICAL/bin/tachikoma-responder.mjs"
cp "$SRC_DIR/SKILL.md" "$CANONICAL/SKILL.md"
if [ -f "$SRC_DIR/version.json" ]; then
  cp "$SRC_DIR/version.json" "$CANONICAL/version.json"
fi
cp "$SRC_DIR/scripts/link-repo.sh" "$CANONICAL/scripts/link-repo.sh"
cp "$SRC_DIR/scripts/join-space.sh" "$CANONICAL/scripts/join-space.sh"
cp "$SRC_DIR/scripts/init-policy.sh" "$CANONICAL/scripts/init-policy.sh"
chmod +x "$CANONICAL/scripts/link-repo.sh" "$CANONICAL/scripts/join-space.sh" "$CANONICAL/scripts/init-policy.sh"

for dir in "$HOME/.codex/skills" "$HOME/.gemini/skills" "$HOME/.claude/skills" "$HOME/.cursor/skills"; do
  mkdir -p "$dir"
  ln -sfn "$CANONICAL" "$dir/tachikoma"
done

echo "[tachikoma] Universal skill installed at $CANONICAL"
echo "[tachikoma] Symlinked for Codex, Gemini CLI, Claude Code, and Cursor."
