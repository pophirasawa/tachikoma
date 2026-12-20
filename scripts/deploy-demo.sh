#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEMO_ROOT="${TACHIKOMA_DEMO_ROOT:-$HOME/.local/share/tachikoma-demo}"
APP_DIR="$DEMO_ROOT/app"
DATA_DIR="$DEMO_ROOT/data"

SKIP_BUILD=0
if [[ "${1:-}" == "--skip-build" ]]; then
  SKIP_BUILD=1
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "[deploy-demo] Building Tachikoma in $SRC_DIR ..."
  (cd "$SRC_DIR" && npm run build)
fi

echo "[deploy-demo] Syncing isolated runtime copy -> $APP_DIR ..."
mkdir -p "$APP_DIR/apps/server" "$APP_DIR/apps/web" "$APP_DIR/packages/shared" "$APP_DIR/skills/tachikoma" "$DATA_DIR"

cp "$SRC_DIR/package.json" "$APP_DIR/package.json"
cp "$SRC_DIR/apps/server/package.json" "$APP_DIR/apps/server/package.json"
cp "$SRC_DIR/packages/shared/package.json" "$APP_DIR/packages/shared/package.json"

rsync -a --delete "$SRC_DIR/packages/shared/dist/" "$APP_DIR/packages/shared/dist/"
rsync -a --delete "$SRC_DIR/apps/server/dist/" "$APP_DIR/apps/server/dist/"
rsync -a --delete "$SRC_DIR/apps/web/dist/" "$APP_DIR/apps/web/dist/"
rsync -a --delete "$SRC_DIR/skills/tachikoma/" "$APP_DIR/skills/tachikoma/"
rsync -a --delete "$SRC_DIR/node_modules/" "$APP_DIR/node_modules/"

if systemctl --user list-unit-files tachikoma.service >/dev/null 2>&1; then
  echo "[deploy-demo] Restarting tachikoma.service ..."
  systemctl --user daemon-reload
  systemctl --user restart tachikoma.service
  sleep 1
  systemctl --user is-active tachikoma.service
fi

echo "[deploy-demo] Done! Demo app: $APP_DIR | Demo data: $DATA_DIR"
