#!/bin/bash
# nexplan board 每日备份：本地 tar 保留 30 份；配置 /etc/nexplan/backup-oss.conf 后同步 OSS。
# 安装：cp deploy/cloud/nexplan-backup.sh /usr/local/bin/nexplan-backup.sh && chmod 700
# 定时：cp deploy/cloud/nexplan-backup.cron.example /etc/cron.d/nexplan-backup（每日 03:10）
# OSS 启用：echo 'OSS_BUCKET=oss://<bucket>/<prefix>' > /etc/nexplan/backup-oss.conf
#   凭证：实例 RAM 角色（aliyun configure --mode EcsRamRole）或 aliyun configure AK。
set -euo pipefail
BOARD=/opt/nexplan/board
DEST=/opt/nexplan/backup
STAMP=$(date +%F)
TGZ="$DEST/board-$STAMP.tgz"
mkdir -p "$DEST"
tar -czf "$TGZ" -C "$BOARD" .nexplan
chown nexplan:nexplan "$TGZ"
# 完整性抽检：能列出全部条目
n=$(tar -tzf "$TGZ" | wc -l)
[ "$n" -gt 1000 ] || { echo "backup suspicious: only $n entries"; exit 1; }
# 本地保留 30 份
ls -1t "$DEST"/board-*.tgz 2>/dev/null | tail -n +31 | xargs -r rm -f
# OSS（可选）：conf 内定义 OSS_BUCKET=oss://bucket/prefix
if [ -f /etc/nexplan/backup-oss.conf ]; then
  . /etc/nexplan/backup-oss.conf
  aliyun oss cp "$TGZ" "$OSS_BUCKET/board-$STAMP.tgz" --force >/dev/null
  # OSS 保留 30 份（按对象名日期排序，删最旧）
  aliyun oss ls "$OSS_BUCKET/" 2>/dev/null | grep -oE "oss://[^[:space:]]+board-[0-9-]+\.tgz" | sort | head -n -30 | while read -r obj; do aliyun oss rm "$obj" --force >/dev/null; done
  echo "$(date -Is) backup ok (local+oss): $TGZ entries=$n size=$(du -h "$TGZ" | cut -f1)"
else
  echo "$(date -Is) backup ok (local only, oss conf missing): $TGZ entries=$n size=$(du -h "$TGZ" | cut -f1)"
fi