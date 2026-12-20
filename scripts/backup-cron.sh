#!/usr/bin/env bash
# Hourly safe backup of Tachikoma SQLite DB + Git workspaces to a private backup directory/repo
set -euo pipefail

DATA_DIR="${1:-./data}"
BACKUP_DIR="${2:-./backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"

mkdir -p "$BACKUP_DIR/db"
if [[ -f "$DATA_DIR/tachikoma.db" ]]; then
  sqlite3 "$DATA_DIR/tachikoma.db" ".backup '$BACKUP_DIR/db/tachikoma-$STAMP.db'"
  # Keep latest 48 snapshots
  ls -1t "$BACKUP_DIR/db"/tachikoma-*.db | tail -n +49 | xargs -r rm -f
  echo "[tachikoma-backup] Hot-backed up SQLite -> $BACKUP_DIR/db/tachikoma-$STAMP.db"
fi

# Push any workspace Git repos that have a 'backup' remote configured
if [[ -d "$DATA_DIR/workspaces" ]]; then
  for repo in "$DATA_DIR/workspaces"/*; do
    if [[ -d "$repo/.git" ]] && git -C "$repo" remote | grep -qx "backup"; then
      echo "[tachikoma-backup] Pushing workspace $(basename "$repo") to backup remote..."
      git -C "$repo" push backup main || echo "[tachikoma-backup] Warning: push failed for $(basename "$repo")"
    fi
  done
fi
