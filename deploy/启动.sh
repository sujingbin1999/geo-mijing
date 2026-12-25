#!/usr/bin/env bash
# 启动.sh · 临时隧道 + 守护（无域名时的降级方案）
# 用法：bash deploy/启动.sh
set -u
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR" || exit 1
PORT="${PORT:-3000}"
export PORT
LOG_DIR="$APP_DIR/logs"; mkdir -p "$LOG_DIR"
SRV_LOG="$LOG_DIR/server.log"
TUN_LOG="$LOG_DIR/tunnel.log"
URL_FILE="$APP_DIR/公网入口.txt"

ensure_server() {
  if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then return 0; fi
  echo "[$(date '+%T')] 启动 node server.js ..."
  nohup node server.js >> "$SRV_LOG" 2>&1 &
  sleep 2
}

ensure_tunnel() {
  if pgrep -f "cloudflared tunnel --url http://127.0.0.1:${PORT}" >/dev/null 2>&1; then return 0; fi
  echo "[$(date '+%T')] 新建临时隧道 ..."
  nohup cloudflared tunnel --url "http://127.0.0.1:${PORT}" --no-autoupdate > "$TUN_LOG" 2>&1 &
  for i in $(seq 1 30); do
    sleep 1
    HOST="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUN_LOG" | tail -1 || true)"
    if [ -n "$HOST" ]; then
      echo "$HOST" > "$URL_FILE"
      echo "[$(date '+%T')] 公网地址: $HOST  （已写入 公网入口.txt）"
      return 0
    fi
  done
  echo "[$(date '+%T')] 隧道地址尚未分配，稍后重试"
  return 1
}

ensure_server
ensure_tunnel || true

# 守护循环：30 秒一次；服务挂了立即重启；隧道连续 3 次探活失败才重建
FAIL=0
while true; do
  sleep 30
  if ! curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    echo "[$(date '+%T')] 服务无响应，重启"
    pkill -f "node server.js" 2>/dev/null || true
    sleep 1
    ensure_server
  fi
  if pgrep -f "cloudflared tunnel --url http://127.0.0.1:${PORT}" >/dev/null 2>&1; then
    FAIL=0
  else
    FAIL=$((FAIL+1))
    if [ "$FAIL" -ge 3 ]; then
      echo "[$(date '+%T')] 隧道连续 3 次探活失败，重建"
      ensure_tunnel || true
      FAIL=0
    fi
  fi
done
