#!/usr/bin/env bash
set -euo pipefail

SKILL_REPO="${TACHIKOMA_SKILL_REPO:-pophirasawa/tachikoma}"
SKILL_REF="${TACHIKOMA_SKILL_REF:-main}"
RAW_BASE="https://raw.githubusercontent.com/${SKILL_REPO}/${SKILL_REF}/skills/tachikoma"
TARGET_DIR="$HOME/.agents/skills/tachikoma"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tachikoma-skill.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

mkdir -p "$TMP_DIR/scripts" "$TMP_DIR/bin"
curl -fsSL "$RAW_BASE/SKILL.md" -o "$TMP_DIR/SKILL.md"
curl -fsSL "$RAW_BASE/version.json" -o "$TMP_DIR/version.json"
curl -fsSL "$RAW_BASE/scripts/link-repo.sh" -o "$TMP_DIR/scripts/link-repo.sh"
curl -fsSL "$RAW_BASE/scripts/join-space.sh" -o "$TMP_DIR/scripts/join-space.sh"
curl -fsSL "$RAW_BASE/scripts/init-policy.sh" -o "$TMP_DIR/scripts/init-policy.sh"
curl -fsSL "$RAW_BASE/bin/tachikoma-responder.mjs" -o "$TMP_DIR/bin/tachikoma-responder.mjs"

chmod +x "$TMP_DIR/scripts/"*.sh "$TMP_DIR/bin/tachikoma-responder.mjs"
mkdir -p "$TARGET_DIR/scripts" "$TARGET_DIR/bin"
cp -f "$TMP_DIR/SKILL.md" "$TARGET_DIR/SKILL.md"
cp -f "$TMP_DIR/version.json" "$TARGET_DIR/version.json"
cp -f "$TMP_DIR/scripts/"*.sh "$TARGET_DIR/scripts/"
cp -f "$TMP_DIR/bin/tachikoma-responder.mjs" "$TARGET_DIR/bin/tachikoma-responder.mjs"
chmod +x "$TARGET_DIR/scripts/"*.sh "$TARGET_DIR/bin/tachikoma-responder.mjs"

for d in "$HOME/.codex/skills" "$HOME/.gemini/skills" "$HOME/.claude/skills" "$HOME/.cursor/skills"; do
  mkdir -p "$d"
  ln -sfn "$TARGET_DIR" "$d/tachikoma" 2>/dev/null || { rm -rf "$d/tachikoma" && cp -R "$TARGET_DIR" "$d/tachikoma"; }
done

echo "[tachikoma] Installed global Skill & Responder from github.com/${SKILL_REPO} (${SKILL_REF}) into $TARGET_DIR"
