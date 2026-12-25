#!/usr/bin/env bash
# healthcheck.sh · 探活 + 自动重启（可挂 cron：*/2 * * * * bash /path/deploy/healthcheck.sh）
PORT="${PORT:-3000}"
URL="http://127.0.0.1:${PORT}/api/health"
LOG="${LOG:-/tmp/geo-healthcheck.log}"

if curl -fsS --max-time 4 "$URL" >/dev/null 2>&1; then
  exit 0
fi

echo "$(date '+%F %T') 健康检查失败，尝试重启 geo-classroom" >> "$LOG"
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q '^geo-classroom.service'; then
  sudo systemctl restart geo-classroom
else
  # 无 systemd：直接拉起
  pkill -f "node server.js" 2>/dev/null || true
  sleep 1
  (cd "$(dirname "$0")/.." && nohup node server.js >> "$LOG" 2>&1 &)
fi
sleep 3
if curl -fsS --max-time 4 "$URL" >/dev/null 2>&1; then
  echo "$(date '+%F %T') 已恢复" >> "$LOG"
else
  echo "$(date '+%F %T') 重启后仍未恢复，请人工检查" >> "$LOG"
fi
