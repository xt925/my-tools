# 服务器部署记录

> 最后更新：2026-11-25。记录 my-tools 的线上部署情况，方便换电脑或隔一段时间后快速回忆。
> 当前为手动部署，未配置 CI/CD。

## 线上入口

| 内容 | 地址 |
| --- | --- |
| 站点 | https://tools.ruohao.com.cn |
| 摄像头 | https://tools.ruohao.com.cn/camera |
| Scrum Poker | https://tools.ruohao.com.cn/scrum-poker |

访问验证（2026-11-25）：

- 首页返回 200，HTTP 自动 301 跳转到 HTTPS
- `GET /api/media` 返回 200
- `/scrum-poker` 返回 200（SPA fallback 正常）
- Socket.IO 握手正常，支持 WebSocket upgrade
- 证书：Let's Encrypt，有效期至 2027-02-23

## 服务器

| 项 | 值 |
| --- | --- |
| 云厂商 | 阿里云 ECS |
| 公网 IP | 47.114.114.87 |
| SSH | `ssh -i ~/.ssh/eoe_deploy_key root@47.114.114.87` |
| SSH 端口 | 22 |
| 私钥 | 本机 `~/.ssh/eoe_deploy_key`（与 Echoes 项目共用） |

> 私钥不要提交到仓库，也不要发给别人。清理工作电脑前记得备份这个 key。
> 安全组只开放 22 / 80 / 443，应用端口 3001 不对外。

同一台服务器上还有：

- study-tool：pm2 进程 `english-study-server`，监听 `127.0.0.1:3000`
- Echoes：Docker 容器 `eoe-api`，监听 `127.0.0.1:8080`

## 架构

```
浏览器
  │ HTTPS 443
  ▼
nginx（tools.ruohao.com.cn）
  │ HTTP 反代
  ▼
127.0.0.1:3001  pm2 进程 my-tools（node server/index.js）
  ├── /            前端 dist（SPA fallback）
  ├── /api         接口
  ├── /media       照片/视频访问
  └── /socket.io   Scrum Poker 实时房间（WebSocket）
        │
        ▼
/var/www/my-tools/storage  照片与视频文件（持久化）
```

## 目录与进程

| 项 | 位置/值 |
| --- | --- |
| 代码目录 | `/var/www/my-tools` |
| 前端构建产物 | `/var/www/my-tools/dist` |
| 媒体存储 | `/var/www/my-tools/storage` |
| 进程管理 | pm2，进程名 `my-tools` |
| 运行端口 | 3001 |
| 运行方式 | `node server/index.js`，单实例 |
| 日志 | `pm2 logs my-tools` |

> Socket.IO 的房间数据在内存里，pm2 必须单实例（不要用 `-i max` 集群模式）。

## nginx

配置文件：`/etc/nginx/conf.d/my-tools.conf`

要点：

- `server_name tools.ruohao.com.cn`
- `client_max_body_size 500m`（视频上传，nginx 默认 1m 会直接 413）
- `/socket.io/` 配置了 `Upgrade` / `Connection` 头，`proxy_read_timeout 3600s`
- 其余请求反代到 `127.0.0.1:3001`
- `proxy_request_buffering off`，避免大文件先缓冲到 nginx 磁盘
- certbot 已配置 HTTPS，HTTP 会 301 跳转到 HTTPS

常用命令：

```bash
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl status nginx
sudo certbot renew --dry-run
```

## DNS

阿里云云解析：

| 主机记录 | 类型 | 值 |
| --- | --- | --- |
| tools | A | 47.114.114.87 |

## 日常更新

在服务器上执行：

```bash
cd /var/www/my-tools
git pull
npm ci
npm run build
pm2 restart my-tools
```

只改后端时最少执行 `git pull && pm2 restart my-tools`；改了前端必须重新 `npm run build`。

## 首次部署（从零）

```bash
node -v                                  # 需要 >=18，服务器目前为 22
sudo mkdir -p /var/www/my-tools
sudo chown -R $USER:$USER /var/www/my-tools
git clone https://github.com/xt925/my-tools.git /var/www/my-tools
cd /var/www/my-tools
npm ci
npm run build
pm2 start server/index.js --name my-tools
pm2 save
```

然后配置 nginx 与证书（见上文），并确认安全组开放 80/443。

## 验收

```bash
pm2 status
curl -I http://127.0.0.1:3001
curl -I https://tools.ruohao.com.cn
curl -s https://tools.ruohao.com.cn/api/media
curl -s "https://tools.ruohao.com.cn/socket.io/?EIO=4&transport=polling"
```

浏览器：`/camera` 允许摄像头后拍照；`/scrum-poker` 开两个窗口进同一房间验证实时同步。

## 已知限制与注意

1. 摄像头必须 HTTPS：`getUserMedia` 只在 HTTPS 或 localhost 可用。
2. 上传上限：nginx 500m、后端 2gb；后端 `express.raw` 会把整个文件读进内存，视频过长可能吃内存，可按需调小。
3. `storage/` 不能删：照片视频都在这里，更新代码时不要清目录；建议定期备份并关注磁盘 `df -h`。
4. 「打开文件夹」按钮线上无效：服务器没有桌面环境，`xdg-open` 会失败。
5. 暂无鉴权：知道地址即可上传/访问 `/media`。个人使用建议加 nginx Basic Auth（至少保护 `/api/media`、`/media`、`/api/open-folder`）或限制 IP。
6. Poker 房间只在内存中，服务器重启后清空；房间在最后一人离开时自动删除。

## 变更记录

- 2026-11-25：首次部署上线，域名 `tools.ruohao.com.cn`，HTTPS 证书签发完成。
