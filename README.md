# pod-relay

Pod 中继（协议 3）。基础协议见 [`../docs/podbridge-协议-v2.md`](../docs/podbridge-协议-v2.md)；
协议 3 新增的**账号网盘**见本 README 的「网盘」一节。

## 运行要求

- **Node ≥ 24**（本机用 v26 开发）。网盘元数据用 Node 内置的 `node:sqlite`（`DatabaseSync`），
  所以中继仍然是**零第三方依赖**：不用 `npm install`，`node bin/relay.mjs` 直接跑。
- Node 低于 24 会在启动时因 `import 'node:sqlite'` 失败；部署镜像/脚本也必须用 Node 24+。

## 跑起来

```bash
node bin/relay.mjs
# 首次启动会生成 relay.json，并打印路径
# → http://0.0.0.0:8800
```

只在本机用就不要暴露到公网：

```bash
node bin/relay.mjs --port 8800
# 客户端连 http://127.0.0.1:8800 或 http://<局域网IP>:8800
```

## ⚠️ 安全：默认是 HTTP 明文

中继本身**没有内置 TLS**，默认监听 `0.0.0.0:8800` 的普通 HTTP。所有接口——
登录、注册、消息、文件、token——都会以明文经过网络。

| 场景 | 能不能直接用 HTTP |
|---|---|
| 本机（`127.0.0.1`） | ✅ 可以 |
| 局域网（家里/办公室） | ✅ 可以，但要接受同网段可抓包 |
| **公网（云服务器）** | ❌ **必须加密**，见下 |

公网部署三种做法，选一个：

1. **反向代理 + HTTPS**（推荐，有域名时）
   ```
   Caddy/Nginx :443 ──> 127.0.0.1:8800
   ```
   中继只监听本机端口，安全组**不要**放行 8800。

2. **Tailscale**（没有域名时最省事）
   设备加入同一 tailnet，App 连 `http://100.x.x.x:8800`，
   加密在 WireGuard 层；安全组可以完全关闭 8800。

3. **只在私网用**：不接公网、只走局域网或 VPN。

另外两条底线：

- `serverPassword` 是**注册门槛**，公网部署不要留空
- 中继数据目录含全部漫游与文件，注意服务器备份/快照权限

> **以后 App 里填什么**：配好 TLS 填 `https://你的域名`；只在私网用填内网地址；
> 不要长期用公网 `http://IP:8800`。

## 已实现

| 接口 | 状态 |
|---|---|
| `GET /info` | ✅ 公开探测（`protocol: 3`） |
| `POST /register`（account） | ✅ 昵称 + 密码、服务器密码、IP 限额；返回账号号（`u1`） |
| `POST /login` | ✅ 用**账号号** + 密码（昵称不参与登录） |
| `POST /account/delete` | ✅ 密码确认后硬删账号、联系人、漫游、网盘 |
| `POST /bridge/register` | ✅ 账号 token 换 bridge token（**幂等**：重复调用只刷新 token、更新桥接名） |
| `POST /accounts/:id/contacts` | ✅ 创建联系人（未接入），中继发号 |
| `POST /accounts/:id/contacts/:chatId/bind` | ✅ 接入（只有桥接能调；可选 `label`，不传会话） |
| `DELETE /accounts/:id/contacts/:chatId` | ✅ 软删联系人（取消接入，号不回收） |
| `POST /accounts/:id/groups` | ✅ 建群（群主自动入群，中继发 `g20000001` 起） |
| `GET /accounts/:id/groups` | ✅ 我参与的群 |
| `POST /accounts/:id/groups/:groupId/members` | ✅ 加成员（只收群主自己的 chatId） |
| `DELETE /accounts/:id/groups/:groupId/members/:memberId` | ✅ 移除成员 |
| `POST /accounts/:id/groups/:groupId/leave` | ✅ 退群（群主退群 = 解散） |
| `DELETE /accounts/:id/groups/:groupId` | ✅ 群主解散（软删） |
| `GET /events`（SSE） | ✅ welcome、补发、心跳 |
| `POST /send` | ✅ 私聊 / 群消息、双向路由、幂等；附件可只带网盘 file id |
| `POST /ack` | ✅ 游标（私聊与群都认） |
| `GET /sync` | ✅ bridges / contacts / groups / cursors |
| `POST /export` / `POST /import` | ✅ 账号数据迁移（联系人换新号、漫游保 seq、导入后未接入） |
| `POST /upload` | ✅ 裸字节上传，`x-file-name` 给名、可选 `x-file-scope` 存归属 |
| `GET /files/:id` | ✅ 下载（token 走头或 `?token=`）：**先查聊天缓冲、再查网盘** |
| `GET /accounts/:id/drive` | ✅ **网盘列表**：`folder` / `q` 搜索 / `cursor` 分页 + `usage` |
| `POST /accounts/:id/drive/folders` | ✅ 新建文件夹 |
| `PATCH /accounts/:id/drive/folders/:fid` | ✅ 文件夹重命名 / 移动（防环 `folder_cycle`） |
| `DELETE /accounts/:id/drive/folders/:fid` | ✅ 删文件夹：`mode=move` 文件移到根、`mode=purge` 连文件全删 |
| `POST /accounts/:id/drive/files` | ✅ 网盘上传（裸字节 + `x-file-name` / `x-folder-id`，单文件/账号配额） |
| `POST /accounts/:id/drive/import` | ✅ **聊天附件入盘**（服务端复制，新 file id，不发消息） |
| `GET /accounts/:id/drive/files/:fileId` | ✅ 网盘下载（token 走头或 `?token=`） |
| `PATCH /accounts/:id/drive/files/:fileId` | ✅ 文件重命名 / 移动 |
| `DELETE /accounts/:id/drive/files/:fileId` | ✅ 删文件（已分享消息显示「文件已删除」） |
| 漫游分片 | ✅ `roaming/<chatId>.json`，7 天 / 500 条；群另有一套 `groupRoaming` |
| 重启恢复 | ✅ 账号、联系人、群、漫游、聊天文件元数据、**网盘（SQLite + 磁盘）**都在 |
| 管理接口 | ✅ `/admin/*`：列账号、封禁/解封、吊销 token |

**未做**：TLS、多进程、跨账号邀请、网盘公开分享链接（只做分享到私聊/群）。

> **中继只认账号，一个账号一个桥接**：会话绑定只存在桥接本地。
> 联系人表只有 `accountId / chatId / label / attached / deletedAt` 五列。

## 身份与路由

```
chatId → accountId → 该账号在线的桥接连接
```

| 概念 | 说明 |
|---|---|
| `accountId`（`u1`） | 登录凭据，中继发 |
| `chatId`（8 位数字） | 联系人号，中继发，不复用 |
| 桥接 | 账号登录后用 `/bridge/register` 换 token；**重复调用是幂等的**，旧 token 不吊销 |
| `attached` | 只表示"接上了没有"，不表示接到哪个会话 |
| 未接入 | 往它发消息 → `409 not_attached` |

## 测试

```bash
npm test          # Node ≥ 24；整目录跑不动时可以逐文件跑（见下）
node test/drive-db.test.js      # 网盘元数据层：建库/事务/分页/配额/文件夹/隔离
node test/drive.test.js         # 网盘 HTTP：上传/列表/下载/文件夹/隔离/分享/持久化/旧路由 404
node test/drive-import.test.js  # 聊天附件入盘：本人/他人/过期/配额/单文件上限
```

覆盖：/info（协议 3）、注册登录、桥接注册（幂等）、创建联系人、未接入 409、接入与改 label、
删除联系人、双向收发、跨账号隔离、断线补发、重启恢复、老数据迁移、导出导入、管理封禁、
聊天文件上传下载（永久/缓冲/过期/越权）、群聊（建群/成员/权限、群消息与 sender、推送路由、
独立漫游与附件裁剪、退群解散、群游标、重启恢复），以及**账号网盘**：
SQLite 建库/表/WAL/事务回滚、上传/列表/游标分页（默认 50、上限 200）/搜索、配额与单文件上限、
改名/移动、删文件夹 move|purge、防环、账号隔离（u1 不能读 u2）、聊天附件 import
（本人成功 / 他人 `source_forbidden` / 过期 `source_not_found` / 配额满）、
`/send` 带网盘引用、`/files/:id` 双 store 查找、重启持久化、注销清盘、旧群文件路由 404、
配置默认值与校验。

> 本机沙箱里 `node --test test/` 可能 EPERM：逐个文件 `node test/xxx.test.js` 跑即可。

## 群聊（P4.1）

群是一个房间，里面是若干 chatId（agent）和 accountId（人）。对外契约见
[`../docs/podbridge-协议-v2.md`](../docs/podbridge-协议-v2.md) §16，内部设计见
[`../docs/群聊设计-v1.md`](../docs/群聊设计-v1.md)。

```jsonc
// 建群：members 是群主自己的 chatId（attached 无所谓，没接会话也能先进群）
POST /accounts/u1/groups   { "name": "三个臭皮匠", "members": ["10000002", "10000003"] }
→ { ok: true, groupId: "g20000001", group: { … } }

// 群消息：群号放在 chatId 字段里，靠 kind 区分（缺省 = private）
{ "chatId": "g20000001", "kind": "group", "seq": 12,
  "sender": { "type": "account", "id": "u1", "name": "北方" },
  "mentions": ["10000002"], "text": "帮我看下这段", "at": 1796100000000, "attachments": [] }
```

| 规则 | 说明 |
|---|---|
| 群号 | `g` + 数字，从 `20000000` 号段起，第一个群 `g20000001`，中继分配、不回收 |
| 成员 | 只有两种：`{type:"account",accountId,name}` 和 `{type:"chat",chatId,name}`；没有成员 id 层 |
| 成员上限 | **5 个 chatId + 1 个 account**，超了 400 `too_many_members` |
| 成员来源 | v1 只收**群主账号自己的** chatId（存在、未删除）；跨账号要邀请 + 同意（未实现） |
| 权限 | 只有群主能改成员，且只有 **app** 能改（桥接/agent 一票否决 403 `forbidden_role`） |
| 群主退群 | = 解散（软删）：否则群会留在没人能管理的状态；也能用 `DELETE` 直接解散 |
| 群名 | 1–40 字 |
| 群规则 | 建群时可带 `rules`，中继**只存不执行**；默认 `mention-only` / `all` / 3 回合 6 次每分钟 |

### 群消息路由

有两个 sender 来源，中继按身份推导，不采信客户端自称：

| 发送方 | 要求 | `sender` |
|---|---|---|
| app token | 必须是群里的 account 成员 | `{type:"account", id:accountId, name:群内名字}` |
| bridge token | 必须带 `senderChatId`，且该 chatId 在群里、属于该账号 | `{type:"agent", id:chatId, name:群内名字}` |

推送也是两条，**按 token 排除发送方那条连接**（其他设备照收）：

```
① 群内所有 account 成员的 app 设备
② 群内所有 chat 成员所属账号的桥接连接（投递到 DSH 会话）
```

`mentions` 去重、只保留成员 id（不在群里的 @ 直接丢掉，不报错）。正文里的 `@昵称`
只用于显示，中继不解析——触发判定在桥接（`mention-only` 等规则由桥接执行）。

### 保留期与文件

| 对象 | 保留期 |
|---|---|
| 群消息 | 独立数轴 `roaming/<groupId>.json`，按 `groupRoaming` 裁剪（默认与 `roaming` 相同） |
| 群里聊到的附件 | `scope = group:<groupId>`，**跟群消息同寿命**：消息被挤掉时一起删 |
| 网盘文件 | **独立**：账号盘里的长期文件，手动删除前一直在；聊天附件**不会**自动进网盘 |

`/upload` 接受可选 `x-file-scope`（如 `group:g20000001`）并存进 `files.json`；
群消息里的附件如果没有 scope，中继会补上 `group:<groupId>`。上传时带 scope 只是
为以后按归属清理留信息，这轮清理仍然只看消息窗口。

> **群文件已经删除**：协议 3 起没有「云端群文件」和
> `/accounts/:id/groups/:groupId/files*` 路由；群里的文件要么是聊天附件（跟消息走），
> 要么主动保存到网盘（`/drive/import`），网盘再分享回会话。旧客户端访问这些路径会 404。

## 网盘（协议 3）

以 relay `accountId` 为单位的长期文件柜：同一账号的用户端 app token 与该账号下
所有 chatId 的 bridge token **读写同一个盘**；`u1` 与 `u2` 完全隔离。
元数据在 SQLite（`data/drive.db`），文件字节在 `data/drive/<accountId>/<fileId>`。

网盘和聊天是**两套独立存储**：

| | 聊天附件（`files.js`） | 网盘文件（`drive.js`） |
|---|---|---|
| 生命周期 | 跟消息走：被漫游窗口挤掉时一起删；缓冲区文件还有 TTL | 长期保留，手动删除 |
| 入口 | `/upload`（聊天里发图片/语音/文件） | 网盘页上传；聊天附件「保存到网盘」走 `/drive/import` |
| 分享 | — | `/send` 附件引用网盘 file id，接收方走 `/files/:id` 下载 |
| 关联 | 无 | 无映射表；import 是**复制**一份，两份独立 |

### API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/accounts/:acc/drive?folder=&q=&cursor=&limit=` | 列表：当前层文件夹 + 文件 + 已用/配额 |
| POST | `/accounts/:acc/drive/folders` | 新建文件夹 `{name, parentId?}` |
| PATCH | `/accounts/:acc/drive/folders/:fid` | 重命名/移动 `{name?, parentId?}`（`parentId: null` = 根） |
| DELETE | `/accounts/:acc/drive/folders/:fid?mode=move\|purge` | 默认 `move`（文件移到根）；`purge` 整棵子树连文件删 |
| POST | `/accounts/:acc/drive/files` | 上传：裸字节 + `x-file-name`（URL 编码）、`x-folder-id`（可选） |
| POST | `/accounts/:acc/drive/import` | 聊天文件入盘 `{sourceFileId, folderId?}`；服务端复制字节，不发消息 |
| GET | `/accounts/:acc/drive/files/:id?token=` | 下载（账号校验） |
| PATCH | `/accounts/:acc/drive/files/:id` | 重命名/移动 `{name?, folderId?}`（`folderId: null` = 根） |
| DELETE | `/accounts/:acc/drive/files/:id` | 删除文件 |
| POST | `/send` | 消息附件可只带网盘 file id 引用（中继校验归属并补齐元信息） |
| GET | `/files/:id?token=` | 保留：先查聊天缓冲、再查网盘；旧消息附件与网盘分享文件都走这里 |

所有 drive 路由都校验 `auth.accountId === :acc`（与现有 `/accounts/:acc/*` 一致）；
下载类接口的 token 走 `Authorization` 头或 `?token=` 都认。

### 列表、分页与搜索

```bash
curl -H "Authorization: Bearer <token>" \
  "http://127.0.0.1:8800/accounts/u1/drive?folder=&q=&cursor=&limit=50"
```

```jsonc
{
  "ok": true,
  "folder": null,                    // 当前文件夹；根 = null
  "folders": [
    { "id": "<32位hex>", "name": "项目资料", "parentId": null,
      "createdAt": 1796100000000, "fileCount": 12 }
  ],
  "files": [
    { "id": "<32位hex>", "folderId": "<32位hex>|null", "name": "设计稿.pdf",
      "mime": "application/pdf", "size": 2411724,
      "uploader": "u1", "uploaderRole": "app",
      "createdAt": 1796100000000, "updatedAt": 1796100000000 }
  ],
  "usage": { "usedBytes": 134217728, "quotaBytes": 1073741824 },
  "nextCursor": null                 // 没有下一页 = null；有就原样回传
}
```

- 文件夹在同一层一次给全（带 `fileCount`）；**文件**按 `created_at` 倒序、`id` 倒序游标分页，
  `limit` 默认 50、上限 200，`nextCursor` 是 base64url 不透明串；
- `folder` 省略/空 = 根目录；文件夹不存在 → 404 `folder_not_found`；
- `q` 非空 = **全账号**按文件名搜索（只搜文件，`folders` 返回 `[]`，`folder` 参数忽略；
  `%` / `_` 会被转义，不会误当通配符）。

### 上传 / 下载

```bash
# 上传（文件名走 x-file-name，URL 编码；可选 x-folder-id 指定文件夹）
curl -X POST http://127.0.0.1:8800/accounts/u1/drive/files \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/octet-stream" \
  -H "x-file-name: $(node -e 'process.stdout.write(encodeURIComponent("设计稿.pdf"))')" \
  --data-binary @设计稿.pdf
# → {"ok":true,"file":{"id":"<32位hex>","folderId":null,"name":"设计稿.pdf","size":123,
#      "mime":"application/pdf","uploader":"u1","uploaderRole":"app",
#      "createdAt":1796100000000,"updatedAt":1796100000000}}

# 下载：token 走头或 ?token=（浏览器 <a download> 加不了请求头）
curl -O -J "http://127.0.0.1:8800/accounts/u1/drive/files/<id>?token=<token>"
```

| 规则 | 行为 |
|---|---|
| 单文件上限 | 超过 `driveFileMaxBytes`（默认 100 MB）→ 413 `too_large`，不落盘 |
| 账号总量 | 已用 + 本次 > `driveQuotaBytes`（默认 1 GB）→ 413 `quota_exceeded` |
| mime | 只看扩展名白名单，猜不到给 `application/octet-stream`（不采信上传方声明的类型） |
| 账号隔离 | 拿别人账号路径 → 403 `forbidden_owner`；拿别人 file id 下载 → 403 |
| 下载 | 网盘文件不过期、下载不删 |

> bridge token 上传 / import 时可以额外带 `x-uploader-chat-id`（必须是该账号下的 chatId），
> `uploader` 字段就记这个 chatId；不带则记账号号。本轮桥接不改，字段先支持起来。

### 文件夹

- 数据模型支持嵌套（`parent_id`），客户端 v1 先做单层；
- 移动文件夹时禁止移到自己或自己的子文件夹 → 400 `folder_cycle`；
- `DELETE .../folders/:fid` 默认 `mode=move`：该文件夹里的文件移到根、子文件夹挂到它的上级，
  只删文件夹本身；`mode=purge`：整棵子树里的文件一起删（客户端用 6 位数字二次确认）。

### 聊天附件「保存到网盘」（import）

```bash
curl -X POST http://127.0.0.1:8800/accounts/u1/drive/import \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"sourceFileId":"<聊天附件id>","folderId":null}'
# → {"ok":true,"file":{…新网盘文件…}}
```

- 校验源聊天文件存在、未过期、`ownerAccountId === :acc`；服务端读源文件复制成**新 file id**，
  客户端零流量；**不产生消息**，源聊天文件的缓冲/TTL 规则不变；
- 错误码：`source_not_found`（不存在/已过期）、`source_forbidden`（别人的聊天文件）、
  `quota_exceeded`、`too_large`、`folder_not_found`。

### 分享到会话

- 客户端发消息时附件只带网盘 file id：`{"attachments":[{"id":"<32hex>"}]}`；
  中继按 id 查网盘，补 `name/size/mime`（以中继元数据为准），**不属于该账号 → 403 `forbidden_owner`**；
- 接收方下载仍走 `GET /files/:id?token=`（中继先查聊天缓冲、再查网盘）；
- 网盘文件删除后，旧消息里的附件元信息还在（消息不重写），下载返回 404 `file_not_found`，
  客户端据此显示「文件已删除」；分享不产生副本，也**不建映射表**。

### 安全边界

- 权限模型很窄：drive 路由全部要求路径账号 == token 账号；`u1` / `u2` 隔离；
- import 校验源文件 `ownerAccountId`，不能拿别人的聊天 file id 入盘；
- 文件名清理沿用 `cleanFileName`；账号目录名只允许 `[A-Za-z0-9_-]`（防路径穿越），
  file id 必须是 32 位 hex 才拼磁盘路径；
- 「清空文件夹」的 6 位数字确认在客户端；中继只认 `mode=purge`；
- `/files/:id` 是全局 token 模型（任意有效 token 拿得到**自己账号**的文件），
  单用户部署可接受；跨账号下载按归属返回 403。

### 数据库与磁盘

```sql
-- data/drive.db（SQLite，WAL）
CREATE TABLE drive_files (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL,
  folder_id     TEXT,                 -- NULL = 根目录
  name          TEXT NOT NULL,
  mime          TEXT NOT NULL,
  size          INTEGER NOT NULL,
  uploader      TEXT NOT NULL,        -- accountId（app）或 chatId（bridge）
  uploader_role TEXT NOT NULL CHECK (uploader_role IN ('app','bridge')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_drive_files_folder ON drive_files(account_id, folder_id, created_at DESC, id);
CREATE INDEX idx_drive_files_name   ON drive_files(account_id, name);

CREATE TABLE drive_folders (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name       TEXT NOT NULL,
  parent_id  TEXT,                    -- 模型支持嵌套；UI v1 先单层
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_drive_folders_parent ON drive_folders(account_id, parent_id, created_at);
```

- 文件字节：`data/drive/<accountId>/<fileId>`（上传先写 `data/incoming/<id>.part` 再 rename）；
- 配额校验和插入在同一个 `BEGIN IMMEDIATE` 事务里（防并发写穿配额）；
- 首次启动自动建库建表，**没有旧网盘数据要迁移**；
- 备份 `data/` 时连同 `drive.db-wal` / `drive.db-shm` 一起备份（或停服务后再备份），
  否则 WAL 里未 checkpoint 的事务会丢。

### 升级与兼容

- `GET /info` 的 `protocol` 从 `2` 升到 `3`，中继版本 `0.2.0`；客户端在 `protocol < 3` 时隐藏网盘 tab；
- 旧客户端（0.8.x）在中继升级后：群文件入口 404（本来就无存量群文件，无实际损失），
  聊天/附件/语音不受影响；
- 旧消息附件仍由聊天缓冲提供，`GET /files/:id` 兼容不变。

## 文件通道

上传（app、bridge 的 token 都行）：

```bash
curl -X POST http://127.0.0.1:8800/upload \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/octet-stream" \
  -H "x-file-name: $(node -e 'process.stdout.write(encodeURIComponent("报告.pdf"))')" \
  --data-binary @报告.pdf
# → {"ok":true,"id":"<32位hex>","name":"报告.pdf","size":123,"mime":"application/pdf","buffered":false}
```

下载：

```bash
curl -O -J http://127.0.0.1:8800/files/<id>?token=<token>
```

| 规则 | 行为 |
|---|---|
| 大小 > `fileMaxBytes` | 413 `too_large`，不落盘 |
| 大小 ≤ `fileBufferBytes` | 存 `data/files/`，**跟消息同寿命**（7 天 / 500 条，先到先删） |
| 大小 > `fileBufferBytes` | 存 `data/buffer/`，`expiresAt = 现在 + fileBufferTtlMs` |
| **消息被漫游窗口挤掉** | **附件跟着删**——树倒猢狲散，消息没了文件不该还占着磁盘 |
| 缓冲文件下载 | 先标 `downloadedAt`，**5 分钟后**才真删（给同账号其他设备留时间） |
| 缓冲文件过期后下载 | 404 `file_expired`，并顺手删掉 |
| 下载别人账号的文件 | 403 `forbidden_owner` |
| 上传了但没发消息（孤儿） | 1 小时 TTL（`fileBufferTtlMs`），防止只传不发 |

> **文件的生命周期由消息决定**。聊天漫游只留 7 天 / 500 条，文件跟着走：
> 消息被任何一条规则挤掉，它的附件在同一时刻被删除。
> 客户端点开下载过的文件会存到本地（`pod-files`），中继删了不影响已下载的副本。
>
> **想长期保存就主动存网盘**：聊天附件不会自动进网盘；只有显式调用
> `POST /accounts/:id/drive/import`（客户端「保存到网盘」）才会在服务端**复制**一份，
> 聊天里的原文件仍按上面的规则过期。

取舍：

- `mime` 只看扩展名白名单，猜不到就给 `application/octet-stream`——不采信上传方声明的类型。
- 清理每 10 分钟跑一次（`unref()`，不挡进程退出），启动时也先扫一遍。
- 上传先写 `incoming/<id>.part` 再 rename：崩溃不会留半截文件，也不会让清理逻辑误判。
- 超限时**不**直接掐断连接，而是把 body 读完丢弃再回 413——否则客户端只看到 ECONNRESET，看不到这条错误。

## 配置

见 `relay.example.json`。要点：

- `adminKey` 首次启动随机生成，管理接口用
- `serverPassword` 只在注册时校验；登录用账号密码
- 桥接不共享密钥：用**账号登录拿的 token** 调 `POST /bridge/register`
- `dataDir` 相对配置文件所在目录

### 类型必须写对（启动时会校验）

| 字段 | 类型 | 例子 |
|---|---|---|
| `serverName`、`host`、`serverPassword`、`adminKey` | **字符串（要加引号）** | `"serverPassword": "mypass"` |
| `port`、`registrationPerIpPerDay`、`loginPerIpPerMinute` | 整数（不加引号） | `"port": 8800` |
| `fileMaxBytes`、`fileBufferBytes`、`fileBufferTtlMs` | 正整数（不加引号，单位分别是字节/字节/毫秒） | `"fileMaxBytes": 104857600` |
| `driveFileMaxBytes`、`driveQuotaBytes` | 正整数（不加引号，字节） | `"driveQuotaBytes": 1073741824` |
| `roaming`、`groupRoaming` | 对象 `{ "days": 7, "messages": 500 }` | `"groupRoaming": { "days": 3, "messages": 200 }` |
| `allowRegistration`、`trustProxy` | 布尔（不加引号） | `"allowRegistration": true` |

`groupRoaming` 是群聊的独立保留参数，**不写就整份照抄 `roaming`**（只调私聊不会连带改群）。

`fileBufferBytes` 不能大于 `fileMaxBytes`（否则永远不会有缓冲文件）；
`driveFileMaxBytes` 不能大于 `driveQuotaBytes`（否则单文件上限先挡、配额永远不生效）。

**网盘的两个默认值**：单文件 100 MB、每账号 1 GB。老版本的 `relay.json` 里没有
`driveFileMaxBytes` / `driveQuotaBytes` 时，启动会自动补一份默认值写回去（已有的值不会被覆盖）。
旧的 `groupCloudFileMaxBytes` / `groupCloudQuotaBytes` / `groupCloudFileTtlDays`
已不再使用（群文件功能删除），可以放心从配置文件里删掉。

写错类型**启动就会失败并指出哪个字段**，不会等到注册时才报「密码不正确」。

`serverPassword` 不需要就写 `null`；写 `""` 也等于不需要。

## 管理账号

```bash
node bin/relay.mjs admin list
node bin/relay.mjs admin ban u1     # 吊销全部 token + 立刻断开连接
node bin/relay.mjs admin unban u1
```

封禁只停服务、**不删数据**；解封后账号、联系人、漫游原样回来。
中继必须正在运行（CLI 走本机 HTTP）。

## 数据目录

```
data/
├── accounts.json          账号、token、桥接名、游标、rev
├── contacts.json          联系人表（五列：accountId / chatId / label / attached / deletedAt）
├── groups.json            群（groupId / 名称 / 群主 / 成员 / rules / deletedAt）
├── files.json             聊天附件元数据（id、owner、大小、mime、scope、过期时间）
├── files/<id>             永久文件
├── buffer/<id>            缓冲文件（过期自动清）
├── incoming/<id>.part     正在接收的上传（完成后 rename 走；聊天附件与网盘共用）
├── drive.db               网盘元数据（SQLite，WAL；带 drive.db-wal / drive.db-shm）
├── drive/<accountId>/<id> 网盘文件本体（账号隔离，长期保留）
├── roaming/<chatId>.json  单个联系人的漫游
└── roaming/<groupId>.json 单个群的漫游（seq 独立，保留期看 groupRoaming）
```

账号类 JSON 全部原子写（`.tmp` → fsync → rename），进程崩溃不会留下半截文件；
网盘元数据在 SQLite（WAL），文件字节仍走 `.part` → rename。
注销账号时网盘的元数据与磁盘文件一起清掉。
