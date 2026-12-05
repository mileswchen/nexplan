#!/bin/bash
# 轮换 nexplan MCP Bearer token：同步 raw 文件 + env 文件 + systemd 单元，重启生效。
# 安装：cp deploy/cloud/nexplan-rotate-mcp-token.sh /usr/local/bin/nexplan-rotate-mcp-token && chmod 700
# 注意：restart 会使存量 MCP session 失效（unknown session 404），客户端需重新 initialize。
set -euo pipefail
new=$(openssl rand -hex 32)
printf "%s\n" "$new" > /etc/nexplan/mcp-token
chmod 600 /etc/nexplan/mcp-token
printf "NEXPLAN_MCP_TOKEN=%s\n" "$new" > /etc/nexplan/mcp-token.env
chmod 600 /etc/nexplan/mcp-token.env
unit=/etc/systemd/system/nexplan-mcp.service
if grep -q "^Environment=NEXPLAN_MCP_TOKEN=" "$unit"; then
  sed -i "s|^Environment=NEXPLAN_MCP_TOKEN=.*|EnvironmentFile=/etc/nexplan/mcp-token.env|" "$unit"
elif ! grep -q "^EnvironmentFile=/etc/nexplan/mcp-token.env" "$unit"; then
  sed -i "/^Environment=NEXPLAN_MCP_TRUST_SUBNET=/a EnvironmentFile=/etc/nexplan/mcp-token.env" "$unit"
fi
systemctl daemon-reload
systemctl restart nexplan-mcp
echo "rotated, fingerprint: $(printf %s "$new" | sha256sum | cut -c1-12)"