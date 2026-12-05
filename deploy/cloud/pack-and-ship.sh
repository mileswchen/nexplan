#!/usr/bin/env bash
# Local side: snapshot + pack + ship + remote bootstrap, in one command.
#   bash deploy/cloud/pack-and-ship.sh [ssh-alias]     (default: nexplan-aliyun)
# Prereq: ~/.ssh/config Host alias points at the ECS and the public key is bound
# to the instance (console: 实例 -> 密钥对 -> 绑定). Security group allows 22 from you.
# NOTE: for the FINAL cutover stop local services first (see runbook §1); an initial
# ship while idle is safe because bootstrap never overwrites an existing cloud board.
set -euo pipefail
ALIAS="${1:-nexplan-aliyun}"
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
BOARD="${NEXPLAN_BOARD:-$HOME/nexplan-board/.nexplan}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "== snapshot local board"
node "$HERE/scripts/board-migrate-check.mjs" snapshot "$BOARD" > "$TMP/s0.json"

echo "== pack board (git history included) + app bundle"
tar --no-mac-metadata -czf "$TMP/nexplan-board.tgz" -C "$(dirname "$BOARD")" "$(basename "$BOARD")"
git -C "$HERE" bundle create "$TMP/nexplan-app.bundle" --all

echo "== ship to $ALIAS"
scp -q "$TMP/nexplan-board.tgz" "$TMP/nexplan-app.bundle" "$TMP/s0.json" "$HERE/deploy/cloud/bootstrap-aliyun.sh" "$ALIAS:/tmp/"

echo "== remote bootstrap"
ssh "$ALIAS" 'bash /tmp/bootstrap-aliyun.sh'
