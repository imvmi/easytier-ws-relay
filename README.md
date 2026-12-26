# EasyTier WebSocket Relay for Cloudflare Workers

## 项目简介

该项目是 EasyTier 的第三方服务端实现。EasyTier 是一个去中心化 P2P 组网程序，官方代码使用 Rust 实现。本项目使用 Cloudflare Worker + Durable Object 实现了 JavaScript 版本的 WebSocket 服务端，支持网络转发与 P2P 打洞信息交换。

项目使用 Claude 进行开发，目前处于早期阶段，还存在很多问题，欢迎提交代码或 issue。

> **注意：本项目仅供学习交流使用**

## 技术架构

- 基于 Cloudflare Workers 和 Durable Objects
- 使用 WebSocket 协议进行实时通信
- 采用 Protocol Buffers 进行高效序列化
- 支持消息加密与完整性保护
- 模块化设计，便于扩展和维护

## 部署到 Cloudflare

三种方式任选其一，都需要设置接入密钥 `ACCESS_TOKEN`（Secret）：至少 16 位，只能包含字母、数字、`-` 和 `_`。可以这样生成：

```bash
openssl rand -hex 32
```

只有知道密钥的客户端才能接入。未设置或不符合要求时，服务拒绝所有连接。其他可选项见[配置变量](#配置变量)。

### 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/imvmi/easytier-ws-relay)

按页面提示登录 Cloudflare 并连接 GitHub，填写 `ACCESS_TOKEN`（Secret）。Cloudflare 会把仓库复制到你的 GitHub 账号，并自动创建 Durable Object、构建和部署。完成后可[绑定自定义域名](#绑定自定义域名)。

### 从 Git 仓库部署

1. Fork 本仓库。
2. 在 [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) 导入 Git 仓库，选中你的 Fork。
3. 项目名称填 `easytier-ws-relay-worker`（与 `wrangler.toml` 的 `name` 一致），构建命令留空，部署命令填 `npm run deploy`。
4. 部署完成后，在 Worker 的“设置 → 变量和机密”添加 Secret `ACCESS_TOKEN`。
5. 可[绑定自定义域名](#绑定自定义域名)。之后向 Fork 推送代码会自动重新部署。

### 命令行部署

需要 Node.js 22.19 或更高版本。

```bash
npm ci
npx wrangler login
npx wrangler secret put ACCESS_TOKEN
npm run verify
npm run deploy
```

`verify` 只做打包和 Wrangler dry-run，不会部署。

如需使用个人配置（账户 ID、路由、Worker 名称等），把 `wrangler.toml` 复制为 `wrangler.production.toml`（已被 Git 忽略），修改后用 `npm run deploy:prod` 部署。如果改了 Worker 名称，设置密钥时也要带上 `--config wrangler.production.toml`。

### 绑定自定义域名

部署后会得到一个 `*.workers.dev` 地址。该域名在部分网络环境下可能无法访问，建议绑定自己的域名：在 Worker 的“设置 → 域和路由”中添加自定义域。域名需要已托管在同一个 Cloudflare 账号下。

### 检查部署结果

访问 `https://<你的域名>/healthz`，返回 `ok` 即部署成功；提示 `ACCESS_TOKEN is missing or invalid` 则需要先设置接入密钥。然后按[客户端连接说明](#客户端连接说明)配置 EasyTier。

> 带密钥的客户端地址等同于密码，不要公开或提交到仓库。泄露后更换 `ACCESS_TOKEN`，并更新所有客户端。同时请为 EasyTier 网络设置强 `network-secret`，它是进入内部网络的凭据。

## 配置变量

除 `ACCESS_TOKEN` 外都是可选的。在 Worker 的“设置 → 变量和机密”中添加，之后重新部署会保留。`ACCESS_TOKEN`、`NETWORK_SECRETS`、`STATS_TOKEN` 和 `DEVICES_TOKEN` 用 Secret 类型，其余用文本类型。

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `ACCESS_TOKEN` | 无，必填 | 接入密钥 |
| `NETWORK_SECRETS` | 无 | [允许接入的网络](#限制可接入的网络)，建议设置，使用 Secret 类型 |
| `WS_PATH` | `ws` | WebSocket 路径，完整路径为 `/<WS_PATH>/<ACCESS_TOKEN>` |
| `EASYTIER_DISABLE_RELAY` | `1` | [优先直连](#优先直连)，中继只作兜底。设为 `0` 关闭 |
| `EASYTIER_BLOCK_RELAY_DATA` | `0` | 设为 `1` [禁止中继数据](#优先直连) |
| `EASYTIER_MAX_CONNS_PER_IP` | `32` | 每个房间内单个 IP 的连接数上限，超出返回 429。`0` 为不限 |
| `EASYTIER_MAX_ONLINE_PEERS` | `128` | 每个网络同时在线的节点数上限。`0` 为不限 |
| `EASYTIER_MAX_CONTROL_MSGS_PER_SEC` | `50` | 单个连接每秒发给服务端的控制消息数，允许 10 秒的突发量，超出则断开。不限制中继数据。`0` 为不限 |
| `EASYTIER_AUTO_BAN_MINUTES` | `10` | [自动临时拉黑](#自动临时拉黑)的时长（分钟）。`0` 为关闭 |
| `EASYTIER_DAILY_REQUEST_LIMIT` | `100000` | 每天的请求额度，[用到 90% 时暂停中继数据](#免费额度保护)。`0` 为不限，付费版请设为 `0` |
| `STATS_TOKEN` | 无 | [状态页和监控接口](#监控)的密钥，不设置则关闭，使用 Secret 类型 |
| `DEVICES_TOKEN` | 无 | [设备列表](#监控)的密钥，不设置则关闭，使用 Secret 类型 |
| `EASYTIER_DEBUG` | `0` | 设为 `1` 输出每个数据包的日志，只用于排查问题 |
| `LOCATION_HINT` | `apac` | [Durable Object 地区](#durable-object-地区配置) |

可选变量也可以写在 `wrangler.toml` 的 `[vars]` 中，但每次部署都会覆盖控制台里的同名变量。

### 限制可接入的网络

默认情况下，持有 `ACCESS_TOKEN` 的客户端可以使用任意网络名，同名网络以先接入者的密钥为准。设置 `NETWORK_SECRETS` 后，只有列出的网络能接入，并且密钥必须正确。这样即使 `ACCESS_TOKEN` 泄露，外人也无法抢注你的网络名。

值是一个 JSON 对象，键为网络名，值为密钥摘要：

```json
{"my-network": "digest:<64 位十六进制>"}
```

摘要用下面的命令生成，按提示输入 `network-secret`：

```bash
npm run network-digest -- my-network
```

多个网络写在同一个 JSON 对象里。值也可以直接写 `network-secret` 明文，但这个密钥同时用于端到端加密，建议只保存摘要。摘要本身也能用于接入，同样不要公开。

格式有误时，服务会拒绝所有连接，`/healthz` 会给出提示。更换 `network-secret` 后要同步更新这个变量。

### 自动临时拉黑

同一 IP 在 10 分钟内有 5 次因控制消息过快被断开时，服务端会在 10 分钟内拒绝它的新连接，避免它反复重连消耗额度。

已有的连接不受影响，所以同一出口 IP 后的其他设备不会被断开，但在此期间断线的设备要等拉黑结束才能重新接入。名单按房间记录，到期自动解除。

### 免费额度保护

Cloudflare 免费版每天有 100,000 次 Durable Object 请求（每收到 20 条 WebSocket 消息计 1 次），UTC 0 点（北京时间 8 点）重置。用完后整个服务都会中断，而消耗最多的是中继数据。

因此估算用量达到 `EASYTIER_DAILY_REQUEST_LIMIT` 的 90% 时，服务端会暂停中继数据，到重置时恢复。已直连的节点不受影响，节点仍可接入和打洞，但**只能靠中继通信的节点在此期间不通**。

用量按房间分别估算，不含同一账号下其他房间和其他 Worker 的用量。使用多个房间时请把额度分摊给每个房间。

### 监控

设置 Secret `STATS_TOKEN` 后可以查看运行状态。格式要求与 `ACCESS_TOKEN` 相同，但两者不能一样。

**状态页：** 用浏览器打开 `https://<你的域名>/status`，输入 `STATS_TOKEN`。页面显示在线节点数、近 24 小时趋势、额度用量、中继流量和拦截次数，每分钟刷新一次，切到后台时暂停。密钥只保存在当前标签页。加 `?room=<房间名>` 查看其他房间。

**接入密钥错误：** “今日拦截”里的这一项不为 0，说明有客户端填错了 `ACCESS_TOKEN`，或者有人在猜。为了不让外人借此消耗额度，错误次数合并上报，持续出现时最多延迟约 10 分钟，数字是近似值。所有房间的错误都计入默认房间。

**设备列表：** 默认关闭。它会显示设备名，因此使用单独的 Secret `DEVICES_TOKEN`，格式要求相同，且不能与 `ACCESS_TOKEN` 或 `STATS_TOKEN` 一样。设置后在状态页输入即可查看：

- **在线时长**从本次连接算起，重连后重新计算。
- **直连设备**是与它直接相连的设备数和同网络其他设备总数，由客户端上报。
- **近 5 分钟、中继流量**表示它是否有数据经过服务端，以及本次连接的累计量（收发合计）。
- 不显示网络名、IP 和密钥。经其他设备接入的设备没有单独的时长和流量。

显示设备列表时，每次刷新多计 1 次请求。

![状态页（示例数据）](docs/status-page.png)

**接口：**

```bash
curl -H "Authorization: Bearer <STATS_TOKEN>" "https://<你的域名>/stats"
```

返回在线节点数、当天的中继流量、拒绝次数、估算请求数、近 24 小时的每小时数据和限制配置等。状态页和接口都是只读的，`/stats` 不包含网络名、主机名、IP 或密钥。设备列表的接口是 `/devices`，用 `DEVICES_TOKEN` 查询。加 `?room=<房间名>` 查询其他房间，加 `?format=prometheus` 输出 Prometheus 格式。

计数按 UTC 日期清零，是近似值，以 Cloudflare 控制台为准。每次查询或页面刷新也计 1 次请求，建议间隔不少于 1 分钟。

## 本地开发

```bash
npm ci
cp .dev.vars.example .dev.vars  # 然后填写 ACCESS_TOKEN
npm run dev    # 监听所有网卡，局域网内的设备可以连接
npm run start  # 只监听本机
npm test       # 运行单元测试
npm run test:e2e  # 用官方 EasyTier 客户端做端到端测试（仅 Linux x86_64，会下载客户端）
```

本地开发时，变量写在项目根目录的 `.dev.vars` 文件中（已被 Git 忽略）。

## 项目结构

```
easytier-ws-relay/
├── protos/                 # Protocol Buffers 定义
│   ├── google
│   │   └── protobuf
│   │       └── timestamp.proto
│   ├── common.proto        # 通用协议定义
│   ├── error.proto         # 错误协议定义
│   └── peer_rpc.proto      # 对等节点 RPC 协议定义
├── src/
│   ├── worker/             # Worker 实现
│   │   ├── core/           # Worker 核心功能
│   │   │   ├── basic_handlers.js   # 基础处理器
│   │   │   ├── config.js           # 变量读取与默认值
│   │   │   ├── conn_bitmap.js      # 节点连接关系编解码
│   │   │   ├── constants.js        # 常量定义
│   │   │   ├── crypto.js           # 加密功能
│   │   │   ├── debug.js            # 调试日志开关
│   │   │   ├── ip_bans.js          # 自动临时拉黑
│   │   │   ├── info_store.js       # 路由信息持久化（休眠后恢复）
│   │   │   ├── packet.js           # 数据包处理
│   │   │   ├── peer_manager.js     # 对等节点管理
│   │   │   ├── protos.js           # Protobuf 相关功能
│   │   │   ├── protos_generated.js # Protobuf 生成的代码
│   │   │   ├── rate_limit.js       # 控制消息限速
│   │   │   ├── refusals.js         # 在入口拦截被拉黑的 IP
│   │   │   ├── route_info.js       # 路由信息编解码（保留未知字段）
│   │   │   ├── rpc_handler.js      # RPC 处理器
│   │   │   ├── rpc_merger.js       # RPC 分片重组
│   │   │   ├── socket_meta.js      # 连接元数据（休眠后恢复）
│   │   │   ├── stats.js            # 当日计数与额度估算
│   │   │   └── token_rejections.js # 接入密钥错误的合并计数
│   │   ├── relay_room.js           # 中继房间实现
│   │   ├── status_page.html        # 状态页
│   │   └── status_page.js          # 状态页的响应与安全策略
│   └── worker.js                   # Worker 入口文件
├── scripts/                # 辅助脚本与端到端测试
├── test/                   # 单元测试
├── package.json            # 项目配置
├── package-lock.json       # 依赖锁定文件
├── wrangler.toml           # Cloudflare Workers 配置
└── README.md               # 项目说明
```

## 功能特性

- WebSocket 双向通信中继
- 基于 Room 的连接管理
- 使用 Protobuf 进行高效序列化
- 消息加密与完整性保护
- 客户端状态管理与心跳维持
- RPC 请求/响应处理机制

## 优先直连

服务端默认会通知客户端尽量不要经由它中继数据，只用它交换打洞信息，以节省额度。这只是提示，打洞失败时客户端仍会经由它中继。不需要时把[变量](#配置变量) `EASYTIER_DISABLE_RELAY` 设为 `0`。

要彻底禁止，把 `EASYTIER_BLOCK_RELAY_DATA` 设为 `1`：服务端会丢弃所有中继数据，只转发节点之间的控制消息。**此时无法直连的节点之间将不能通信。**

## Durable Object 地区配置

[变量](#配置变量) `LOCATION_HINT` 是 Durable Object 的位置提示，只在房间首次创建时生效。可选值如下：

| 参数 | 地区 |
|------|------|
| `wnam` | 西部地区（北美） |
| `enam` | 东部地区（北美） |
| `sam` | 南美洲 |
| `weur` | 西欧 |
| `eeur` | 东欧 |
| `apac` | 亚太地区（默认） |
| `oc` | 大洋洲 |
| `afr` | 非洲 |
| `me` | 中东 |
| `auto` | 不指定，由 Cloudflare 按首次请求的来源选择 |

> 详细说明请参考 [Cloudflare 官方文档](https://developers.cloudflare.com/durable-objects/reference/data-location/#supported-locations-1)

## 客户端连接说明

部署后，EasyTier 客户端连接地址需要添加路径 `/ws/<ACCESS_TOKEN>`。

其中 `ws` 可以通过[变量](#配置变量)`WS_PATH`进行自定义。

easytier中端口号使用0为使用协议默认端口，ws对应80，wss对应443。

开发模式:
```
ws://your-network-ip:8787/ws/<ACCESS_TOKEN>
```
部署后:
```
wss://your-deployment.workers.dev:0/ws/<ACCESS_TOKEN>
```

## 贡献

欢迎提交 Issue 和 Pull Request 来改进本项目。

## 许可证

[MIT License](./LICENSE)

## 免责声明

本项目仅供学习交流使用，请勿用于任何商业用途或非法用途。使用本项目代码造成的任何后果，原作者概不负责。
