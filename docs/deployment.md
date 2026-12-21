# 服务器部署记录

> 最后更新：2026-12-21。记录 my-tools 的线上部署情况，方便换电脑或隔一段时间后快速回忆。
> 当前未配置 CI/CD，支持在 `/admin` 部署后台一键发布，也可按「日常更新」手动发布。

## 线上入口

| 内容 | 地址 |
| --- | --- |
| 站点 | https://tools.ruohao.com.cn |
| 摄像头 | https://tools.ruohao.com.cn/camera |
| Scrum Poker | https://tools.ruohao.com.cn/scrum-poker |
| SVG 描边转轮廓 | https://tools.ruohao.com.cn/svg-outline |
| 部署后台 | https://tools.ruohao.com.cn/admin |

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
  ├── /admin       部署后台页面
  ├── /api         接口
  ├── /api/admin   后台登录、发布状态、发布/取消接口
  ├── /media       照片/视频访问
  └── /socket.io   Scrum Poker 实时房间（WebSocket）
        │
        ▼
/var/www/my-tools
  ├── storage              照片与视频文件（持久化）
  ├── .deploy/             发布日志与状态（gitignore）
  └── .admin.json          部署后台管理员账号（gitignore，可选环境变量）
```

## 目录与进程

| 项 | 位置/值 |
| --- | --- |
| 代码目录 | `/var/www/my-tools` |
| 前端构建产物 | `/var/www/my-tools/dist` |
| 媒体存储 | `/var/www/my-tools/storage` |
| 部署后台账号 | `/var/www/my-tools/.admin.json` 或环境变量（见「部署后台」） |
| 发布日志/状态 | `/var/www/my-tools/.deploy/deploy.log`、`status.json` |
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
git pull --ff-only
npm ci --include=dev
npm run build
pm2 restart my-tools
```

只改后端时最少执行 `git pull --ff-only && pm2 restart my-tools`；改了前端或依赖必须重新 `npm ci --include=dev && npm run build`。

## 部署后台（一键发布）

访问 `https://tools.ruohao.com.cn/admin`，登录后点击「开始发布」，服务端会依次执行：

```
git pull --ff-only
npm ci --include=dev
npm run build
pm2 restart my-tools
```

说明：

- 首次使用该功能仍需 SSH 手动更新一次代码（见「日常更新」）。
- 发布任务由独立进程执行，关闭页面不会中断；`pm2 restart` 重启服务后页面会自动重连并显示结果。
- 运行日志：`/var/www/my-tools/.deploy/deploy.log`，状态文件：`/var/www/my-tools/.deploy/status.json`（均已 gitignore）。
- 同一时间只允许一个发布任务。
- 发布中（`git pull` / `npm ci` / `npm run build` 阶段）可点击「取消发布」，取消后按钮变为「重试发布」；进入「重启服务」阶段后不可取消。
- 每个步骤都有超时保护，超时会自动终止当前命令并标记失败，可直接重试。默认超时：拉取代码 60 秒、安装依赖 300 秒、构建 300 秒、重启 60 秒；可用环境变量 `DEPLOY_PULL_TIMEOUT_SECONDS`、`DEPLOY_INSTALL_TIMEOUT_SECONDS`、`DEPLOY_BUILD_TIMEOUT_SECONDS`、`DEPLOY_RESTART_TIMEOUT_SECONDS` 调整（修改后需重启服务生效）。
- 拉取代码禁用了终端交互提示（`GIT_TERMINAL_PROMPT=0`），避免凭据询问卡住；`git pull` 使用 `--ff-only`，服务器存在分叉提交时会直接失败并提示，不会产生合并提交。
- 状态取值：`running`（发布中）、`restarting`（重启服务中）、`success`（成功）、`failed`（失败）、`cancelled`（已取消）。服务重启后会把停在 `restarting` 的任务自动判定为成功；若发布进程意外退出，状态查询会把任务标记失败并清理残留子进程。
- 发布任务运行在独立进程组中；取消或超时会同时终止 runner 和当前命令（`git` / `npm` 等）及其子进程。

相关实现文件：

| 文件 | 作用 |
| --- | --- |
| `src/pages/AdminDeploy.jsx` | 部署后台页面（登录、步骤进度、日志、取消/重试） |
| `server/admin.js` | 管理员账号校验、Cookie 会话、`/api/admin/*` 路由 |
| `server/deploy.js` | 发布状态读写、启动/取消/状态同步 |
| `server/deploy-runner.js` | 独立发布进程：按步骤执行命令、超时与信号处理 |

管理员账号（单账号）二选一配置：

方式一：在服务器项目根目录创建 `.admin.json`（推荐，改完即生效，无需重启）：

```bash
cd /var/www/my-tools
printf '{\n  "username": "admin",\n  "password": "换成一个强密码"\n}\n' > .admin.json
chmod 600 .admin.json
```

方式二：环境变量 `ADMIN_USERNAME`、`ADMIN_PASSWORD`（优先级高于 `.admin.json`，修改后需重启进程使环境变量生效）。可选 `DEPLOY_PM2_APP` 指定 pm2 进程名，默认 `my-tools`。

安全说明：

- 未配置账号时后台登录会直接禁用。
- 登录态使用 HttpOnly + SameSite=Strict 的签名 Cookie，有效期 12 小时；修改密码后旧登录态自动失效。
- 同一 IP 连续输错 8 次密码会锁定 10 分钟。
- 部署命令固定写死，不接受前端传入的命令参数。
- 如在本地开发环境测试，可用 `ADMIN_USERNAME=admin ADMIN_PASSWORD=xxx DEPLOY_ROOT=/tmp/xxx npm run dev` 隔离真实仓库。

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

然后配置 nginx 与证书（见上文），确认安全组开放 80/443，并按「部署后台」创建 `.admin.json`。

## 验收

```bash
pm2 status
curl -I http://127.0.0.1:3001
curl -I https://tools.ruohao.com.cn
curl -I https://tools.ruohao.com.cn/svg-outline
curl -I https://tools.ruohao.com.cn/admin
curl -s https://tools.ruohao.com.cn/api/admin/session
curl -s https://tools.ruohao.com.cn/api/media
curl -s "https://tools.ruohao.com.cn/socket.io/?EIO=4&transport=polling"
```

浏览器：`/camera` 允许摄像头后拍照；`/scrum-poker` 开两个窗口进同一房间验证实时同步；`/svg-outline` 验证示例转换、上传和下载；`/admin` 验证登录页（未配置账号时会提示未配置）。

## 已知限制与注意

1. 摄像头必须 HTTPS：`getUserMedia` 只在 HTTPS 或 localhost 可用。
2. 上传上限：nginx 500m、后端 2gb；后端 `express.raw` 会把整个文件读进内存，视频过长可能吃内存，可按需调小。
3. `storage/` 不能删：照片视频都在这里，更新代码时不要清目录；建议定期备份并关注磁盘 `df -h`。
4. 「打开文件夹」按钮线上无效：服务器没有桌面环境，`xdg-open` 会失败。
5. 暂无鉴权：知道地址即可上传/访问 `/media`。个人使用建议加 nginx Basic Auth（至少保护 `/api/media`、`/media`、`/api/open-folder`）或限制 IP。
6. Poker 房间只在内存中，服务器重启后清空；房间在最后一人离开时自动删除。
7. 部署后台是单管理员账号，没有多用户和操作审计；`.admin.json` 必须 `chmod 600`，不要提交到仓库。若忘记密码，修改 `.admin.json` 后旧登录态立即失效。
8. 部署后台执行 `git pull --ff-only`：如果服务器上有本地提交或历史分叉，发布会直接失败，需要先 SSH 登录处理分叉。
9. 发布期间不要同时手动执行 `npm ci` / `npm run build` / `pm2 restart`；如果新代码导致服务启动失败，需要 SSH 登录后回滚或手动修复。

## 变更记录

- 2026-11-25：首次部署上线，域名 `tools.ruohao.com.cn`，HTTPS 证书签发完成。
- 2026-12-21：新增 SVG 描边转轮廓工具页与 `/admin` 部署后台（单管理员账号、一键发布、取消/重试、步骤超时保护）。
