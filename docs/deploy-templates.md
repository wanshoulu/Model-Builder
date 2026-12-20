# 部署模板：HTTPS 反向代理与数据备份

Model-Builder 默认以明文 HTTP 提供登录与工作台，公网暴露时应放在 HTTPS 反向代理后面。
下面给出 nginx / Caddy 两种最小可用配置，以及数据目录的备份与恢复命令。

## 前置

- 服务只监听本机：`.env` 中 `HOST=127.0.0.1`、`PORT=3011`。
- 反向代理时设置 `MT_TRUST_PROXY=1`（登录限速按 `X-Forwarded-For` 计真实客户端 IP）。
- 确保 `.env` 中 `MT_USERNAME` / `MT_PASSWORD` / `MT_TOKEN` 为强口令。
- 若从公网访问，用防火墙只放行 80/443，不直接放行 3011。

## nginx（含 WebSocket/SSE 穿透）

`/etc/nginx/conf.d/model-builder.conf`：

```nginx
server {
    listen 80;
    server_name your.domain.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name your.domain.com;

    ssl_certificate     /etc/letsencrypt/live/your.domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/your.domain.com/privkey.pem;

    client_max_body_size 200m;

    location / {
        proxy_pass http://127.0.0.1:3011;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "";
        proxy_buffering off;        # SSE 实时日志不缓冲
        proxy_read_timeout 3600s;   # SSE 长连接
    }
}
```

证书可用 certbot（`certbot --nginx -d your.domain.com`）自动签发与续期。

## Caddy

`/etc/caddy/Caddyfile`：

```caddyfile
your.domain.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3011 {
        flush_interval -1
    }
}
```

Caddy 自动申请/续期 Let's Encrypt 证书，并把 `X-Forwarded-For` 传给后端。

## 数据目录备份与恢复

全部状态位于 `data/`（任务、数据集、模型与推理服务注册表、通知设置、审计、个人令牌、评估结果、`auth.json`、`.secret-key`）：

```bash
# 备份（建议 cron 每日一次；先停服务或接受短时间不一致）
sudo systemctl stop model-builder
sudo tar -czf /home/ubuntu/backups/model-builder-$(date +%F-%H%M).tar.gz -C /home/ubuntu/model-builder data .env
sudo systemctl start model-builder

# 恢复
sudo systemctl stop model-builder
sudo tar -xzf /path/to/backup.tar.gz -C /home/ubuntu/model-builder
sudo systemctl start model-builder
```

注意：`.secret-key` 与 `.env` 一起备份，否则已加密保存的服务器凭据、推理服务 API Key 无法解密。
systemd 服务文件 `/etc/systemd/system/model-builder.service` 可单独备份：

```bash
sudo cp /etc/systemd/system/model-builder.service /home/ubuntu/backups/
```
