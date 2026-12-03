# dsh-podchat-server（Pod 中继）

> 仓库：<https://github.com/North40404/dsh-podchat-server>
> 克隆：`git clone https://github.com/North40404/dsh-podchat-server.git`

## 三个仓库的关系

| 仓库 | 角色 | 地址 |
|---|---|---|
| **dsh-podchat-server**（本仓库） | 中继：账号、联系人、群、漫游、文件（唯一权威） | <https://github.com/North40404/dsh-podchat-server> |
| **dsh-podapp** | 客户端：手机 / 网页 / Windows | <https://github.com/North40404/dsh-podapp> |
| **dsh-podbridge** | 桥接：把 Pod 消息接进 DSH 会话 | <https://github.com/North40404/dsh-podbridge> |

Pod 的服务端：**账号、联系人、群、消息漫游、文件、资料同步**都在这里。
客户端（Pod App）和桥接（dsh-podbridge）都只跟它对，彼此不需要能直连。

```
Pod App  ──┐
           ├──►  dsh-podchat-server（中继）  ──► 磁盘（账号 / 漫游 / 文件）
dsh-podbridge ──┘        ▲
                         └── 按 chatId → 账号 → 在线桥接连接 路由
```

没有内置 TLS，**默认就是明文 HTTP**——公网部署必须先看[安全](#安全默认-http必须加密)。

版本号以 `package.json` 为准（`/info` 的 `version` 自动跟随）；协议见 `dsh-podbridge` 仓库的 `docs/podbridge-协议-v2.md`。

---

## 用途

| 它解决的问题 | 做法 |
|---|---|
| 手机在任意网络都能连回家里的桥接 | 客户端连中继，桥接反向连中继，谁也不要求对方有公网入口 |
| 一个账号多台设备 | 账号 + token，设备各自按 `seq` 补拉 |
| 人和多个 agent 一起聊 | 群（房间）= 若干 `chatId`（agent）+ `accountId`（人） |
| 消息与文件留存 | 漫游（默认 7 天 / 500 条）+ 文件通道 + 云端群文件（30 天） |

**中继之间不互通**：一个中继就是一套独立的号空间（`u1`、`10000001`、`g20000001`）。
换服务器要迁移就用 `/export` / `/import`。

## 快速开始

需要 Node ≥ 20，无第三方依赖。

```bash
node bin/relay.mjs
# 首次启动会在当前目录生成 relay.json，并打印：
#   Registration code: xxxxxx  (change "serverPassword" in relay.json)
# → Listen : http://0.0.0.0:8800
```

只在本机用：

```bash
node bin/relay.mjs --port 8800 --host 127.0.0.1
```

| 参数 | 说明 |
|---|---|
| `--config <file>` | 配置文件路径，默认 `./relay.json` |
| `--port <n>` | 覆盖监听端口 |
| `--host <addr>` | 覆盖监听地址（公网部署建议 `127.0.0.1`，由反代对外） |
| `--data-dir <dir>` | 覆盖数据目录 |

管理命令（需要中继正在运行，CLI 走本机 HTTP）：

```bash
node bin/relay.mjs admin list            # 列账号
node bin/relay.mjs admin ban u1          # 封禁：吊销全部 token + 断开连接
node bin/relay.mjs admin unban u1
node bin/relay.mjs admin revoke <token>  # 吊销单个 token
```

封禁只停服务、不删数据；解封后账号、联系人、漫游原样回来。

## 配置

**不用先建配置文件**：文件不存在时首次启动会自动生成 `relay.json`，并随机生成
`serverPassword`（6 位十六进制），同时打印到日志：

```
Registration code: xxxxxx  (change "serverPassword" in relay.json)
```

`relay.example.json` 只是字段样例。注意：**复制它之后文件就算「已存在」，`serverPassword`
不会再自动生成**（样例里是 `null`），要自己填一个，否则等于开放注册（启动会打 WARNING）。

- `serverPassword` 是**注册门槛**：注册新账号时必须带上它。公网部署不要留空；不需要就写 `null`。
- `adminKey` 为空时启动随机生成，管理接口用它；只有部署者需要。
- `dataDir` 相对配置文件所在目录。
- 老版本的 `relay.json` 缺新字段时，启动会自动补默认值写回（已有的值不覆盖）。
- 类型写错**启动就失败并指出字段**（字符串/整数/布尔分得很细，见 `relay.example.json`）。

主要字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `serverName` | string | 显示名 |
| `port` / `host` | int / string | 监听 |
| `dataDir` | string | 数据目录 |
| `adminKey` / `serverPassword` | string \| null | 管理密钥 / 注册码 |
| `allowRegistration` | bool | 是否开放注册 |
| `registrationPerIpPerDay` / `loginPerIpPerMinute` | int | 限流 |
| `trustProxy` | bool | 反代后是否采信 `X-Forwarded-For`（限流用） |
| `fileMaxBytes` / `fileBufferBytes` / `fileBufferTtlMs` | int | 文件上限 / 缓冲阈值 / 缓冲寿命 |
| `roaming` / `groupRoaming` | `{days, messages}` | 私聊 / 群聊保留期（群不写就照抄私聊） |
| `groupCloudFileMaxBytes` / `groupCloudQuotaBytes` / `groupCloudFileTtlDays` | int | 云端群文件：单文件 / 单群配额 / 天数（默认 100 MB / 500 MB / 30 天） |

## 安全：默认 HTTP，必须加密

中继**没有内置 TLS**，`0.0.0.0:8800` 上所有东西——登录、密码、token、消息、文件——都是明文。

| 场景 | 能不能直接用 HTTP |
|---|---|
| 本机（`127.0.0.1`） | ✅ |
| 局域网 | ✅，但要接受同网段可抓包 |
| **公网** | ❌ **必须加密** |

三种做法，选一个：

### 1. 反向代理 + HTTPS（有域名，推荐）

```
Caddy/Nginx :443 ──► 127.0.0.1:8800
```

中继只监听本机端口，安全组**不放行 8800**；SSE（`/events`）记得关掉响应缓冲。
`deploy/Caddyfile.example` 是现成的 Caddy 配置。

### 2. 8443 + DNS-01 证书（域名没备案）

80/443 被拦时，用 `acme.sh` 的 DNS-01 申请证书，Caddy 里 `tls cert.pem key.pem`、
监听 8443，App 填 `https://你的域名:8443`。

### 3. Tailscale（没有域名）

设备加入同一 tailnet，App 连 `http://100.x.x.x:8800`，加密在 WireGuard 层，
安全组可以完全关闭 8800。

> 不管哪种，最后都应该做到：**中继只监听 `127.0.0.1`（或 tailnet 地址），公网只放行反代端口。**

## API 概览

鉴权：`Authorization: Bearer <token>`；下载类接口也接受 `?token=`（浏览器 `<a download>` 加不了请求头）。

| 分组 | 接口 | 说明 |
|---|---|---|
| 探测 | `GET /info` | 服务器名、是否开放注册、限制 |
| **账号** | `POST /register` | 昵称 + 密码 + 服务器密码 → 发账号号（`u1`） |
| | `POST /login` | 账号号 + 密码 → token（昵称不参与登录） |
| | `POST /account/delete` | 密码确认后硬删账号、联系人、漫游 |
| | `POST /export` / `/import` | 账号数据迁移（联系人不带会话） |
| 桥接 | `POST /bridge/register` | 账号 token 换 `role=bridge` token（幂等） |
| **资料同步** | `GET /sync` | `bridges / contacts / groups / cursors` 全量状态 |
| | `POST /accounts/:a/profile` | 账号昵称 / 头像 |
| | `POST .../contacts/:c/profile` | 联系人头像 |
| | `POST .../groups/:g/profile` | 群名 / 群头像 |
| **联系人** | `POST /accounts/:a/contacts` | 创建联系人（未接入），中继发 `chatId` |
| | `POST /accounts/:a/contacts/:c/bind` | 接入（只有桥接能调，不传会话） |
| | `POST /accounts/:a/contacts/:c/detach` | 解除接入（联系人保留） |
| | `DELETE /accounts/:a/contacts/:c` | 软删联系人 |
| **群** | `POST /accounts/:a/groups` \| `GET` | 建群 / 我参与的群 |
| | `POST .../groups/:g/members` \| `DELETE .../members/:m` | 加人 / 移除（只有群主，只有 app） |
| | `POST .../groups/:g/leave` \| `DELETE .../groups/:g` | 退群（群主=解散）/ 解散 |
| | `POST .../groups/:g/rules` | 群收发规则（中继只存，执行在桥接） |
| **消息** | `GET /events?since=`（SSE） | welcome、补发、心跳 |
| | `POST /send` | 私聊 / 群消息、双向路由、幂等 |
| | `POST /ack` | 游标（私聊与群都认） |
| **文件** | `POST /upload` + `GET /files/:id` | 聊天附件（裸字节上传，下载要 token） |
| | `.../groups/:g/files`（`POST`/`GET`） | 云端群文件：上传 / 列表 |
| | `.../groups/:g/files/:id`（`GET`/`DELETE`） | 下载 / 删除（上传者本人或群主） |
| **管理** | `GET /admin/accounts` | 列账号（`adminKey`） |
| | `POST /admin/accounts/:a/ban` \| `unban` | 封禁 / 解封 |
| | `POST /admin/tokens/revoke` | 吊销单个 token |

错误统一是 `{ ok:false, code, message }`；常见 `not_attached`（联系人没接入）、
`forbidden_role`（桥接调了只有 app 能调的接口）、`too_large`、`quota_exceeded`、`file_expired`。

## 数据目录

```
data/
├── accounts.json          账号、token、桥接名、游标、rev
├── contacts.json          联系人（accountId / chatId / label / attached / deletedAt）
├── groups.json            群（groupId / 名称 / 群主 / 成员 / rules / deletedAt）
├── files.json             聊天附件元数据
├── files/<id>             永久文件
├── buffer/<id>            缓冲文件（下载后 5 分钟 / 到期自动清）
├── incoming/<id>.part     正在接收的上传（完成后 rename，崩溃不留半截）
├── cloud-files.json       云端群文件元数据（固定 30 天）
├── cloud/<groupId>/<id>   云端群文件本体
├── roaming/<chatId>.json  私聊漫游
└── roaming/<groupId>.json 群漫游（seq 独立）
```

全部原子写（`.tmp` → fsync → rename）。**备份直接打包这个目录**；
`relay.json` 里的 `serverPassword` / `adminKey` 也要单独备份（不在数据目录里）。

## 部署脚本

`deploy/` 里是 Ubuntu 22.04 / 24.04 的一键部署（说明见 `deploy/README-部署.md`）：

| 文件 | 用途 |
|---|---|
| `install.sh` | 装到 `/opt/pod-relay`、数据放 `/var/lib/pod-relay`、注册并启动 systemd 服务 |
| `pod-relay.service` | systemd unit（`Restart=always`，日志进 journald） |
| `Caddyfile.example` | Caddy 反代模板（含 SSE 免缓冲） |
| `README-部署.md` | 从装 Node 到三种加密方案的完整步骤 |

```bash
sudo bash deploy/install.sh
sudo systemctl status pod-relay
journalctl -u pod-relay -f
```

更新版本：覆盖 `/opt/pod-relay/bin` 与 `src`，`sudo systemctl restart pod-relay`。

## 测试

```bash
npm test
```

覆盖注册登录、桥接注册幂等、联系人接入 / 解除、双向收发、跨账号隔离、断线补发、
重启恢复、导出导入、封禁限流、文件上传下载与过期、群聊（成员权限 / 路由 / 独立漫游）、
云端群文件（配额 / 越权 / 过期清理）。

## 目录

```
bin/relay.mjs      启动与管理命令
src/               server / store / config / auth / files / cloud-files
test/              node:test 单测
deploy/            部署脚本与模板
relay.example.json 配置样例
```

## 注意

- 这是**单进程**服务：账号、漫游、连接都在内存 + 原子写文件，没有数据库，也没做多进程。
- 号不回收：账号、`chatId`、`groupId` 删了也不复用。
- 文件的生命周期由消息决定（聊天附件跟漫游一起删）；只有云端群文件是独立的 30 天。

## License

MIT，见 [`LICENSE`](LICENSE)。
