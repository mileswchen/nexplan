#!/usr/bin/env bash
# Run ON the ECS (Aliyun console Workbench paste is fine; no SSH needed).
#   bash wg-ecs-setup.sh <MAC_PUB>
# Generates the server key ON the ECS (private key never leaves it), brings up
# wg0 (10.8.0.1/24, UDP 51820), prints SERVER_PUB for the Mac client config.
# Security group afterwards: allow UDP 51820 from your egress /32 ONLY;
# remove any public TCP 22/443 inbound — ssh/web/MCP go through the tunnel.
set -euo pipefail
umask 077
MAC_PUB="${1:?usage: wg-ecs-setup.sh <mac-public-key>}"
if ! command -v wg >/dev/null; then
  if command -v apt-get >/dev/null; then
    apt-get update -y && apt-get install -y wireguard
  else
    # Alinux3 default repos lack wireguard-tools: try plus repo, then Aliyun EPEL mirror.
    dnf install -y wireguard-tools || {
      dnf install -y dnf-plugins-core && dnf config-manager --set-enabled plus || true
      dnf install -y wireguard-tools || {
        dnf install -y https://mirrors.aliyun.com/epel/epel-release-latest-8.noarch.rpm
        sed -i 's|^metalink=|#metalink=|; s|^#baseurl=.*epel|baseurl=https://mirrors.aliyun.com/epel|' /etc/yum.repos.d/epel*.repo
        dnf install -y wireguard-tools
      }
    }
  fi
fi
mkdir -p /etc/wireguard && chmod 700 /etc/wireguard
[ -f /etc/wireguard/server.key ] || { wg genkey > /etc/wireguard/server.key; chmod 600 /etc/wireguard/server.key; }
wg pubkey < /etc/wireguard/server.key > /etc/wireguard/server.pub
cat > /etc/wireguard/wg0.conf <<EOF
[Interface]
Address = 10.8.0.1/24
ListenPort = 51820
PrivateKey = $(cat /etc/wireguard/server.key)

[Peer]
# mac client
PublicKey = $MAC_PUB
AllowedIPs = 10.8.0.2/32
EOF
chmod 600 /etc/wireguard/wg0.conf
systemctl enable --now wg-quick@wg0
# peer-to-peer traffic (mac <-> ubuntu) needs forwarding on the hub
sysctl -w net.ipv4.ip_forward=1
echo "net.ipv4.ip_forward = 1" > /etc/sysctl.d/99-nexplan-wg.conf
systemctl --no-pager --lines=0 status wg-quick@wg0 | head -5
echo "SERVER_PUB=$(cat /etc/wireguard/server.pub)"
echo "OK: wg0 up on 10.8.0.1:51820/udp. Next: SG UDP 51820 from egress /32; drop public TCP 22/443."
