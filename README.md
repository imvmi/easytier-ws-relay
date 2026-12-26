# EasyTier WebSocket Relay for Cloudflare Workers

部署在 Cloudflare Workers 上的 [EasyTier](https://github.com/EasyTier/EasyTier) 第三方服务端，帮助你的设备互相发现、打洞直连，打洞失败时中继流量。Cloudflare 免费版即可使用。

> 本项目仅供学习交流使用，目前处于早期阶段，欢迎提交 Issue 和 Pull Request。

## 部署

先生成一个接入密钥 `ACCESS_TOKEN`，只有知道它的客户端才能接入（至少 16 位，只能包含字母、数字、`-` 和 `_`）：

```bash
openssl rand -hex 32
```

然后从下面三种方式中任选一种。

### 方式一：一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/imvmi/easytier-ws-relay)

按页面提示登录 Cloudflare、连接 GitHub，并填写 `ACCESS_TOKEN`。

### 方式二：从 Git 仓库部署

1. Fork 本仓库。
2. 在 [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) 导入你的 Fork。
3. 项目名称填 `easytier-ws-relay-worker`，构建命令留空，部署命令填 `npm run deploy`。
4. 部署完成后，在 Worker 的“设置 → 变量和机密”中添加 Secret `ACCESS_TOKEN`。

之后向 Fork 推送代码会自动重新部署。

### 方式三：命令行部署

需要 Node.js 22.19 或更高版本。

```bash
npm ci
npx wrangler login
npx wrangler secret put ACCESS_TOKEN
npm run deploy
```

如需自定义 Worker 名称、路由等，把 `wrangler.toml` 复制为 `wrangler.production.toml` 再修改，用 `npm run deploy:prod` 部署。改了 Worker 名称时，设置密钥的命令也要加上 `--config wrangler.production.toml`。

### 检查与绑定域名

访问 `https://<你的域名>/healthz`，返回 `ok` 即部署成功。提示 `ACCESS_TOKEN is missing or invalid` 说明密钥未设置或格式不对。

默认的 `*.workers.dev` 域名在部分网络下无法访问，建议在 Worker 的“设置 → 域和路由”中绑定自己的域名（需已托管在同一个 Cloudflare 账号下）。

## 连接客户端

在 EasyTier 中把节点地址设为：

```
wss://<你的域名>:0/ws/<ACCESS_TOKEN>
```

端口 `0` 表示使用协议默认端口。命令行示例：

```bash
easytier-core -i 10.144.144.1 --network-name <网络名> --network-secret <网络密钥> -p "wss://<你的域名>:0/ws/<ACCESS_TOKEN>"
```

每台设备使用相同的网络名和网络密钥，`-i` 填不同的虚拟 IP。

> **安全提示：** 上面的地址等同于密码，不要公开；泄露后请更换 `ACCESS_TOKEN` 并更新所有客户端。`network-secret` 是进入内部网络的凭据，务必使用强密钥。建议同时[限制可接入的网络](#限制可接入的网络)。

## 可选配置

在 Worker 的“设置 → 变量和机密”中添加，都不是必填。

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `NETWORK_SECRETS` | 无 | [限制可接入的网络](#限制可接入的网络)，建议设置（Secret） |
| `STATS_TOKEN` | 无 | [状态页](#状态页)密钥，不设置则关闭（Secret） |
| `DEVICES_TOKEN` | 无 | [设备列表](#状态页)密钥，不设置则关闭（Secret） |
| `WS_PATH` | `ws` | 客户端地址中的路径 |
| `EASYTIER_DISABLE_RELAY` | `1` | 优先直连，中继只作兜底。设为 `0` 关闭 |
| `EASYTIER_BLOCK_RELAY_DATA` | `0` | 设为 `1` 彻底禁止中继数据，此时无法直连的设备之间**不能通信** |
| `EASYTIER_DAILY_REQUEST_LIMIT` | `100000` | 每天的请求额度，见[免费额度](#免费额度)。付费版请设为 `0`（不限） |
| `EASYTIER_MAX_CONNS_PER_IP` | `32` | 单个 IP 的连接数上限，`0` 为不限 |
| `EASYTIER_MAX_ONLINE_PEERS` | `128` | 每个网络的在线设备数上限，`0` 为不限 |
| `EASYTIER_MAX_CONTROL_MSGS_PER_SEC` | `50` | 单个连接每秒的控制消息数上限，超出会断开，`0` 为不限 |
| `EASYTIER_AUTO_BAN_MINUTES` | `10` | 某个 IP 反复超出上述消息上限时，拒绝其新连接的分钟数，`0` 为关闭 |
| `LOCATION_HINT` | `apac` | 服务所在[地区](https://developers.cloudflare.com/durable-objects/reference/data-location/#supported-locations-1)，如 `wnam`（北美西部）、`weur`（西欧），`auto` 为自动选择。只在首次创建时生效 |
| `EASYTIER_DEBUG` | `0` | 设为 `1` 输出详细日志，仅用于排查问题 |

不建议把变量写进 `wrangler.toml` 的 `[vars]`，否则每次部署都会覆盖控制台中的同名变量。

### 限制可接入的网络

默认情况下，持有 `ACCESS_TOKEN` 的客户端可以使用任意网络名。设置 `NETWORK_SECRETS` 后，只有列出的网络且密钥正确才能接入，即使 `ACCESS_TOKEN` 泄露，外人也无法抢注你的网络名。

1. 在本仓库目录下生成密钥摘要，按提示输入 `network-secret`：

   ```bash
   npm run network-digest -- <网络名>
   ```

2. 把结果填入 Secret `NETWORK_SECRETS`，多个网络写在同一个 JSON 对象里：

   ```json
   {"my-network": "digest:<64 位十六进制>"}
   ```

摘要同样不要公开。格式有误时服务会拒绝所有连接，可访问 `/healthz` 查看提示。更换 `network-secret` 后要同步更新。

### 状态页

![状态页（示例数据）](docs/status-page.png)

设置 `STATS_TOKEN` 后，打开 `https://<你的域名>/status` 并输入该密钥，可查看在线设备数、流量、额度用量和拦截次数。

再设置 `DEVICES_TOKEN`，并在状态页输入，还可以查看设备列表（会显示设备名）。

两个密钥的格式要求与 `ACCESS_TOKEN` 相同，三者不能重复。

也可以用接口接入监控系统，加 `?format=prometheus` 输出 Prometheus 格式。每次查询计 1 次请求，建议间隔不少于 1 分钟：

```bash
curl -H "Authorization: Bearer <STATS_TOKEN>" "https://<你的域名>/stats"
```

### 免费额度

Cloudflare 免费版每天有 100,000 次请求额度，北京时间 8 点重置。估算用量达到 90% 时，服务会暂停中继数据，直到重置：已直连的设备不受影响，设备仍可接入和打洞，但**只能靠中继通信的设备在此期间不通**。

## 本地开发

```bash
npm ci
cp .dev.vars.example .dev.vars  # 然后填写 ACCESS_TOKEN
npm run dev       # 监听所有网卡；只监听本机用 npm run start
npm test          # 单元测试
npm run test:e2e  # 端到端测试（仅 Linux x86_64，会下载官方客户端）
```

本地客户端地址为 `ws://<本机 IP>:8787/ws/<ACCESS_TOKEN>`。

## 许可证与免责声明

[MIT License](./LICENSE)。本项目仅供学习交流使用，请勿用于任何商业用途或非法用途，使用本项目造成的任何后果，原作者概不负责。
