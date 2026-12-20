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

> 凭证保存：默认写到应用目录下的 `data/sessions.json`。每次重新部署代码会换新实例，
> 旧的设备绑定会丢（重新粘贴一次教务链接即可）。需要跨部署保留，把 `DATA_DIR` 指到持久化位置，
> 或接入 Altare KV（见下）。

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
  `ACCESS_PASSWORD`（设置后开启 HTTP Basic Auth 访问口令，用户名 `ACCESS_USER` 默认 `admin`）。
- `Caddyfile` 里的域名按自己的改；Caddy 会自动向 Let's Encrypt 申请并续期证书，证书数据在 `./caddy/`。

## 数据与隐私

- 绑定教务链接后，凭证按设备独立保存在 `DATA_DIR/sessions.json`（每台设备一个 `hj_dev` Cookie，一年有效），
  180 天未更新自动清理；解除绑定只清当前设备。
- `/data/*` 不允许被当静态文件访问。
- 非官方应用，课表数据来自学校教务微信端接口，接口随时可能变。

## 接口

| 路径 | 说明 |
| --- | --- |
| `GET /api/proxy?url=...` | 转发教务页面，只允许 `https://jwxt.ecjtu.edu.cn/weixin/` |
| `GET /api/session` | 取回当前设备保存的 `weiXinID` |
| `POST /api/session` | 保存当前设备的 `weiXinID`（`{ "weiXinID": "..." }`） |
| `DELETE /api/session` | 清空当前设备的记录 |
