// Pod 中继：HTTP 路由 + SSE + 消息路由。
//
// 只做四件事：注册发号、握手、收发消息、同步状态。
// 不生成内容、不授权、不理解 DSH 会话——路由靠联系人表查表。

import http from 'node:http'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { createStore, isGroupId, normalizeGroupRules } from './store.js'
import { createFileStore, cleanFileName, decodeFileName, formatBytes } from './files.js'
import { createDriveStore } from './drive.js'
import { newToken, tokenKey } from './auth.js'

// 版本号以 package.json 为准，发版只改一处，/info 自动跟随
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

// 根路径首页：可选，读安装目录的 public/index.html；没有就退化成一行文本。
const LANDING_HTML = (() => {
  try {
    return fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  } catch {
    return '<!doctype html><meta charset="utf-8"><title>Pod</title><p>Pod Relay</p>'
  }
})()

const JSON_LIMIT = 1 << 20
const TEXT_LIMIT = 4000
/** 头像：解码后上限 200 KB；data URL 的 base64 部分约 4/3，留一点余量先拦 */
const AVATAR_MAX_BYTES = 200 * 1024
const AVATAR_MAX_BASE64 = 280_000
const AVATAR_DATA_URL = /^data:image\/(png|jpeg|webp);base64,/
const SEEN_TTL = 10 * 60_000
const HEARTBEAT_MS = 15_000
const EXPORT_LIMIT = 100 * 1024 * 1024
/** 一个群最多几个 chatId（不含群主那个 account）：防上下文与 agent 互相唤醒的 loop */
const GROUP_MEMBER_LIMIT = 5
const GROUP_TRIGGERS = new Set(['human-only', 'mention-only', 'all'])
const GROUP_EXCEPTION_MODES = new Set(['allow', 'deny', 'all'])

class RelayError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.podCode = code
  }
}

/** 区分「字段没出现」和「字段出现但值为 null」：改资料/移动文件都靠它。 */
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

/**
 * @param {{ config: object, log?: (msg: string) => void, now?: () => number,
 *           fileDeleteDelayMs?: number }} opts
 */
export function createRelay({ config, log = () => {}, now = () => Date.now(), fileDeleteDelayMs }) {
  const store = createStore(config.dataDir, {
    roaming: config.roaming,
    // 测试/嵌入时可能只给 roaming：群默认跟私聊一致
    groupRoaming: config.groupRoaming ?? config.roaming,
  })
  const fileStore = createFileStore({
    dir: config.dataDir,
    config,
    now,
    log,
    // 测试要能在几十毫秒内看到「下载后真删」，所以留一个可注入的延迟；生产默认 5 分钟
    deleteDelayMs: fileDeleteDelayMs,
  })
  // 账号网盘（协议 3）：元数据在 SQLite（data/drive.db），字节在 data/drive/<accountId>/
  const driveStore = createDriveStore({ dir: config.dataDir, config, now, log })

  /** id -> { id, res, accountId, role, key } */
  const conns = new Map()
  /** clientMsgId -> { seq, at } */
  const seen = new Map()
  /** ip -> { day, count } */
  const regCount = new Map()

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err?.status ?? 500
      const code = err?.podCode ?? 'internal'
      if (status >= 500) log(`请求异常：${err?.stack ?? err}`)
      // 上传中途断开时 socket 可能已经没了：这时再写响应只会再抛一次
      if (res.destroyed) return
      if (res.headersSent) {
        try {
          res.end()
        } catch {}
        return
      }
      try {
        sendJson(res, status, { ok: false, code, message: err?.message ?? '服务器内部错误' })
      } catch {}
    })
  })

  // ── 工具 ─────────────────────────────────────────────

  function sendJson(res, status, body) {
    const data = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
    })
    res.end(data)
  }

  function writeEvent(res, obj) {
    try {
      res.write(`data: ${JSON.stringify(obj)}\n\n`)
    } catch {
      // 连接已断，交给 close 事件清理
    }
  }

  async function readJson(req, limit = JSON_LIMIT) {
    let size = 0
    const chunks = []
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) throw new RelayError(413, 'payload_too_large', '请求体过大')
      chunks.push(chunk)
    }
    if (!chunks.length) return {}
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw new RelayError(400, 'invalid_json', 'JSON 格式错误')
    }
  }

  function authOf(req) {
    const header = String(req.headers.authorization ?? '')
    const m = /^Bearer\s+(.+)$/i.exec(header)
    if (!m) return null
    const key = tokenKey(m[1].trim())
    const rec = store.findToken(key)
    if (!rec) return null
    return { ...rec, key }
  }

  /** 下载允许 ?token=：浏览器 <a download>/<img> 加不了 Authorization 头。 */
  function authOfAnywhere(req, url) {
    const byHeader = authOf(req)
    if (byHeader) return byHeader
    const raw = url?.searchParams.get('token')
    if (!raw) return null
    const key = tokenKey(raw.trim())
    const rec = store.findToken(key)
    if (!rec) return null
    return { ...rec, key }
  }

  function requireAuth(req) {
    const auth = authOf(req)
    if (!auth) throw new RelayError(401, 'invalid_token', '凭证无效')
    return auth
  }

  function requireAuthAnywhere(req, url) {
    const auth = authOfAnywhere(req, url)
    if (!auth) throw new RelayError(401, 'invalid_token', '凭证无效')
    return auth
  }

  function clientIp(req) {
    // 放反代/隧道后面时要读 XFF；直连时不能信（客户端可以随便伪造）
    if (config.trustProxy) {
      const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()
      if (forwarded) return forwarded
    }
    return String(req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '')
  }

  // ── 路由 ─────────────────────────────────────────────

  async function handle(req, res) {
    // WebView 跨域
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, x-file-name, x-file-scope, x-folder-id, x-uploader-chat-id',
    )
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url ?? '/', 'http://relay.local')
    const p = url.pathname

    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
      res.end(LANDING_HTML)
      return
    }
    if (req.method === 'GET' && p === '/info') return onInfo(req, res)
    if (req.method === 'POST' && p === '/register') return onRegister(req, res)
    if (req.method === 'POST' && p === '/bridge/register') return onBridgeRegister(req, res)
    if (req.method === 'POST' && p === '/login') return onLogin(req, res)
    if (req.method === 'POST' && p === '/account/delete') return onDeleteAccount(req, res)

    // 账号资料（昵称 + 头像）：只有账号自己的 token 能改
    const profileRoute = /^\/accounts\/([^/]+)\/profile$/.exec(p)
    if (req.method === 'POST' && profileRoute) {
      return onUpdateProfile(req, res, decodeURIComponent(profileRoute[1]))
    }
    if (req.method === 'GET' && p === '/events') return onEvents(req, res, url)
    if (req.method === 'GET' && p === '/sync') return onSync(req, res, url)
    if (req.method === 'POST' && p === '/send') return onSend(req, res)
    if (req.method === 'POST' && p === '/ack') return onAck(req, res)
    if (req.method === 'POST' && p === '/export') return onExport(req, res)
    if (req.method === 'POST' && p === '/import') return onImport(req, res)

    // 文件通道：上传只认裸字节，下载只认 token（头或 query）
    if (req.method === 'POST' && p === '/upload') return onUpload(req, res)

    const fileRoute = /^\/files\/([^/]+)$/.exec(p)
    if (req.method === 'GET' && fileRoute) return onDownload(req, res, url, fileRoute[1])

    // 账号网盘（协议 3）：列表 / 文件夹 / 上传 / import / 文件读写
    const driveRoute = /^\/accounts\/([^/]+)\/drive$/.exec(p)
    if (req.method === 'GET' && driveRoute) {
      return onDriveList(req, res, url, decodeURIComponent(driveRoute[1]))
    }

    const driveFoldersRoute = /^\/accounts\/([^/]+)\/drive\/folders$/.exec(p)
    if (req.method === 'POST' && driveFoldersRoute) {
      return onDriveCreateFolder(req, res, decodeURIComponent(driveFoldersRoute[1]))
    }

    const driveFolderRoute = /^\/accounts\/([^/]+)\/drive\/folders\/([^/]+)$/.exec(p)
    if (driveFolderRoute) {
      const accountId = decodeURIComponent(driveFolderRoute[1])
      // 文件夹 id 留给 handler 自己解码：坏转义要回 404，不是 500
      const rawFolderId = driveFolderRoute[2]
      if (req.method === 'PATCH') return onDriveUpdateFolder(req, res, accountId, rawFolderId)
      if (req.method === 'DELETE') return onDriveDeleteFolder(req, res, url, accountId, rawFolderId)
    }

    const driveImportRoute = /^\/accounts\/([^/]+)\/drive\/import$/.exec(p)
    if (req.method === 'POST' && driveImportRoute) {
      return onDriveImport(req, res, decodeURIComponent(driveImportRoute[1]))
    }

    const driveFilesRoute = /^\/accounts\/([^/]+)\/drive\/files$/.exec(p)
    if (req.method === 'POST' && driveFilesRoute) {
      return onDriveUpload(req, res, decodeURIComponent(driveFilesRoute[1]))
    }

    const driveFileRoute = /^\/accounts\/([^/]+)\/drive\/files\/([^/]+)$/.exec(p)
    if (driveFileRoute) {
      const accountId = decodeURIComponent(driveFileRoute[1])
      const rawFileId = driveFileRoute[2]
      if (req.method === 'GET') return onDriveDownload(req, res, url, accountId, rawFileId)
      if (req.method === 'PATCH') return onDriveUpdateFile(req, res, accountId, rawFileId)
      if (req.method === 'DELETE') return onDriveDeleteFile(req, res, accountId, rawFileId)
    }

    // 群：列表 / 建群
    const groupsRoute = /^\/accounts\/([^/]+)\/groups$/.exec(p)
    if (groupsRoute) {
      const accountId = decodeURIComponent(groupsRoute[1])
      if (req.method === 'GET') return onListGroups(req, res, accountId)
      if (req.method === 'POST') return onCreateGroup(req, res, accountId)
    }

    // 群成员：加人 / 踢人
    const groupMembersRoute = /^\/accounts\/([^/]+)\/groups\/([^/]+)\/members$/.exec(p)
    if (req.method === 'POST' && groupMembersRoute) {
      return onAddGroupMembers(
        req,
        res,
        decodeURIComponent(groupMembersRoute[1]),
        decodeURIComponent(groupMembersRoute[2]),
      )
    }

    const oneGroupMemberRoute = /^\/accounts\/([^/]+)\/groups\/([^/]+)\/members\/([^/]+)$/.exec(p)
    if (req.method === 'DELETE' && oneGroupMemberRoute) {
      return onRemoveGroupMember(
        req,
        res,
        decodeURIComponent(oneGroupMemberRoute[1]),
        decodeURIComponent(oneGroupMemberRoute[2]),
        decodeURIComponent(oneGroupMemberRoute[3]),
      )
    }

    const leaveGroupRoute = /^\/accounts\/([^/]+)\/groups\/([^/]+)\/leave$/.exec(p)
    if (req.method === 'POST' && leaveGroupRoute) {
      return onLeaveGroup(
        req,
        res,
        decodeURIComponent(leaveGroupRoute[1]),
        decodeURIComponent(leaveGroupRoute[2]),
      )
    }

    // 群收发规则：只有群主能改
    const groupRulesRoute = /^\/accounts\/([^/]+)\/groups\/([^/]+)\/rules$/.exec(p)
    if (req.method === 'POST' && groupRulesRoute) {
      return onSetGroupRules(
        req,
        res,
        decodeURIComponent(groupRulesRoute[1]),
        decodeURIComponent(groupRulesRoute[2]),
      )
    }

    // 群资料（群名 + 群头像）：只有群主能改
    const groupProfileRoute = /^\/accounts\/([^/]+)\/groups\/([^/]+)\/profile$/.exec(p)
    if (req.method === 'POST' && groupProfileRoute) {
      return onUpdateGroupProfile(
        req,
        res,
        decodeURIComponent(groupProfileRoute[1]),
        decodeURIComponent(groupProfileRoute[2]),
      )
    }

    // 单个群：只有 DELETE（owner 解散，软删）
    const oneGroupRoute = /^\/accounts\/([^/]+)\/groups\/([^/]+)$/.exec(p)
    if (req.method === 'DELETE' && oneGroupRoute) {
      return onDeleteGroup(
        req,
        res,
        decodeURIComponent(oneGroupRoute[1]),
        decodeURIComponent(oneGroupRoute[2]),
      )
    }

    const bindRoute = /^\/accounts\/([^/]+)\/contacts\/([^/]+)\/bind$/.exec(p)
    if (req.method === 'POST' && bindRoute) {
      return onBindContact(req, res, decodeURIComponent(bindRoute[1]), decodeURIComponent(bindRoute[2]))
    }

    // 联系人资料（头像）：和账号资料同一个思路，校验复用 normalizeAvatar
    const contactProfileRoute = /^\/accounts\/([^/]+)\/contacts\/([^/]+)\/profile$/.exec(p)
    if (req.method === 'POST' && contactProfileRoute) {
      return onUpdateContactProfile(
        req,
        res,
        decodeURIComponent(contactProfileRoute[1]),
        decodeURIComponent(contactProfileRoute[2]),
      )
    }

    // 解除接入：只把 attached 置回 false，联系人本身留着（和 DELETE 是两回事）
    const detachRoute = /^\/accounts\/([^/]+)\/contacts\/([^/]+)\/detach$/.exec(p)
    if (req.method === 'POST' && detachRoute) {
      return onDetachContact(req, res, decodeURIComponent(detachRoute[1]), decodeURIComponent(detachRoute[2]))
    }

    const contactRoute = /^\/accounts\/([^/]+)\/contacts$/.exec(p)
    if (req.method === 'POST' && contactRoute) return onContacts(req, res, decodeURIComponent(contactRoute[1]))

    // 单个联系人：只有 DELETE。路径比 /contacts 多一段，比 /bind 少一段，三条不会互相截胡
    const oneContactRoute = /^\/accounts\/([^/]+)\/contacts\/([^/]+)$/.exec(p)
    if (req.method === 'DELETE' && oneContactRoute) {
      return onDeleteContact(req, res, decodeURIComponent(oneContactRoute[1]), decodeURIComponent(oneContactRoute[2]))
    }

    if (p.startsWith('/admin/')) return onAdmin(req, res, url)

    throw new RelayError(404, 'not_found', '没有这个接口')
  }

  // ── /info ────────────────────────────────────────────

  function onInfo(req, res) {
    sendJson(res, 200, {
      ok: true,
      // 协议 3：账号网盘（新增 /accounts/:id/drive/*；群文件接口删除）
      protocol: 3,
      name: config.serverName,
      version: VERSION,
      passwordRequired: Boolean(config.serverPassword),
      registrationOpen: Boolean(config.allowRegistration),
    })
  }

  // ── 注册 / 登录 ───────────────────────────────────────

  async function onRegister(req, res) {
    const body = await readJson(req)

    if (!config.allowRegistration) throw new RelayError(403, 'registration_closed', '服务器未开放注册')
    // 严格比较：类型不对是配置问题，由 config 加载时的校验负责报错（写数字会在启动时被拦下）
    if (config.serverPassword && String(body.serverPassword ?? '') !== config.serverPassword) {
      throw new RelayError(403, 'invalid_server_password', '服务器密码不正确')
    }

    // 昵称只用于显示，可以重名；登录凭据是返回的 accountId
    const nickname = String(body.nickname ?? '').trim()
    const password = String(body.password ?? '')
    if (!nickname || nickname.length > 32) throw new RelayError(400, 'invalid_nickname', '昵称 1–32 字')
    if (password.length < 8) throw new RelayError(400, 'invalid_password', '密码至少 8 位')
    if (!allowRegisterIp(clientIp(req))) {
      throw new RelayError(429, 'too_many_registrations', '今日注册次数已用完')
    }

    const accountId = store.createAccount({ nickname, password })
    const token = newToken()
    store.addToken(tokenKey(token), { accountId, role: 'app' })
    broadcastState(accountId)
    sendJson(res, 200, { ok: true, accountId, token, nickname })
  }

  /**
   * 桥接注册：用账号 token 换一条 role=bridge 的 token（不需要共享密钥）。
   *
   * 幂等：一个账号一个桥接，重复调用只刷新 token、更新桥接名，
   * 不新建身份，也不吊销旧 token——否则桥接重连时旧连接会被自己踢掉。
   */
  async function onBridgeRegister(req, res) {
    const auth = requireAuth(req)
    const body = await readJson(req)
    const name = String(body.name ?? '').trim() || '未命名'
    store.setBridgeName(auth.accountId, name)
    const token = newToken()
    store.addToken(tokenKey(token), { accountId: auth.accountId, role: 'bridge' })
    broadcastState(auth.accountId)
    sendJson(res, 200, { ok: true, token })
  }

  /** 登录：用 accountId（u1）+ 密码；账号不存在和密码错给同一个 401，不泄露账号是否存在。 */
  async function onLogin(req, res) {
    const ip = clientIp(req)
    // 先限流再读 body：暴力猜密码的第一道闸，省掉不必要的解析
    if (!allowLoginIp(ip)) {
      throw new RelayError(429, 'too_many_login_attempts', '登录尝试太频繁，请一分钟后再试')
    }
    const body = await readJson(req)
    const accountId = String(body.accountId ?? '').trim()
    const password = String(body.password ?? '')
    const acc = accountId ? store.getAccount(accountId) : null
    if (!acc || !store.verifyPassword(accountId, password)) {
      throw new RelayError(401, 'invalid_credentials', '账号或密码错误')
    }
    if (acc.banned) throw new RelayError(403, 'account_banned', '账号已被封禁')
    // 成功了就清掉这个 IP 的失败计数：避免正常用户被前面几次手滑拖住
    loginAttempts.delete(ip)
    const token = newToken()
    store.addToken(tokenKey(token), { accountId, role: 'app' })
    sendJson(res, 200, { ok: true, accountId, token, nickname: acc.nickname ?? '' })
  }

  /** 注销：硬删自己的账号。必须验密码，删完旧 token 全部 401。 */
  async function onDeleteAccount(req, res) {
    const auth = requireAuth(req)
    const body = await readJson(req)
    if (!store.verifyPassword(auth.accountId, String(body.password ?? ''))) {
      throw new RelayError(403, 'invalid_credentials', '密码不正确')
    }

    const accountId = auth.accountId
    if (!store.deleteAccount(accountId)) throw new RelayError(401, 'invalid_token', '凭证无效')

    // 网盘是账号的长期数据，注销要连元数据和磁盘文件一起清；失败不挡注销，只记日志
    try {
      driveStore.removeAccount(accountId)
    } catch (err) {
      log(`清理账号网盘失败（${accountId}）：${err.message}`)
    }

    // 数据已清，再把在线连接推 closed 断开（kickAccount 只碰连接，不动数据）
    kickAccount(accountId, 'account_deleted')
    // 该账号的连接已被清空，这句通常发不到人；留着是为了 rev 变化的语义一致
    broadcastState(accountId)
    sendJson(res, 200, { ok: true })
  }

  // ── 账号资料（昵称 + 头像）────────────────────────────

  /** 账号对外资料：id + 昵称 + 头像；/sync 与 SSE welcome 共用同一个形状。 */
  function accountProfileOf(accountId) {
    const acc = store.getAccount(accountId)
    return {
      accountId,
      nickname: acc?.nickname ?? '',
      avatar: acc?.avatar ?? '',
    }
  }

  /**
   * 头像校验：'' / null → 清空；其余必须是 png / jpeg / webp 的 base64 data URL，
   * 且解码后 ≤ 200 KB。返回要落盘的字符串，不合法抛 400 invalid_avatar。
   */
  function normalizeAvatar(raw) {
    // 传 null 或空串 = 「清空头像」；字段没出现 = 「别动头像」，两者不能混
    if (raw === null || raw === '') return ''
    if (typeof raw !== 'string' || !AVATAR_DATA_URL.test(raw)) {
      throw new RelayError(400, 'invalid_avatar', '头像只支持 png / jpeg / webp 的 data URL')
    }
    const payload = raw.slice(raw.indexOf(',') + 1)
    if (!payload || payload.length > AVATAR_MAX_BASE64) {
      throw new RelayError(400, 'invalid_avatar', '头像不能超过 200 KB')
    }
    // Buffer.from 会静默丢掉非法字符，先按 base64 的字母表卡一道
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
      throw new RelayError(400, 'invalid_avatar', '头像 data URL 不是合法的 base64')
    }
    // 以解码后的字节数为准：200 KB 是图片本体上限，不是字符串长度
    if (Buffer.from(payload, 'base64').length > AVATAR_MAX_BYTES) {
      throw new RelayError(400, 'invalid_avatar', '头像不能超过 200 KB')
    }
    return raw
  }

  /**
   * 改账号资料：昵称 + 头像。
   *
   * 只有账号自己的 token 能改（app 和桥接同属一个账号，都能改）；只改 body 里
   * 出现过的字段——只传头像不会把昵称清空，反过来也一样。
   */
  async function onUpdateProfile(req, res, accountId) {
    const auth = requireAuth(req)
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')

    const raw = await readJson(req)
    // 空 body / JSON null 都按「什么都没传」处理，别让 hasOwnProperty 撞上 null
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const changes = Object.create(null)
    if (Object.prototype.hasOwnProperty.call(body, 'nickname')) {
      const nickname = String(body.nickname ?? '').trim()
      if (!nickname || nickname.length > 32) throw new RelayError(400, 'invalid_nickname', '昵称 1–32 字')
      changes.nickname = nickname
    }
    if (Object.prototype.hasOwnProperty.call(body, 'avatar')) {
      changes.avatar = normalizeAvatar(body.avatar)
    }

    const beforeNickname = String(store.getAccount(accountId)?.nickname ?? '')
    const account = store.updateProfile(accountId, changes)
    if (!account) throw new RelayError(401, 'invalid_token', '凭证无效')
    // 真改了才推 state：别的设备看到后重新 /sync 拿新资料
    if (account.changed) broadcastState(accountId)
    // 群成员的 name 是入群时的快照，消息 sender.name 直接取它：
    // 昵称变了必须同步过去，否则群里还显示旧名字。
    if (beforeNickname !== account.nickname) {
      for (const group of store.syncAccountMemberNames(accountId, account.nickname)) {
        broadcastGroupState(group)
      }
    }
    sendJson(res, 200, {
      ok: true,
      accountId,
      nickname: account.nickname,
      avatar: account.avatar,
    })
  }

  function allowRegisterIp(ip) {
    const day = new Date(now()).toISOString().slice(0, 10)
    const rec = regCount.get(ip)
    if (!rec || rec.day !== day) {
      regCount.set(ip, { day, count: 0 })
    }
    const cur = regCount.get(ip)
    if (cur.count >= config.registrationPerIpPerDay) return false
    cur.count += 1
    return true
  }

  /** 登录尝试计数：ip -> { windowStart, count }（滑动 60 秒窗口）。 */
  const loginAttempts = new Map()

  function allowLoginIp(ip) {
    const nowMs = now()
    const rec = loginAttempts.get(ip)
    if (!rec || nowMs - rec.windowStart >= 60_000) {
      loginAttempts.set(ip, { windowStart: nowMs, count: 1 })
      return true
    }
    if (rec.count >= config.loginPerIpPerMinute) return false
    rec.count += 1
    return true
  }

  // ── 联系人：创建 / 接入 ───────────────────────────────

  /** 第一步：只创建联系人并发号，不接会话。app 和 bridge 都能调。 */
  async function onContacts(req, res, accountId) {
    const auth = requireAuth(req)
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')

    const body = await readJson(req)
    const { chatId, created } = store.createContact({
      accountId,
      label: String(body.label ?? ''),
    })
    if (created) broadcastState(accountId)
    sendJson(res, 200, { ok: true, chatId, created })
  }

  /** 第二步：只有桥接能接入，把联系人标成 attached；接到哪个会话留在桥接本地。 */
  async function onBindContact(req, res, accountId, chatId) {
    const auth = requireAuth(req)
    if (auth.role !== 'bridge') throw new RelayError(403, 'forbidden_owner', '只有桥接能接入会话')
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')

    const body = await readJson(req)
    const bound = store.bindContact({
      accountId,
      chatId,
      label: typeof body.label === 'string' ? body.label : '',
    })
    if (!bound) throw new RelayError(404, 'not_registered', '联系人不存在')

    broadcastState(accountId)
    sendJson(res, 200, { ok: true, chatId: bound.chatId, attached: true })
  }

  // ── 联系人：头像 ─────────────────────────────────────

  /**
   * 改联系人头像：只收 avatar（data URL），'' / null 清空。
   *
   * 归属两层校验：路径里的 accountId 必须等于 token 的账号（否则 403）；
   * chatId 必须属于这个账号——查不到（含已软删）→ 404 contact_not_found，
   * 是别人的 → 403。头像校验直接复用账号那套 normalizeAvatar。
   */
  async function onUpdateContactProfile(req, res, accountId, chatId) {
    const auth = requireAuth(req)
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')

    // 先查归属再读 body：别人的号不该因为 body 解析失败返回 400
    const contact = store.contactByChatId(chatId)
    if (!contact) throw new RelayError(404, 'contact_not_found', '联系人不存在')
    if (contact.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的联系人')

    const raw = await readJson(req)
    // 空 body / JSON null 都按「什么都没传」处理
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    // 没传 avatar = 不改；别把缺字段当成清空
    if (!Object.prototype.hasOwnProperty.call(body, 'avatar')) {
      return sendJson(res, 200, { ok: true, chatId, avatar: contact.avatar ?? '' })
    }

    const avatar = normalizeAvatar(body.avatar)
    const updated = store.setContactAvatar(accountId, chatId, avatar)
    if (!updated) throw new RelayError(404, 'contact_not_found', '联系人不存在')

    if (updated.changed) broadcastState(accountId)
    sendJson(res, 200, { ok: true, chatId, avatar: updated.avatar })
  }

  // ── 联系人：解除接入 ─────────────────────────────────

  /**
   * 把号从桥接上摘下来：只改 attached，联系人和号都留着。
   * 想真正删掉联系人，走 DELETE（app 里"删除联系人"才是那个意思）。
   */
  async function onDetachContact(req, res, accountId, chatId) {
    const auth = requireAuth(req)
    if (auth.role !== 'bridge') throw new RelayError(403, 'forbidden_owner', '只有桥接能解除接入')
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')

    const result = store.detachContact({ accountId, chatId })
    if (!result) throw new RelayError(404, 'not_registered', '联系人不存在')

    if (result.changed) broadcastState(accountId)
    sendJson(res, 200, { ok: true, chatId: result.chatId, attached: false })
  }

  // ── 联系人：删除 ─────────────────────────────────────

  /** 软删联系人。app 和 bridge 都能删自己账号下的号。 */
  async function onDeleteContact(req, res, accountId, chatId) {
    const auth = requireAuth(req)
    // 兜底：现在的 token 只发 app/bridge 两种角色
    if (auth.role !== 'app' && auth.role !== 'bridge') {
      throw new RelayError(403, 'forbidden_owner', '不能删除联系人')
    }
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')

    // 已删除的行等同于不存在，所以重复删第二次是 404，不做幂等 200
    if (!store.deleteContact({ accountId, chatId })) {
      throw new RelayError(404, 'not_registered', '联系人不存在')
    }

    broadcastState(accountId)
    sendJson(res, 200, { ok: true, chatId })
  }

  // ── 群 ───────────────────────────────────────────────

  /** 成员 id：人是 accountId，agent 是 chatId（没有单独的成员 id 层）。 */
  function memberId(member) {
    return member.type === 'account' ? member.accountId : member.chatId
  }

  /** 已解散的群按不存在处理：读、发消息、改成员都是 404 group_not_found。 */
  function groupOf(groupId) {
    const group = store.getGroup(groupId)
    if (!group || group.deletedAt) throw new RelayError(404, 'group_not_found', '群不存在')
    return group
  }

  /**
   * 改成员前的一道闸：账号要对上、app 才能改（agent 不能改，见协议 §16.1）、必须是群主。
   * 三层各自给不同错误码，客户端能区分「填错地址」和「权限不够」。
   */
  function requireGroupOwner(auth, accountId, groupId, { allowBridge = false } = {}) {
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')
    // 群成员谁都能改 → 只有 app（agent 不能改成员）；
    // 收发规则是"用户的偏好"，桥接面板代用户保存，所以两种角色都放行。
    const allowedRoles = allowBridge ? ['app', 'bridge'] : ['app']
    if (!allowedRoles.includes(auth.role)) {
      throw new RelayError(403, 'forbidden_role', allowBridge ? '只有账号或桥接能改群规则' : '只有 app 能改群成员')
    }
    const group = groupOf(groupId)
    if (group.ownerAccountId !== auth.accountId) {
      throw new RelayError(403, 'forbidden_owner', '只有群主能改成员')
    }
    return group
  }

  function groupNameOf(raw) {
    const name = String(raw ?? '').trim()
    if (!name || name.length > 40) throw new RelayError(400, 'invalid_group_name', '群名 1–40 字')
    return name
  }

  /**
   * 成员只收 chatId：必须存在、属于该账号、未删除（attached 无所谓——没接会话也能先进群）。
   * 重复自动忽略；不是自己的号给 400 invalid_member。
   */
  function chatIdsOf(accountId, raw) {
    const list = Array.isArray(raw) ? raw : []
    const out = []
    for (const item of list) {
      const chatId = String(item ?? '').trim()
      if (!chatId || out.includes(chatId)) continue
      const contact = store.contactByChatId(chatId)
      if (!contact || contact.accountId !== accountId) {
        throw new RelayError(400, 'invalid_member', `成员 ${chatId} 不存在或不属于该账号`)
      }
      out.push(chatId)
    }
    return out
  }

  /** 规则只校验枚举（语义归桥接），其余字段原样存。 */
  function groupRulesOf(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new RelayError(400, 'invalid_rules', 'rules 必须是对象')
    }
    const trigger = String(raw.trigger ?? 'mention-only')
    if (!GROUP_TRIGGERS.has(trigger)) {
      throw new RelayError(400, 'invalid_rules', 'trigger 只能是 human-only | mention-only | all')
    }
    const mode = String(raw.exceptions?.mode ?? 'all')
    if (!GROUP_EXCEPTION_MODES.has(mode)) {
      throw new RelayError(400, 'invalid_rules', 'exceptions.mode 只能是 allow | deny | all')
    }
    return normalizeGroupRules(raw)
  }

  function groupView(group, accountId) {
    return {
      groupId: group.groupId,
      name: group.name,
      avatar: group.avatar ?? '',
      ownerAccountId: group.ownerAccountId,
      createdAt: group.createdAt,
      members: group.members.map((m) => ({ ...m })),
      rules: group.rules,
      unread: unreadOf(accountId, group.groupId),
      lastSeq: store.lastSeq(group.groupId),
    }
  }

  /** 建群：members 是群主自己的 chatId 列表；群主自动成为唯一 account 成员。 */
  async function onCreateGroup(req, res, accountId) {
    const auth = requireAuth(req)
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')
    if (auth.role !== 'app') throw new RelayError(403, 'forbidden_role', '只有 app 能建群')

    const body = await readJson(req)
    const name = groupNameOf(body.name)
    const chatMembers = chatIdsOf(accountId, body.members)
    if (chatMembers.length > GROUP_MEMBER_LIMIT) {
      throw new RelayError(400, 'too_many_members', `成员上限 ${GROUP_MEMBER_LIMIT} 个 chatId`)
    }
    const rules = body.rules === undefined ? undefined : groupRulesOf(body.rules)

    const group = store.createGroup({ accountId, name, chatMembers, rules })
    broadcastState(accountId)
    sendJson(res, 200, { ok: true, groupId: group.groupId, group: groupView(group, accountId) })
  }

  /** 我加入的群（account 成员，或群里某个 chatId 属于我的账号）。 */
  function onListGroups(req, res, accountId) {
    const auth = requireAuth(req)
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')
    const groups = store.groupsOf(accountId).map((group) => groupView(group, accountId))
    sendJson(res, 200, { ok: true, groups })
  }

  async function onAddGroupMembers(req, res, accountId, groupId) {
    const auth = requireAuth(req)
    const group = requireGroupOwner(auth, accountId, groupId)

    const body = await readJson(req)
    const chatIds = chatIdsOf(accountId, body.members)
    const existing = new Set(
      group.members.filter((m) => m.type === 'chat').map((m) => m.chatId),
    )
    const added = chatIds.filter((chatId) => !existing.has(chatId))
    if (existing.size + added.length > GROUP_MEMBER_LIMIT) {
      throw new RelayError(400, 'too_many_members', `成员上限 ${GROUP_MEMBER_LIMIT} 个 chatId`)
    }

    const updated = store.updateGroupMembers(groupId, added)
    broadcastState(accountId)
    sendJson(res, 200, { ok: true, added, group: groupView(updated, accountId) })
  }

  /** 改群规则：群主认证 + 允许 bridge（面板代用户保存）。 */
  async function onSetGroupRules(req, res, accountId, groupId) {
    const auth = requireAuth(req)
    requireGroupOwner(auth, accountId, groupId, { allowBridge: true })
    const body = await readJson(req)
    const updated = store.setGroupRules(groupId, body?.rules ?? body ?? {})
    if (!updated) throw new RelayError(404, 'group_not_found', '群不存在')
    broadcastState(accountId)
    sendJson(res, 200, { ok: true, group: groupView(updated, accountId) })
  }

  /**
   * 改群资料：群名 + 头像。
   *
   * 只有群主能改（判定只看 ownerAccountId，同一账号的 app / bridge token 都行）。
   * 错误码：路径账号不对 → forbidden_owner；群不存在/已解散 → group_not_found；
   * 不是群主 → not_group_owner。body 里没出现的字段一律不动。
   */
  async function onUpdateGroupProfile(req, res, accountId, groupId) {
    const auth = requireAuth(req)
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')

    const group = groupOf(groupId)
    if (group.ownerAccountId !== auth.accountId) {
      throw new RelayError(403, 'not_group_owner', '只有群主能改群资料')
    }

    const raw = await readJson(req)
    // 空 body / JSON null 都按「什么都没传」处理
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const changes = Object.create(null)
    if (Object.prototype.hasOwnProperty.call(body, 'name')) {
      const name = String(body.name ?? '').trim()
      if (!name || name.length > 32) throw new RelayError(400, 'invalid_name', '群名 1–32 字')
      changes.name = name
    }
    if (Object.prototype.hasOwnProperty.call(body, 'avatar')) {
      changes.avatar = normalizeAvatar(body.avatar)
    }

    const updated = store.setGroupProfile(groupId, changes)
    if (!updated) throw new RelayError(404, 'group_not_found', '群不存在')
    if (updated.changed) broadcastGroupState(updated.group)
    sendJson(res, 200, {
      ok: true,
      groupId: updated.group.groupId,
      name: updated.group.name,
      avatar: updated.group.avatar ?? '',
    })
  }

  async function onRemoveGroupMember(req, res, accountId, groupId, targetId) {    const auth = requireAuth(req)
    const group = requireGroupOwner(auth, accountId, groupId)
    if (targetId === group.ownerAccountId) {
      throw new RelayError(403, 'cannot_remove_owner', '群主不能移除自己')
    }
    if (!group.members.some((m) => memberId(m) === targetId)) {
      throw new RelayError(404, 'not_member', '这个人不在群里')
    }
    const updated = store.removeGroupMember(groupId, targetId)
    broadcastState(accountId)
    sendJson(res, 200, { ok: true, group: groupView(updated, accountId) })
  }

  /**
   * 退群。群主退群 = 解散（软删）——否则群会留在「没有人能管理」的状态。
   * v1 里群主是唯一的 account 成员，所以实际只会走到这一支；跨账号以后才有普通退群。
   */
  async function onLeaveGroup(req, res, accountId, groupId) {
    const auth = requireAuth(req)
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')
    if (auth.role !== 'app') throw new RelayError(403, 'forbidden_role', '只有 app 能退群')

    groupOf(groupId)
    const result = store.leaveGroup(groupId, auth.accountId)
    if (!result) throw new RelayError(403, 'not_member', '不是群成员')
    broadcastState(accountId)
    sendJson(res, 200, {
      ok: true,
      groupId,
      ownerLeft: result.ownerLeft,
      deleted: result.ownerLeft,
    })
  }

  /** 解散：owner 软删，漫游按保留期自然过期（不清盘、不删消息）。 */
  async function onDeleteGroup(req, res, accountId, groupId) {
    const auth = requireAuth(req)
    requireGroupOwner(auth, accountId, groupId)
    store.deleteGroup(groupId)
    broadcastState(accountId)
    sendJson(res, 200, { ok: true, groupId })
  }

  // ── SSE ──────────────────────────────────────────────

  function onEvents(req, res, url) {
    const auth = requireAuth(req)

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write(': connected\n\n')

    const id = `${auth.accountId}:${now()}:${Math.random().toString(36).slice(2)}`
    const conn = { id, res, accountId: auth.accountId, role: auth.role, key: auth.key }
    conns.set(id, conn)

    writeEvent(res, {
      kind: 'welcome',
      v: 2,
      role: auth.role,
      accountId: auth.accountId,
      // 昵称/头像：老字段 accountId 留着不动，新资料放 account 对象里
      account: accountProfileOf(auth.accountId),
      rev: store.rev,
    })

    // 补发断线缺口
    const since = parseSince(url.searchParams.get('since'))
    for (const [chatId, seq] of Object.entries(since)) {
      if (store.isGroupId(chatId)) {
        const group = store.getGroup(chatId)
        if (!group || group.deletedAt || !store.isGroupMember(group, auth.accountId)) continue
        for (const message of store.messagesSince(chatId, seq)) {
          writeEvent(res, { kind: 'msg', message })
        }
        continue
      }
      const contact = store.contactByChatId(chatId)
      if (!contact || !owns(contact, auth)) continue
      for (const message of store.messagesSince(chatId, seq)) {
        writeEvent(res, { kind: 'msg', message })
      }
    }

    const timer = setInterval(() => {
      try {
        res.write(': keep-alive\n\n')
      } catch {
        cleanup()
      }
    }, HEARTBEAT_MS)

    function cleanup() {
      clearInterval(timer)
      conns.delete(id)
      try {
        res.end()
      } catch {}
    }

    req.on('close', cleanup)
    res.on('error', cleanup)
  }

  function parseSince(raw) {
    const out = {}
    if (!raw) return out
    for (const part of String(raw).split(',')) {
      const [chatId, seq] = part.split(':')
      if (!chatId) continue
      const n = Number(seq)
      if (Number.isFinite(n) && n >= 0) out[chatId] = n
    }
    return out
  }

  /** 归属只看账号：桥接和 app 都只碰自己账号的联系人。 */
  function owns(contact, auth) {
    return contact.accountId === auth.accountId
  }

  // ── 发消息 ───────────────────────────────────────────

  async function onSend(req, res) {
    const auth = requireAuth(req)
    const body = await readJson(req)

    // 私聊发 kind=msg，群聊发 kind=group（协议 §16.2）；两种都收，
    // 真正的分流看 chatId 是不是群号，避免两端对 kind 的理解不一致。
    if (body.kind !== 'msg' && body.kind !== 'group') {
      throw new RelayError(400, 'invalid_kind', 'kind 只能是 msg 或 group')
    }

    const chatId = String(body.chatId ?? '')
    // 群号在 chatId 字段里，靠号段区分：g 开头 = 群，纯数字 = 联系人
    if (isGroupId(chatId)) return onSendGroup(res, auth, body, chatId)

    const contact = store.contactByChatId(chatId)
    if (!contact) throw new RelayError(404, 'not_registered', '联系人不存在')
    if (!owns(contact, auth)) throw new RelayError(403, 'forbidden_owner', '不属于你的联系人')
    if (!contact.attached) throw new RelayError(409, 'not_attached', '这个联系人还没有接入桥接')

    if (auth.role === 'app' && body.clientMsgId) {
      const hit = seen.get(String(body.clientMsgId))
      if (hit) return sendJson(res, 200, { ok: true, seq: hit.seq, duplicate: true })
    }

    const text = typeof body.text === 'string' ? body.text : ''
    const attachments = normalizeAttachments(body.attachments, auth)
    if (!text && !attachments.length) throw new RelayError(400, 'empty_message', '空消息')
    if (text.length > TEXT_LIMIT) throw new RelayError(400, 'text_too_long', '正文超长')

    let role = auth.role === 'app' ? 'user' : 'agent'
    if (body.role === 'system') {
      if (auth.role !== 'bridge') throw new RelayError(403, 'forbidden_role', '只有桥接能发系统消息')
      role = 'system'
    }
    const { message, evicted } = store.appendMessage(chatId, { role, text, at: now(), attachments })
    dropEvictedAttachments(evicted)

    const frame = { kind: 'msg', message }
    for (const conn of conns.values()) {
      if (auth.role === 'app') {
        // 推给该账号在线的桥接（投递到 DSH 会话）
        if (conn.role === 'bridge' && conn.accountId === contact.accountId) writeEvent(conn.res, frame)
        // 推给该账号的**其他**设备（同一 token = 发送方自己，跳过：它已本地渲染）
        if (conn.role === 'app' && conn.accountId === contact.accountId && conn.key !== auth.key) {
          writeEvent(conn.res, frame)
        }
      } else if (conn.role === 'app' && conn.accountId === contact.accountId) {
        writeEvent(conn.res, frame)
      }
    }

    if (auth.role === 'app' && body.clientMsgId) rememberSeen(String(body.clientMsgId), message.seq)

    sendJson(res, 200, { ok: true, seq: message.seq })
  }

  /**
   * 群消息：sender 由身份推导，不采信客户端自称。
   *
   * - app：必须是群里的 account 成员 → {type:'account', id:accountId}
   * - bridge：必须带 senderChatId，且这个 chatId 在群里、属于自己的账号
   *           → {type:'agent', id:chatId}
   *
   * mentions 去重、只保留成员 id（不在群里的 @ 直接丢，不报错——客户端可能残留旧成员）。
   */
  function onSendGroup(res, auth, body, groupId) {
    const group = groupOf(groupId)

    let sender
    let role = 'user'
    if (auth.role === 'app') {
      const member = group.members.find((m) => m.type === 'account' && m.accountId === auth.accountId)
      if (!member) throw new RelayError(403, 'not_member', '不是群成员')
      if (body.role === 'system') {
        throw new RelayError(403, 'forbidden_role', '只有桥接能发系统消息')
      }
      sender = { type: 'account', id: auth.accountId, name: member.name }
    } else if (auth.role === 'bridge') {
      const senderChatId = String(body.senderChatId ?? '').trim()
      if (!senderChatId) {
        throw new RelayError(400, 'missing_sender', '桥接发群消息要带 senderChatId')
      }
      const member = group.members.find((m) => m.type === 'chat' && m.chatId === senderChatId)
      if (!member) throw new RelayError(403, 'not_member', '这个 chatId 不在群里')
      const contact = store.contactByChatId(senderChatId)
      if (!contact || contact.accountId !== auth.accountId) {
        throw new RelayError(403, 'forbidden_owner', '这个 chatId 不属于你的账号')
      }
      sender = { type: 'agent', id: senderChatId, name: member.name }
      role = body.role === 'system' ? 'system' : 'agent'
    } else {
      throw new RelayError(403, 'forbidden_owner', '不能发群消息')
    }

    // 幂等：权限确认过再查重，重放的 clientMsgId 不会绕过成员校验
    if (auth.role === 'app' && body.clientMsgId) {
      const hit = seen.get(String(body.clientMsgId))
      if (hit) return sendJson(res, 200, { ok: true, seq: hit.seq, duplicate: true })
    }

    const text = typeof body.text === 'string' ? body.text : ''
    const attachments = normalizeAttachments(body.attachments, auth)
    if (!text && !attachments.length) throw new RelayError(400, 'empty_message', '空消息')
    if (text.length > TEXT_LIMIT) throw new RelayError(400, 'text_too_long', '正文超长')

    const memberIds = new Set(group.members.map(memberId))
    const mentions = []
    for (const raw of Array.isArray(body.mentions) ? body.mentions : []) {
      const id = String(raw ?? '').trim()
      if (!id || !memberIds.has(id) || mentions.includes(id)) continue
      mentions.push(id)
    }

    // 附件 scope：群里聊到的文件标 group:<groupId>，跟着群消息同寿命（被挤掉时一起删）。
    // 云端群文件（P4.3）是另一套：用户主动传、固定 30 天，不进漫游也不受这条影响。
    for (const attachment of attachments) {
      const row = fileStore.get(attachment.id)
      if (row && !row.scope) fileStore.setScope(attachment.id, `group:${groupId}`)
    }

    const { message, evicted } = store.appendMessage(groupId, {
      role,
      text,
      at: now(),
      attachments,
      kind: 'group',
      sender,
      mentions,
    })
    dropEvictedAttachments(evicted)

    pushGroupMessage(group, message, auth.key)

    if (auth.role === 'app' && body.clientMsgId) rememberSeen(String(body.clientMsgId), message.seq)
    sendJson(res, 200, { ok: true, seq: message.seq, chatId: groupId })
  }

  /**
   * 群消息推送路由（只有两条）：
   *   ① 群里所有 account 成员的 app 设备；
   *   ② 群里所有 chat 成员所属账号的桥接连接。
   * 发送方那条连接（按 token 认）不回推——它已经本地渲染了。
   */
  function pushGroupMessage(group, message, senderKey) {
    const accountIds = new Set()
    const bridgeAccountIds = new Set()
    for (const member of group.members) {
      if (member.type === 'account') {
        accountIds.add(member.accountId)
        continue
      }
      const contact = store.contactByChatId(member.chatId)
      if (contact) bridgeAccountIds.add(contact.accountId)
    }

    const frame = { kind: 'msg', message }
    for (const conn of conns.values()) {
      // 只跳过发送方那台 app 设备（它已本地渲染）。
      // 桥接必须收到同账号其它 agent 的消息，否则同群的两个 agent 互相看不见。
      if (conn.role === 'app' && conn.key === senderKey) continue
      if (conn.role === 'app') {
        if (accountIds.has(conn.accountId)) writeEvent(conn.res, frame)
      } else if (conn.role === 'bridge') {
        if (bridgeAccountIds.has(conn.accountId)) writeEvent(conn.res, frame)
      }
    }
  }

  /**
   * 附件元信息补齐：客户端可能只发 id（老版本就这样），
   * 但漫游要存 name/size/mime——别的设备从历史里拉时才显示得出文件名和大小。
   *
   * 协议 3 起附件 id 可能是网盘文件（分享到会话）：先查聊天缓冲，再查网盘。
   * 网盘文件必须是**自己账号**的，不能拿别人盘里的 id 发出去；
   * 元信息也以中继为准（客户端声明的不算，免得分享卡片显示假名字）。
   */
  function normalizeAttachments(rawList, auth) {
    const list = Array.isArray(rawList) ? rawList : []
    return list
      .map((item) => {
        const id = String(item?.id ?? item ?? '').trim()
        if (!id) return null
        // 语音消息的时长是录音端记的，中继不解析音频，原样保留（没有就不带这个字段）
        const duration =
          Number.isFinite(Number(item?.duration)) && item?.duration != null
            ? { duration: Number(item.duration) }
            : {}

        const meta = fileStore.get(id)
        if (meta) {
          return {
            id,
            name: String(item?.name ?? meta.name ?? ''),
            size: Number(item?.size ?? meta.size ?? 0),
            mime: String(item?.mime ?? meta.mime ?? 'application/octet-stream'),
            ...duration,
          }
        }

        const driveRow = driveStore.getRawFile(id)
        if (driveRow) {
          if (auth && driveRow.account_id !== auth.accountId) {
            throw new RelayError(403, 'forbidden_owner', '不能分享别人网盘里的文件')
          }
          return { id, name: driveRow.name, size: Number(driveRow.size), mime: driveRow.mime }
        }

        // 既不在聊天缓冲也不在网盘：保持老行为（原样存客户端给的元信息）
        return {
          id,
          name: String(item?.name ?? ''),
          size: Number(item?.size ?? 0),
          mime: String(item?.mime ?? 'application/octet-stream'),
          ...duration,
        }
      })
      .filter(Boolean)
  }

  /** 被漫游窗口挤掉的旧消息，附件跟着删——文件不该比消息活得久（私聊/群聊同一套）。 */
  function dropEvictedAttachments(evicted) {
    for (const old of evicted ?? []) {
      for (const attachment of old.attachments ?? []) {
        const fileId = String(attachment?.id ?? '').trim()
        if (fileId) fileStore.remove(fileId)
      }
    }
  }

  function rememberSeen(clientMsgId, seq) {
    seen.set(clientMsgId, { seq, at: now() })
    if (seen.size <= 2000) return
    const cutoff = now() - SEEN_TTL
    for (const [key, rec] of seen) {
      if (rec.at < cutoff) seen.delete(key)
    }
  }

  // ── 已读回执 ─────────────────────────────────────────

  async function onAck(req, res) {
    const auth = requireAuth(req)
    const body = await readJson(req)
    const chatId = String(body.chatId ?? '')
    const seq = Number(body.seq ?? 0)

    // 群游标也用 accountId:groupId 存，和私聊同一套（/sync 的 cursors 里直接混着）
    if (isGroupId(chatId)) {
      const group = groupOf(chatId)
      if (!store.isGroupMember(group, auth.accountId)) {
        throw new RelayError(403, 'not_member', '不是群成员')
      }
      store.setCursor(auth.accountId, chatId, Number.isFinite(seq) ? seq : 0)
      return sendJson(res, 200, { ok: true })
    }

    const contact = store.contactByChatId(chatId)
    if (!contact) throw new RelayError(404, 'not_registered', '联系人不存在')
    if (!owns(contact, auth)) throw new RelayError(403, 'forbidden_owner', '不属于你的联系人')
    store.setCursor(auth.accountId, chatId, Number.isFinite(seq) ? seq : 0)
    sendJson(res, 200, { ok: true })
  }

  // ── 文件 ─────────────────────────────────────────────

  /**
   * 上传：POST /upload，body 是原始字节，文件名走 x-file-name（URL 编码）。
   *
   * 为什么文件名放请求头而不是 multipart：app 只有「把一段字节送出去」这个需求，
   * multipart 要多解析一遍、还要处理 boundary；裸字节 + 一个头最简单。
   */
  async function onUpload(req, res) {
    const auth = requireAuth(req)

    // 先解码再判空：只给了 "%20%20" 或空白的，等于没给文件名
    const decodedName = fileNameOf(req.headers['x-file-name'])
    if (!decodedName) {
      throw new RelayError(400, 'missing_file_name', '缺少 x-file-name 请求头（文件名要 URL 编码）')
    }

    // 先看 Content-Length：能提前拒绝就别把几百 MB 收完再说超限
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > fileStore.limits.maxBytes) {
      throw new RelayError(413, 'too_large', `文件超过上限（${formatBytes(fileStore.limits.maxBytes)}）`)
    }

    // 文件归属 scope：可选，客户端上传时带（chat:<chatId> / group:<groupId>）
    const scope = String(req.headers['x-file-scope'] ?? '').trim()

    const row = await fileStore.receive({
      stream: req,
      accountId: auth.accountId,
      name: cleanFileName(decodedName),
      scope,
    })

    const body = { ok: true, id: row.id, name: row.name, size: row.size, mime: row.mime, buffered: row.buffered }
    // 只有缓冲文件带过期时间；永久文件多给一个字段会让人以为它也会过期
    if (row.buffered) body.expiresAt = row.expiresAt
    if (row.scope) body.scope = row.scope
    sendJson(res, 200, body)
  }

  /**
   * 下载：GET /files/<id>[?token=]
   *
   * 两个 store 一起服务：先查聊天缓冲（老消息附件），再查网盘（分享到会话的网盘文件）。
   * 缓冲文件下载后不立刻删：同账号其他设备可能正排队拉它。
   * 先标 downloadedAt，5 分钟后再真删（时间到点删磁盘 + 元数据）。
   */
  function onDownload(req, res, url, rawId) {
    const auth = requireAuthAnywhere(req, url)

    let id
    try {
      id = decodeURIComponent(rawId)
    } catch {
      throw new RelayError(404, 'file_not_found', '文件不存在')
    }

    const row = fileStore.get(id)
    if (!row) {
      // 协议 3：聊天缓冲里没有就查网盘——分享到会话的网盘文件也走 /files/:id
      sendDriveFile(res, auth, id)
      return
    }
    if (row.ownerAccountId !== auth.accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的文件')

    if (row.buffered && now() > row.expiresAt) {
      fileStore.remove(id)
      throw new RelayError(404, 'file_expired', '缓冲文件已过期')
    }

    const blob = fileStore.pathOf(row)
    if (!fs.existsSync(blob)) {
      // 元数据还在、文件没了：别让它一直是个 404 幽灵
      fileStore.remove(id)
      throw new RelayError(404, 'file_not_found', '文件不存在')
    }

    if (row.buffered) {
      fileStore.markDownloaded(id)
      fileStore.scheduleDelete(id)
    }

    streamBlob(res, blob, row, '文件')
  }

  /**
   * 下载共用：聊天缓冲、网盘文件（/files/:id 的第二条路、/drive/files/:id）都从这里发。
   * 客户端提前断开时别让 fd 悬着（Windows 上会挡住后面的删除）。
   */
  function streamBlob(res, blob, row, label) {
    const stream = fs.createReadStream(blob)
    stream.on('error', (err) => {
      log(`读取${label}失败（${row.id}）：${err.message}`)
      res.destroy()
    })
    res.on('close', () => stream.destroy())

    res.writeHead(200, {
      'Content-Type': row.mime || 'application/octet-stream',
      'Content-Length': row.size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      'Cache-Control': 'private, no-store',
      'Access-Control-Expose-Headers': 'Content-Disposition',
    })
    stream.pipe(res)
  }

  /**
   * /files/:id 的网盘分支：分享到会话的网盘文件走这里下载。
   * 不产生副本、不删文件（和聊天缓冲的 TTL 逻辑无关）；网盘删除后这里就是 404。
   */
  function sendDriveFile(res, auth, id) {
    const row = driveStore.getRawFile(id)
    if (!row) throw new RelayError(404, 'file_not_found', '文件不存在')
    if (row.account_id !== auth.accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的文件')

    const blob = driveStore.pathOfRow(row)
    if (!blob || !fs.existsSync(blob)) {
      // 元数据还在、文件没了：顺手清掉幽灵行
      driveStore.forgetFile(id)
      throw new RelayError(404, 'file_not_found', '文件不存在')
    }
    streamBlob(res, blob, row, '网盘文件')
  }

  /**
   * x-file-name 是 URL 编码的；客户端直接发原文也认（浏览器会自动编码，别的地方不一定）。
   * 名字清理/解码在 files.js，聊天附件与网盘文件共用同一份规则。
   */
  function fileNameOf(headerValue) {
    return decodeFileName(String(headerValue ?? '')).trim()
  }

  // ── 网盘（协议 3）──────────────────────────────────────

  /**
   * 账号网盘 = 以 relay accountId 为单位的长期文件柜（方案 docs/pod-app/网盘功能方案.md）。
   *
   * 和「聊天里发的附件」是两套存储：附件跟消息走（漫游窗口挤掉就删、缓冲文件 TTL），
   * 网盘文件长期保留、手动删除；聊天附件只能通过 /drive/import 主动复制一份进来。
   *
   * 权限只有一条：路径里的 :acc 必须等于 token 的账号（和现有 /accounts/:acc/* 一致）。
   * 同账号的 app 与 bridge token 读写同一个盘；u1 / u2 完全隔离。
   */

  /** 所有 drive 路由第一关：路径账号就是 token 账号。 */
  function requireOwnAccount(auth, accountId) {
    if (auth.accountId !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的账号')
  }

  /**
   * 上传者记谁：app 记 accountId；bridge 可选带 x-uploader-chat-id（属于该账号时记 chatId），
   * 不带就落 accountId——桥接本轮不改，字段先支持起来，以后 B-002 直接能用。
   */
  function driveUploaderOf(auth, req) {
    if (auth.role === 'bridge') {
      const chatId = String(req.headers['x-uploader-chat-id'] ?? '').trim()
      if (chatId) {
        const contact = store.contactByChatId(chatId)
        if (!contact || contact.accountId !== auth.accountId) {
          throw new RelayError(403, 'forbidden_owner', '这个 chatId 不属于你的账号')
        }
        return chatId
      }
    }
    return auth.accountId
  }

  /** 路径里的 id 可能带坏转义：解不出来当不存在（404），不是 500。 */
  function decodePathId(raw, code, message) {
    try {
      return decodeURIComponent(raw)
    } catch {
      throw new RelayError(404, code, message)
    }
  }

  /** 列表：GET /accounts/:acc/drive?folder=&q=&cursor=&limit= */
  function onDriveList(req, res, url, accountId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)

    const result = driveStore.list({
      accountId,
      folderId: url.searchParams.get('folder'),
      q: url.searchParams.get('q') ?? '',
      cursor: url.searchParams.get('cursor'),
      limit: url.searchParams.get('limit') ?? undefined,
    })
    sendJson(res, 200, { ok: true, ...result })
  }

  /** 新建文件夹：POST /accounts/:acc/drive/folders {name, parentId?} */
  async function onDriveCreateFolder(req, res, accountId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)
    const raw = await readJson(req)
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const folder = driveStore.createFolder({ accountId, name: body.name, parentId: body.parentId })
    sendJson(res, 200, { ok: true, folder })
  }

  /** 改名 / 移动文件夹：PATCH /accounts/:acc/drive/folders/:fid {name?, parentId?} */
  async function onDriveUpdateFolder(req, res, accountId, rawFolderId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)
    const folderId = decodePathId(rawFolderId, 'folder_not_found', '文件夹不存在')

    const raw = await readJson(req)
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const changes = Object.create(null)
    if (hasOwn(body, 'name')) changes.name = body.name
    if (hasOwn(body, 'parentId')) changes.parentId = body.parentId

    const folder = driveStore.updateFolder({ accountId, folderId, changes })
    sendJson(res, 200, { ok: true, folder })
  }

  /** 删文件夹：DELETE /accounts/:acc/drive/folders/:fid?mode=move|purge（默认 move） */
  function onDriveDeleteFolder(req, res, url, accountId, rawFolderId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)
    const folderId = decodePathId(rawFolderId, 'folder_not_found', '文件夹不存在')
    const result = driveStore.deleteFolder({
      accountId,
      folderId,
      mode: url.searchParams.get('mode') ?? 'move',
    })
    sendJson(res, 200, { ok: true, ...result })
  }

  /**
   * 上传：POST /accounts/:acc/drive/files，body 是裸字节，文件名走 x-file-name（URL 编码）、
   * 目标文件夹走可选的 x-folder-id。和聊天 /upload 同一个思路，只是落进网盘。
   */
  async function onDriveUpload(req, res, accountId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)

    const name = fileNameOf(req.headers['x-file-name'])
    if (!name) {
      throw new RelayError(400, 'missing_file_name', '缺少 x-file-name 请求头（文件名要 URL 编码）')
    }

    // 先看 Content-Length：能提前拒绝就别把几百 MB 收完再说超限
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > driveStore.limits.maxBytes) {
      throw new RelayError(413, 'too_large', `文件超过网盘单文件上限（${formatBytes(driveStore.limits.maxBytes)}）`)
    }

    const file = await driveStore.upload({
      stream: req,
      accountId,
      name,
      folderId: fileNameOf(req.headers['x-folder-id']) || null,
      uploader: driveUploaderOf(auth, req),
      uploaderRole: auth.role,
      declaredBytes: Number.isFinite(declared) ? declared : undefined,
    })
    sendJson(res, 200, { ok: true, file })
  }

  /**
   * 聊天文件入盘：POST /accounts/:acc/drive/import {sourceFileId, folderId?}
   *
   * 只接受本账号的聊天附件（ownerAccountId === :acc）且未过期；服务端复制字节成新网盘
   * 文件（新 id），客户端零流量；**不产生消息**。错码：source_not_found / source_forbidden。
   */
  async function onDriveImport(req, res, accountId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)

    const body = await readJson(req)
    const sourceFileId = String(body?.sourceFileId ?? '').trim()
    if (!sourceFileId) throw new RelayError(400, 'invalid_source', '缺少 sourceFileId')

    const source = fileStore.get(sourceFileId)
    if (!source) throw new RelayError(404, 'source_not_found', '聊天文件不存在或已过期')
    if (source.ownerAccountId !== accountId) {
      throw new RelayError(403, 'source_forbidden', '不能把别人账号的聊天文件保存到网盘')
    }
    // 过期按元数据判：清扫 10 分钟才跑一轮，别让过期文件在这中间还能入盘
    if (source.buffered && Number.isFinite(source.expiresAt) && now() > source.expiresAt) {
      fileStore.remove(sourceFileId)
      throw new RelayError(404, 'source_not_found', '聊天文件不存在或已过期')
    }
    const sourcePath = fileStore.pathOf(source)
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      fileStore.remove(sourceFileId)
      throw new RelayError(404, 'source_not_found', '聊天文件不存在或已过期')
    }

    const file = await driveStore.upload({
      stream: fs.createReadStream(sourcePath),
      accountId,
      name: source.name,
      folderId: body?.folderId ?? null,
      uploader: driveUploaderOf(auth, req),
      uploaderRole: auth.role,
      declaredBytes: source.size,
    })
    sendJson(res, 200, { ok: true, file })
  }

  /**
   * 下载：GET /accounts/:acc/drive/files/:id[?token=]
   *
   * token 走头或 query 都认——客户端下载是浏览器 <a download> / 直接跳转，加不了请求头。
   * 网盘文件不过期、下载不删。
   */
  function onDriveDownload(req, res, url, accountId, rawFileId) {
    const auth = requireAuthAnywhere(req, url)
    requireOwnAccount(auth, accountId)
    const fileId = decodePathId(rawFileId, 'file_not_found', '文件不存在')

    const row = driveStore.getRawFile(fileId)
    if (!row) throw new RelayError(404, 'file_not_found', '文件不存在')
    if (row.account_id !== accountId) throw new RelayError(403, 'forbidden_owner', '不属于你的文件')

    const blob = driveStore.pathOfRow(row)
    if (!blob || !fs.existsSync(blob)) {
      // 元数据还在、文件没了：顺手清掉幽灵行
      driveStore.forgetFile(fileId)
      throw new RelayError(404, 'file_not_found', '文件不存在')
    }
    streamBlob(res, blob, row, '网盘文件')
  }

  /** 改名 / 移动文件：PATCH /accounts/:acc/drive/files/:id {name?, folderId?} */
  async function onDriveUpdateFile(req, res, accountId, rawFileId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)
    const fileId = decodePathId(rawFileId, 'file_not_found', '文件不存在')

    const raw = await readJson(req)
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const changes = Object.create(null)
    if (hasOwn(body, 'name')) changes.name = body.name
    if (hasOwn(body, 'folderId')) changes.folderId = body.folderId

    const file = driveStore.updateFile({ accountId, fileId, changes })
    sendJson(res, 200, { ok: true, file })
  }

  /** 删文件：DELETE /accounts/:acc/drive/files/:id；已分享的消息由客户端显示「文件已删除」。 */
  function onDriveDeleteFile(req, res, accountId, rawFileId) {
    const auth = requireAuth(req)
    requireOwnAccount(auth, accountId)
    const fileId = decodePathId(rawFileId, 'file_not_found', '文件不存在')
    if (!driveStore.deleteFile(accountId, fileId)) {
      throw new RelayError(404, 'file_not_found', '文件不存在')
    }
    sendJson(res, 200, { ok: true, id: fileId })
  }

  // ── 管理 ─────────────────────────────────────────────

  function safeEqual(a, b) {
    const left = Buffer.from(String(a))
    const right = Buffer.from(String(b))
    if (left.length !== right.length) return false
    return crypto.timingSafeEqual(left, right)
  }

  function requireAdmin(req) {
    const header = String(req.headers.authorization ?? '')
    const m = /^Bearer\s+(.+)$/i.exec(header)
    if (!config.adminKey || !m || !safeEqual(m[1].trim(), config.adminKey)) {
      throw new RelayError(403, 'forbidden_admin', '无权访问管理接口')
    }
  }

  /** 立刻断开该账号的所有连接（含桥接），先推 closed 帧再断。 */
  function kickAccount(accountId, reason) {
    for (const [id, conn] of conns) {
      if (conn.accountId !== accountId) continue
      writeEvent(conn.res, { kind: 'closed', reason })
      try {
        conn.res.end()
      } catch {}
      conns.delete(id)
    }
  }

  async function onAdmin(req, res, url) {
    requireAdmin(req)
    const p = url.pathname

    if (req.method === 'GET' && p === '/admin/accounts') {
      return sendJson(res, 200, { ok: true, accounts: store.listAccounts() })
    }

    const banRoute = /^\/admin\/accounts\/([^/]+)\/(ban|unban)$/.exec(p)
    if (req.method === 'POST' && banRoute) {
      const accountId = decodeURIComponent(banRoute[1])
      const banned = banRoute[2] === 'ban'
      if (!store.setBanned(accountId, banned)) throw new RelayError(404, 'not_registered', '账号不存在')
      if (banned) kickAccount(accountId, 'banned')
      broadcastState(accountId)
      return sendJson(res, 200, { ok: true, accountId, banned })
    }

    if (req.method === 'POST' && p === '/admin/tokens/revoke') {
      const body = await readJson(req)
      const token = String(body.token ?? '')
      if (!token) throw new RelayError(400, 'invalid_token', '缺少 token')
      if (!store.revokeToken(tokenKey(token))) throw new RelayError(404, 'not_registered', 'token 不存在')
      return sendJson(res, 200, { ok: true })
    }

    throw new RelayError(404, 'not_found', '没有这个管理接口')
  }

  // ── 迁移：导出 / 导入 ─────────────────────────────────

  /**
   * 导出本账号的可迁移数据：联系人（不含会话）+ 漫游。
   * 不导出密码哈希、token、文件；contacts 的 attached 只是原样带出。
   */
  function onExport(req, res) {
    const auth = requireAuth(req)
    const acc = store.getAccount(auth.accountId)
    const contacts = store.contactsOfAccount(auth.accountId).map((c) => ({
      chatId: c.chatId,
      label: c.label ?? '',
      attached: Boolean(c.attached),
    }))
    const roaming = {}
    for (const c of contacts) {
      roaming[c.chatId] = store.messagesSince(c.chatId, 0).map((m) => ({
        seq: m.seq,
        role: m.role,
        text: m.text,
        at: m.at,
        attachments: m.attachments ?? [],
      }))
    }

    const body = {
      ok: true,
      version: 2,
      account: {
        accountId: auth.accountId,
        nickname: acc?.nickname ?? '',
        createdAt: acc?.createdAt ?? null,
      },
      contacts,
      roaming,
      exportedAt: now(),
    }
    if (Buffer.byteLength(JSON.stringify(body)) > EXPORT_LIMIT) {
      throw new RelayError(413, 'export_too_large', '导出数据超过 100 MB，请分批')
    }
    sendJson(res, 200, body)
  }

  /**
   * 导入到当前账号：联系人重新发号（chatIdMap 给新旧映射），漫游保留原 seq。
   * 换中继等于换桥接，导入的联系人一律 attached=false，等桥接重新接入。
   */
  async function onImport(req, res) {
    const auth = requireAuth(req)
    const body = await readJson(req, EXPORT_LIMIT)
    if (Number(body.version) !== 2) throw new RelayError(400, 'invalid_version', '导出数据版本不支持')

    const contacts = Array.isArray(body.contacts) ? body.contacts : []
    const roaming = body.roaming && typeof body.roaming === 'object' ? body.roaming : {}
    const chatIdMap = Object.create(null)
    let importedMessages = 0

    for (const c of contacts) {
      const oldChatId = String(c?.chatId ?? '').trim()
      if (!oldChatId) continue
      const made = store.createContact({ accountId: auth.accountId, label: String(c.label ?? '') })
      chatIdMap[oldChatId] = made.chatId
      const list = Object.prototype.hasOwnProperty.call(roaming, oldChatId) && Array.isArray(roaming[oldChatId])
        ? roaming[oldChatId]
        : []
      if (list.length) importedMessages += store.putRoaming(made.chatId, list)
    }

    broadcastState(auth.accountId)
    sendJson(res, 200, {
      ok: true,
      imported: { contacts: Object.keys(chatIdMap).length, messages: importedMessages },
      chatIdMap,
    })
  }

  // ── 同步文档 ─────────────────────────────────────────

  function onSync(req, res, url) {
    const auth = requireAuth(req)
    const since = Number(url.searchParams.get('since_rev') ?? 0)
    if (since === store.rev) return sendJson(res, 200, { ok: true, rev: store.rev, doc: null, unchanged: true })
    sendJson(res, 200, { ok: true, rev: store.rev, doc: buildSync(auth.accountId) })
  }

  function buildSync(accountId) {
    const acc = store.getAccount(accountId)
    const contacts = store.contactsOfAccount(accountId)

    return {
      rev: store.rev,
      // 账号资料（昵称 + 头像）：换设备也能带回同一张头像
      account: { ...accountProfileOf(accountId) },
      // 老客户端读 doc.nickname，保留；新客户端读 doc.account
      nickname: acc?.nickname ?? '',
      // 一个账号一个桥接；名字来自 /bridge/register，online 看当前有没有活连接
      bridges: acc?.bridgeName ? [{ name: acc.bridgeName, online: isBridgeOnline(accountId) }] : [],
      // contacts 全给：attached=false 的供 app 显示"未连接"
      contacts: contacts.map((c) => ({
        chatId: c.chatId,
        label: c.label ?? null,
        // 联系人头像：存联系人行上（换设备跟着账号走），没有就是空串
        avatar: c.avatar ?? '',
        attached: Boolean(c.attached),
        unread: unreadOf(accountId, c.chatId),
      })),
      // 群：只给「我参与的」；成员/规则原样带出，unread 和私聊同算法
      groups: store.groupsOf(accountId).map((group) => ({
        groupId: group.groupId,
        name: group.name,
        // 群头像：存群记录上，没有就是空串
        avatar: group.avatar ?? '',
        members: group.members.map((m) => ({ ...m })),
        rules: group.rules,
        unread: unreadOf(accountId, group.groupId),
        lastSeq: store.lastSeq(group.groupId),
      })),
      cursors: store.cursorsOf(accountId),
    }
  }

  function isBridgeOnline(accountId) {
    for (const conn of conns.values()) {
      if (conn.role === 'bridge' && conn.accountId === accountId) return true
    }
    return false
  }

  function unreadOf(accountId, chatId) {
    const cursor = store.cursorOf(accountId, chatId)
    const last = store.lastSeq(chatId)
    return Math.max(0, last - cursor)
  }

  function broadcastState(accountId) {
    const rev = store.rev
    for (const conn of conns.values()) {
      if (conn.accountId === accountId) writeEvent(conn.res, { kind: 'state', rev })
    }
  }

  /** 群资料变了要让所有成员刷新：群名/头像是全群共用的，不只群主看。 */
  function broadcastGroupState(group) {
    const accountIds = new Set()
    for (const member of group.members) {
      if (member.type === 'account') {
        accountIds.add(member.accountId)
        continue
      }
      const contact = store.contactByChatId(member.chatId)
      if (contact) accountIds.add(contact.accountId)
    }
    for (const accountId of accountIds) broadcastState(accountId)
  }

  // ── 生命周期 ─────────────────────────────────────────

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, () => {
        const addr = server.address()
        log(`Relay listening on http://${addr.address}:${addr.port} (${config.serverName})`)
        resolve(addr.port)
      })
    })
  }

  function close() {
    // 清清扫定时器与待删定时器，别让它们在测试里乱删后面实例的文件
    fileStore.dispose()
    driveStore.dispose()
    for (const conn of conns.values()) {
      try {
        conn.res.end()
      } catch {}
    }
    conns.clear()
    // fetch 默认 keep-alive，不主动断开会拖住 server.close()
    server.closeAllConnections?.()
    return new Promise((resolve) => server.close(() => resolve()))
  }

  return { server, store, driveStore, listen, close, config }
}
