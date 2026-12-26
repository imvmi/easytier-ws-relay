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

三种方式任选其一。默认配置可直接使用，无需填写任何变量或密码；如需调整，见[配置变量](#配置变量)。

### 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/imvmi/easytier-ws-relay)

按页面提示登录 Cloudflare 并连接 GitHub。Cloudflare 会把仓库复制到你的 GitHub 账号，并自动创建 Durable Object、构建和部署。完成后可[绑定自定义域名](#绑定自定义域名)。

### 从 Git 仓库部署

1. Fork 本仓库。
2. 在 [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) 导入 Git 仓库，选中你的 Fork。
3. 项目名称填 `easytier-ws-relay-worker`（与 `wrangler.toml` 的 `name` 一致），构建命令留空，部署命令填 `npm run deploy`。
4. 部署完成后可[绑定自定义域名](#绑定自定义域名)。之后向 Fork 推送代码会自动重新部署。

### 命令行部署

需要 Node.js 22.19 或更高版本。

```bash
npm ci
npx wrangler login
npm run verify
npm run deploy
```

`verify` 只做打包和 Wrangler dry-run，不会部署。

如需使用个人配置（账户 ID、路由、Worker 名称等），把 `wrangler.toml` 复制为 `wrangler.production.toml`（已被 Git 忽略），修改后用 `npm run deploy:prod` 部署。

### 绑定自定义域名

部署后会得到一个 `*.workers.dev` 地址。该域名在部分网络环境下可能无法访问，建议绑定自己的域名：在 Worker 的“设置 → 域和路由”中添加自定义域。域名需要已托管在同一个 Cloudflare 账号下。

### 检查部署结果

访问 `https://<你的域名>/healthz`，返回 `ok` 即部署成功。然后按[客户端连接说明](#客户端连接说明)配置 EasyTier。

> 本服务没有访问密码，任何知道地址的人都可以用它中继自己的网络，并消耗你的 Cloudflare 额度。可以把 `WS_PATH` 改成不易猜到的路径来降低被他人使用的可能。

## 配置变量

所有变量都是可选的。在 Worker 的“设置 → 变量和机密”中以文本类型添加，之后重新部署会保留。

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `WS_PATH` | `ws` | WebSocket 路径 |
| `EASYTIER_DISABLE_RELAY` | `0` | 设为 `1` 开启[纯 P2P 模式](#纯-p2p-模式) |
| `EASYTIER_COMPRESS_RPC` | `1` | 设为 `0` 关闭 RPC 压缩（调试用） |
| `LOCATION_HINT` | `apac` | [Durable Object 地区](#durable-object-地区配置) |

也可以写在 `wrangler.toml` 的 `[vars]` 中，但每次部署都会覆盖控制台里的同名变量。

## 本地开发

```bash
npm ci
npm run dev    # 监听所有网卡，局域网内的设备可以连接
npm run start  # 只监听本机
```

本地开发时，变量写在 `wrangler.toml` 的 `[vars]` 或项目根目录的 `.dev.vars` 文件中。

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
│   │   │   ├── compress.js         # 压缩功能
│   │   │   ├── config.js           # 变量读取与默认值
│   │   │   ├── constants.js        # 常量定义
│   │   │   ├── crypto.js           # 加密功能
│   │   │   ├── packet.js           # 数据包处理
│   │   │   ├── peer_manager.js     # 对等节点管理
│   │   │   ├── protos.js           # Protobuf 相关功能
│   │   │   ├── protos_generated.js # Protobuf 生成的代码
│   │   │   └── rpc_handler.js      # RPC 处理器
│   │   └── relay_room.js           # 中继房间实现
│   └── worker.js                   # Worker 入口文件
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

## 纯 P2P 模式

把[变量](#配置变量) `EASYTIER_DISABLE_RELAY` 设为 `1`，服务端会通知客户端尽量不要经由它中继数据，只用它交换打洞信息。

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

部署后，EasyTier 客户端连接地址需要添加路径 `/ws`。

默认情况下，WebSocket路径为`/ws`，该路径可以通过[变量](#配置变量)`WS_PATH`进行自定义。

easytier中端口号使用0为使用协议默认端口，ws对应80，wss对应443。

开发模式:
```
ws://your-network-ip:0/ws
```
部署后:
```
wss://your-deployment.workers.dev:0/ws
```

## 贡献

欢迎提交 Issue 和 Pull Request 来改进本项目。

## 许可证

[MIT License](./LICENSE)

## 免责声明

本项目仅供学习交流使用，请勿用于任何商业用途或非法用途。使用本项目代码造成的任何后果，原作者概不负责。
