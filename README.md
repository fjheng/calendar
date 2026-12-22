# 日历

学校教务课表的第三方客户端（网页版 PWA）。单文件前端 + 一个 Node 小服务，零第三方依赖，
部署到公网后手机浏览器「添加到主屏幕」即可全屏使用。

## 目录

```
app/
├── index.html      前端全部代码（单文件）
├── serve.js        服务：静态文件 + /api/proxy + /api/session
├── api/proxy.js    教务取数代理（白名单只放行 jwxt.ecjtu.edu.cn/weixin/）
├── manifest.json   PWA 清单
├── sw.js           离线缓存
├── icons/          180 / 192 / 512 图标
└── package.json
package.json        启动入口（npm start → node app/serve.js）
Procfile            Altare 等平台识别用：web: node app/serve.js
docker-compose.yml  自建服务器容器编排：应用（node:22-alpine）+ Caddy（自动 HTTPS）
Caddyfile           Caddy 站点配置
```

## 部署到 Altare（App Hosting）

仓库根目录已有 `package.json` 和 `Procfile`，Altare 会自动识别为 Node.js 应用：

- 运行时：Node.js 24（默认即可）
- 根目录：`./`
- 构建命令：留空（无第三方依赖，不需要安装）
- 启动命令：`node app/serve.js`（或由 `Procfile` 自动带出）
- 应用监听 `0.0.0.0:$PORT`；`ALTARE=1` 时自动信任 `X-Forwarded-*`，HTTPS 下 Cookie 带 `Secure`

部署后拿到 `https://<应用名>.go.altare.global`，手机浏览器打开后「添加到主屏幕」。

### 用 Altare KV 跨部署保留凭证（推荐）

Altare App Hosting 每次重新部署会换新实例，本地磁盘上的 `data/sessions.json` 会丢。
把 Altare 的 KV 命名空间连接到应用后，凭证改存 KV，重新部署不丢：

1. 控制台 **Storage → KV → Create namespace**，名字随意（如 `calendar`）。
2. 打开这个命名空间 → **Connect** 标签 → 选应用、访问权限选 Read and write → **Connect**。
   Altare 会自动给应用加上 `KV_URL`、`KV_NAMESPACE`、`KV_TOKEN` 三个环境变量并重新部署。
   （终端等价：`altr kv attach calendar <应用名>`）
3. 重新部署完成后，`sessions.json` 这个键会出现在 KV 里，之后每次部署都保留。

`KV_URL`、`KV_NAMESPACE`、`KV_TOKEN` 三个环境变量都设置时启用 KV；不设置时照旧写本地文件。
首次启用时如果 KV 为空、本地 `data/sessions.json` 有数据，会自动搬一次到 KV。

## 本地运行

```bash
npm start              # http://localhost:8787
# 或
cd app && node serve.js
```

## 自建服务器容器部署

```bash
docker compose up -d
```

- `app` 以只读方式挂进容器（`./app:/app:ro`），`./data` 挂到 `/data` 保存凭证，重建容器不丢。
- 环境变量：`PORT`（默认 8787）、`DATA_DIR`（默认 `./data`）、`TRUST_PROXY=1`（在反向代理后信任 `X-Forwarded-*`）、
  `ACCESS_PASSWORD`（设置后开启 HTTP Basic Auth 访问口令，用户名 `ACCESS_USER` 默认 `admin`）、
  `KV_URL` / `KV_NAMESPACE` / `KV_TOKEN`（设置后改用 Altare KV 保存凭证）。
- `Caddyfile` 里的域名按自己的改；Caddy 会自动向 Let's Encrypt 申请并续期证书，证书数据在 `./caddy/`。

## 数据与隐私

- 绑定教务链接后，凭证按设备独立保存（每台设备一个 `hj_dev` Cookie，一年有效），
  180 天未更新自动清理；解除绑定只清当前设备。存储位置：设置 KV 环境变量时是 Altare KV 的
  `sessions.json` 键，否则是 `DATA_DIR/sessions.json`。
- `/data/*` 不允许被当静态文件访问。
- 非官方应用，课表数据来自学校教务微信端接口，接口随时可能变。

## 接口

| 路径 | 说明 |
| --- | --- |
| `GET /api/proxy?url=...` | 转发教务页面（HTML），只允许 `https://jwxt.ecjtu.edu.cn/weixin/` |
| `GET /api/image?url=...` | 转发教务站的图片（校历原图等），原样回传图片字节，白名单同 `/api/proxy` |
| `GET /api/session` | 取回当前设备保存的 `weiXinID` |
| `POST /api/session` | 保存当前设备的 `weiXinID`（`{ "weiXinID": "..." }`） |
| `DELETE /api/session` | 清空当前设备的记录 |
