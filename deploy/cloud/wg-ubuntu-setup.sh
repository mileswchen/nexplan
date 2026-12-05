#!/usr/bin/env bash
# Ubuntu peer for the nexplan WireGuard tunnel (overlay 10.8.0.3/24).
#   sudo bash wg-ubuntu-setup.sh          # install + key + conf, print UBUNTU_PUB
#   sudo bash wg-ubuntu-setup.sh --up     # after ECS peer added: bring up + enable at boot
# Idempotent: keeps existing key/conf; roaming across WiFi/NAT is automatic (keepalive 25).
set -euo pipefail
umask 077
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
command -v wg >/dev/null || { apt-get update -y && apt-get install -y wireguard; }
mkdir -p /etc/wireguard && chmod 700 /etc/wireguard
[ -f /etc/wireguard/client.key ] || { wg genkey > /etc/wireguard/client.key; chmod 600 /etc/wireguard/client.key; }
cat > /etc/wireguard/wg0.conf <<EOF
[Interface]
PrivateKey = $(cat /etc/wireguard/client.key)
Address = 10.8.0.3/24

[Peer]
PublicKey = UTr7g81t/ThXiM+LfIPcL2cYICihqdNe87b+bnCLYy8=
Endpoint = 182.92.101.218:51820
AllowedIPs = 10.8.0.0/24
PersistentKeepalive = 25
EOF
chmod 600 /etc/wireguard/wg0.conf
echo "UBUNTU_PUB=$(wg pubkey < /etc/wireguard/client.key)"
if [ "${1:-}" = "--up" ]; then
  wg show wg0 >/dev/null 2>&1 || wg-quick up wg0
  systemctl enable wg-quick@wg0
  wg show wg0
  echo "UP: try ping -c 2 10.8.0.1"
else
  echo "prepare done. Send UBUNTU_PUB to ops; after the ECS peer is added, re-run with --up."
fi
