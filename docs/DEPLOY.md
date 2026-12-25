# 部署指南

## 0. 前置

- Node.js ≥ 20（推荐 22：内置 `node:sqlite`；低于 22 自动降级 JSON 文件）
- 零依赖，无需 `npm install`
- `deploy/` 目录已提供 systemd 单元、守护脚本、健康检查、内网穿透模板，可参考使用

## 1. 准备

```bash
sudo mkdir -p /opt/geo-mijing && cd /opt/geo-mijing
# 放入仓库文件（git clone 或 scp）

cp data/private/roster.example.json data/private/roster.json
# 编辑 roster.json 填入真实名单（不入库）

# 可选：配置大模型（AI 导师 / 开放题初判）
cp data/private/llm.example.json data/private/llm.json
# 填入 key / base / model；llm.json 已列入 .gitignore
```

名单格式：

```json
{ "classes": { "高一(1)班": [["学号", "姓名"], ...] } }
```

## 2. 环境变量

```bash
export PORT=3000
export SECRET="$(head -c 32 /dev/urandom | base64)"   # 生产必须设置
export TEACHER_TOKEN="你的教师口令"
export XUEKAO_URL="https://xuekao.example.edu.cn/"     # 学考中心（独立项目）地址
export GEO_DATA_DIR=/var/lib/geo-mijing                # 可选：数据目录放独立卷
# 可选：云数据库（见 docs/CLOUD_STORE.md）
# export STORE_DRIVER=cloud CLOUD_STORE_URL=... CLOUD_STORE_KEY=...
```

## 3. systemd

`/etc/systemd/system/geo-mijing.service`：

```ini
[Unit]
Description=Geo Mijing Classroom
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/geo-mijing
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
Environment=PORT=3000
Environment=SECRET=请替换为随机长串
Environment=TEACHER_TOKEN=请替换为教师口令
Environment=GEO_DATA_DIR=/var/lib/geo-mijing
Environment=XUEKAO_URL=https://xuekao.example.edu.cn/

[Install]
WantedBy=multi-user.target
```

```bash
sudo mkdir -p /var/lib/geo-mijing && sudo chown -R $USER /var/lib/geo-mijing
sudo systemctl daemon-reload && sudo systemctl enable --now geo-mijing
curl -s http://127.0.0.1:3000/api/health
```

`deploy/install.sh`、`deploy/healthcheck.sh`、`deploy/systemd/` 提供了同类脚本，按实际路径修改后可直接用。

## 4. Docker

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=3000 GEO_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "server.js"]
```

```bash
docker build -t geo-mijing .
docker run -d --name geo-mijing -p 3000:3000 \
  -e SECRET=请替换 -e TEACHER_TOKEN=请替换 \
  -e XUEKAO_URL=https://xuekao.example.edu.cn/ \
  -v geo-mijing-data:/data geo-mijing
```

## 5. Nginx 反向代理 + HTTPS

```nginx
server {
    listen 443 ssl;
    server_name geo.example.edu.cn;
    ssl_certificate     /etc/ssl/fullchain.pem;
    ssl_certificate_key /etc/ssl/privkey.pem;

    client_max_body_size 4m;          # 作品 HTML 上传上限，与 server 的 BODY_LIMIT 对齐

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;      # AI 导师可能较慢
    }

    # 教师接口与看板建议限制来源
    location ~ ^/(admin|content|api/export|api/backup|api/restore|api/roster|api/reset) {
        allow 10.0.0.0/8;
        deny all;
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## 6. 与「学考中心」联调

学考中心是独立项目（独立端口，默认 3200）。主项目只需设置 `XUEKAO_URL`，学习中心的「进入学考中心」按钮走 `/go/xuekao` 302 跳转。
两个项目**各自维护自己的名单与数据**；如需同一份名单，可让两者都通过 `GEO_ROSTER` 指向同一个外部文件（注意：令牌密钥由名单派生，两边 `SECRET` 不同则令牌不通用，需各自登录）。

## 7. 上线检查清单

- [ ] `SECRET`、`TEACHER_TOKEN` 已改成强随机值
- [ ] `data/private/roster.json` 已放入真实名单且不入库
- [ ] `data/` 在持久化目录（容器用卷）
- [ ] `/api/health` 返回 `ok:true`、`store:"sqlite"`、`lessons:21`、`roster:真实人数`
- [ ] 学生登录、闯一关、刷新后进度仍在
- [ ] 教师口令可进 `/admin`，无口令访问被拒
- [ ] `data/backups/` 出现当日备份；`/api/backups` 可列出
- [ ] `XUEKAO_URL` 已设置且 `/go/xuekao` 302 到正确地址
- [ ] 反代已对教师接口做来源限制；`client_max_body_size` 足够
- [ ] 如需云存储：`STORE_DRIVER=cloud` 且 `/api/health` 报 `store:"cloud"`
