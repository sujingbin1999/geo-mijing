#!/usr/bin/env bash
# install.sh · 一键安装 systemd 服务（方案 A：具名隧道）
# 用法：在云主机上，进入 地球秘境_公网课堂 目录后执行  bash deploy/install.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then echo "!! 未找到 node，请先安装 Node 22+"; exit 1; fi
echo "应用目录: $APP_DIR"
echo "Node: $NODE_BIN ($($NODE_BIN -v))"

mkdir -p "$APP_DIR/logs"

# 把 unit 里的路径替换成实际目录
for u in geo-classroom geo-tunnel; do
  sed "s#/home/user/geo-classroom#$APP_DIR#g" "deploy/systemd/$u.service" > "/tmp/$u.service"
done
sed -i "s#^ExecStart=.*#ExecStart=$NODE_BIN server.js#" /tmp/geo-classroom.service

sudo cp /tmp/geo-classroom.service /etc/systemd/system/geo-classroom.service
sudo cp /tmp/geo-tunnel.service /etc/systemd/system/geo-tunnel.service
sudo systemctl daemon-reload
sudo systemctl enable geo-classroom
echo "已安装 geo-classroom.service（开机自启 + 崩溃自动重启）"

if [ -f /etc/cloudflared/config.yml ]; then
  sudo systemctl enable geo-tunnel
  echo "已安装 geo-tunnel.service（具名隧道）"
else
  echo "!! 未发现 /etc/cloudflared/config.yml —— 跳过隧道服务。"
  echo "   请按 deploy/README.md 第二节配置具名隧道后再执行："
  echo "   sudo systemctl enable --now geo-tunnel"
fi

sudo systemctl restart geo-classroom
sleep 2
echo "--- 健康检查 ---"
curl -s http://127.0.0.1:3000/api/health || echo "(尚未就绪，请查看 journalctl -u geo-classroom -n 30)"
echo
