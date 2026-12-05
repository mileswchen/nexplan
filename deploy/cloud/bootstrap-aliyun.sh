#!/usr/bin/env bash
# Remote side (run as root on the ECS): idempotent install + restore + verify + services.
#   bash /tmp/bootstrap-aliyun.sh
# Expects /tmp/nexplan-board.tgz /tmp/nexplan-app.bundle /tmp/s0.json (pack-and-ship.sh).
# NEVER overwrites an existing /opt/nexplan/board/.nexplan (live data protection).
set -euo pipefail
APP=/opt/nexplan/app
BOARD=/opt/nexplan/board
RUN_USER=nexplan

echo "== deps"
if ! command -v node >/dev/null || [ "$(node -v | sed 's/v\([0-9]*\).*/\1/')" -lt 20 ]; then
  if command -v apt-get >/dev/null; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y nodejs
  else
    dnf module install -y nodejs:20 || dnf install -y nodejs
  fi
fi
command -v git >/dev/null || { command -v apt-get >/dev/null && apt-get install -y git || dnf install -y git; }
command -v tar >/dev/null || { command -v apt-get >/dev/null && apt-get install -y tar || dnf install -y tar; }
node -v

echo "== user + dirs"
id "$RUN_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$RUN_USER"
mkdir -p "$APP" "$BOARD" /opt/nexplan/backup /etc/nexplan

echo "== app code"
if [ ! -d "$APP/.git" ]; then
  git clone /tmp/nexplan-app.bundle "$APP"
else
  echo "app already present; skipping clone (upgrade manually: git pull && npm ci && build)"
fi
cd "$APP"
npm ci --no-audit --no-fund
npm run build

echo "== board restore (only if absent)"
if [ ! -d "$BOARD/.nexplan" ]; then
  tar -xzf /tmp/nexplan-board.tgz -C "$BOARD"
  find "$BOARD" -name '._*' -type f -delete   # AppleDouble junk from macOS tar, never board data
else
  echo "cloud board already exists; NOT overwriting"
fi
chown -R "$RUN_USER:$RUN_USER" /opt/nexplan

echo "== zero-loss verify"
sudo -u "$RUN_USER" node "$APP/scripts/board-migrate-check.mjs" snapshot "$BOARD/.nexplan" > /tmp/s1.json
node "$APP/scripts/board-migrate-check.mjs" verify /tmp/s0.json /tmp/s1.json

echo "== sshd key-only hardening (key auth already proven by this session)"
mkdir -p /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/99-nexplan.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
grep -q '^Include /etc/ssh/sshd_config.d/\*.conf' /etc/ssh/sshd_config || echo 'Include /etc/ssh/sshd_config.d/*.conf' >> /etc/ssh/sshd_config
sshd -t && { systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null || service sshd reload; }

echo "== mcp token"
if [ ! -f /etc/nexplan/mcp-token ]; then
  node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))' > /etc/nexplan/mcp-token
  chmod 600 /etc/nexplan/mcp-token
fi
TOKEN="$(cat /etc/nexplan/mcp-token)"

echo "== systemd units"
sed "s|CHANGE_ME_LONG_RANDOM|$TOKEN|" "$APP/deploy/cloud/nexplan-mcp.service" > /etc/systemd/system/nexplan-mcp.service
cp "$APP/deploy/cloud/nexplan-web.service" /etc/systemd/system/nexplan-web.service
systemctl daemon-reload
systemctl enable --now nexplan-web nexplan-mcp
sleep 3
systemctl --no-pager --lines=0 status nexplan-web nexplan-mcp | head -12

echo "== smoke (loopback only; TLS/nginx is a separate deliberate step)"
curl -s http://127.0.0.1:3344/api/workspace | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);console.log("web projects:",j.projects.length,"currentOrg:",j.currentOrg)})'
SID=$(curl -s -D - -o /dev/null -X POST http://127.0.0.1:3345/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Authorization: Bearer $TOKEN" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"bootstrap","version":"0"}}}' | grep -i mcp-session-id | tr -d '\r' | awk '{print $2}')
curl -s -X POST http://127.0.0.1:3345/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Authorization: Bearer $TOKEN" -H "mcp-session-id: $SID" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' >/dev/null
curl -s -X POST http://127.0.0.1:3345/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Authorization: Bearer $TOKEN" -H "mcp-session-id: $SID" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | grep '^data: ' | sed 's/^data: //' | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{console.log("mcp tools:",JSON.parse(d).result.tools.length)})'

echo
echo "BOOTSTRAP OK."
echo "MCP bearer token (store safely): $TOKEN"
echo "Next: nginx+TLS (deploy/cloud/nginx-nexplan.conf.example), security-group 443 whitelist,"
echo "      admin password + enforce-permissions, then client cutover. Until TLS is up, reach it via:"
echo "      ssh -L 3344:127.0.0.1:3344 -L 3345:127.0.0.1:3345 nexplan-aliyun"
