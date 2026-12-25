# 地球秘境 · 公网课堂 —— 部署与固定入口（P0-1）

> 目标：学生随时能打开，服务挂了自动拉起，域名不再漂移。

## 一、先看结论

| 方案 | 入口 | 手机端 | 需要什么 | 推荐度 |
|---|---|---|---|---|
| **A. 具名隧道（Cloudflare Named Tunnel）** | `geo.你的域名` 永久固定 | ✅ 正常 | 一个域名（托管在 Cloudflare，免费套餐即可） | ⭐⭐⭐⭐⭐ |
| **B. 国内云 + 备案域名** | `geo.你的域名` | ✅ 最稳 | 国内服务器 + 已备案域名 | ⭐⭐⭐⭐ |
| C. 临时隧道（trycloudflare） | `xxx.trycloudflare.com`，每次重建都变 | ⚠️ 可能被拦 | 什么都不用 | ⭐⭐（降级用） |
| D. 机房局域网 | `http://172.16.32.154:3000` | — | 同网段 | 课堂现场用 |

**现在的痛点是 C**：云主机重启后 `cloudflared` 和 `node` 都被终止，临时隧道域名被回收，学生就打不开了。
本目录的脚本把「重启后要人工敲命令」变成「开机自动拉起 + 挂了自动重启」。

---

## 二、方案 A：具名隧道（推荐，一次配置永久固定）

前置：一个域名，DNS 托管在 Cloudflare（免费套餐即可）。

在**云主机**上依次执行：

```bash
# 1) 装 cloudflared（若未装）
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared
chmod +x /usr/local/bin/cloudflared

# 2) 登录（浏览器打开它给的链接，选你的域名）
cloudflared tunnel login

# 3) 创建隧道（名字随便，这里叫 geo-classroom）
cloudflared tunnel create geo-classroom
#   → 输出里会给出 credentials 文件路径，形如 ~/.cloudflared/<UUID>.json

# 4) 把 DNS 指过去（把 geo 换成你想要的子域名）
cloudflared tunnel route dns geo-classroom geo.你的域名

# 5) 填配置（复制本目录的 cloudflared/config.yml.example）
sudo mkdir -p /etc/cloudflared
sudo cp ~/.cloudflared/<UUID>.json /etc/cloudflared/geo-classroom.json
sudo cp deploy/cloudflared/config.yml.example /etc/cloudflared/config.yml
#   编辑 /etc/cloudflared/config.yml，把 hostname 改成 geo.你的域名

# 6) 装成开机自启服务（systemd）
sudo cp deploy/systemd/geo-classroom.service /etc/systemd/system/
sudo cp deploy/systemd/geo-tunnel.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now geo-classroom geo-tunnel

# 7) 验收
curl -s http://127.0.0.1:3000/api/health
curl -s https://geo.你的域名/api/health
```

之后：云主机重启 → systemd 自动拉起服务与隧道 → 域名不变。

> 云主机若没有 systemd（容器环境），用 `deploy/启动.sh` 的守护模式（见第四节）。

---

## 三、方案 B：国内云 + 备案域名（手机端最稳）

如果 A 的域名仍被某些国产浏览器拦，就走国内：

1. 买一台国内轻量服务器（2 核 2G 足够），装 Node 22。
2. 域名完成 ICP 备案，解析到服务器公网 IP。
3. 用 Nginx 反代 `127.0.0.1:3000`，配 HTTPS 证书（Let's Encrypt 或云厂商免费证书）。
4. 用 `deploy/systemd/geo-classroom.service` 守护 Node 进程。

> 说明：这套代码零依赖、单进程，迁移到任何 Linux 机器只需拷目录 + `node server.js`。

---

## 四、方案 C：临时隧道 + 守护（当前云主机的降级方案）

没有域名时用它，但要知道域名会变：

```bash
cd 地球秘境_公网课堂
bash deploy/启动.sh
```

脚本会：
1. 检查 `node server.js` 是否在跑，没跑就拉起；
2. 检查 `cloudflared` 临时隧道是否在跑，没跑就新建；
3. 把新的公网地址写进 `公网入口.txt` 并打印到屏幕；
4. 进入守护循环：每 30 秒探一次 `/api/health`，服务挂了自动重启；隧道连续 3 次探活失败才重建（避免域名乱跳）。

> 仍然不完美：临时隧道被回收后域名必然变。**要永久固定，必须走方案 A 或 B。**

---

## 五、Windows 本机（机房 / 办公室）

```powershell
# 启动服务（默认 3000 端口）
$env:PORT=3000; node server.js

# 或双击项目根目录的 启动上课版.bat
```

开机自启（任务计划程序）：

```powershell
schtasks /create /tn "GeoClassroom" /tr "powershell -NoProfile -ExecutionPolicy Bypass -File \"D:\workbuddy\高中地理AI辅助教学设计系列-学生主体\地球秘境_公网课堂\deploy\win\start.ps1\"" /sc onstart /ru SYSTEM
```

---

## 六、健康检查与备份

| 项 | 说明 |
|---|---|
| `GET /api/health` | 返回 `{ok, uptime, store:'sqlite', storeRows, backupCount, lastBackup, lessons, roster}`，无需登录，供探针/守护使用 |
| 自动备份 | 每天 03:00 前首次访问时做一份，存 `data/backups/geo-YYYYMMDD-HHMMSS.db`，保留 30 份 |
| 手动备份 | 教师端 `POST /api/admin/backup?token=...` |
| 备份列表 | 教师端 `GET /api/admin/backups?token=...` |
| 一键还原 | 教师端 `POST /api/admin/restore-backup?token=...`，body `{name:'geo-...db'}` |
| 存储引擎 | SQLite（`data/geo.db`，WAL 模式，事务写入）；无 `node:sqlite` 时自动降级回 JSON |

---

## 七、目录

```
deploy/
├─ README.md                     本文件
├─ 启动.sh                        临时隧道 + 守护（降级方案）
├─ install.sh                    一键安装 systemd 服务（方案 A）
├─ healthcheck.sh                探活 + 自动重启（可挂 cron）
├─ cloudflared/config.yml.example 具名隧道配置模板
├─ systemd/geo-classroom.service   Node 服务单元
├─ systemd/geo-tunnel.service      cloudflared 隧道单元
└─ win/start.ps1                  Windows 启动脚本
```
