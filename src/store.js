// 存储：JSON 分片 + 原子写。
//
// 布局（dataDir 下）：
//   accounts.json            账号、token、桥接名、游标、rev
//   contacts.json            联系人表（accountId / chatId / label / attached / deletedAt）
//   groups.json              群（groupId / 成员 / 规则 / 软删标记）
//   roaming/<chatId>.json    联系人漫游（只重写变化的那一个）
//   roaming/<groupId>.json   群漫游（同款结构、seq 独立，保留期看 groupRoaming）
//
// 原子写：写 .tmp → fsync → rename，崩溃不会留下半截文件。

import fs from 'node:fs'
import path from 'node:path'
import { makePassword, checkPassword } from './auth.js'

const CHAT_ID_START = 10000000
/**
 * 群号独立号段：从 20000000 起，第一个群是 g20000001（与 docs/群聊设计-v1.md 的例子对齐）。
 * 联系人号是 8 位纯数字，群号带 g 前缀，两者不会撞。
 */
const GROUP_ID_START = 20000001

/** 群号：g + 数字。联系人号是纯数字，两者不会撞。 */
export function isGroupId(chatId) {
  return /^g\d+$/.test(String(chatId ?? ''))
}

/** 群规则默认值：中继只存不解释，判定在桥接（见 docs/群聊设计-v1.md §6）。 */
export function defaultGroupRules() {
  return {
    trigger: 'mention-only',
    // 是否允许 agent 的发言唤醒其他 agent：off / mention（只 @）/ any（任意消息）
    allowAgentTrigger: false,
    agentWakeMode: 'off',
    exceptions: { mode: 'all', members: [] },
    limits: {
      roundBudget: 3,
      ratePerMinute: 6,
      packLimit: 10,
      messageMaxChars: 100,
      packMaxChars: 500,
      quietHours: null,
    },
  }
}

/**
 * 合并规则：只覆盖传了的字段，其余取默认值。中继不校验语义、也不执行规则。
 * 传进来的对象原样保留字段语义，避免以后桥接加字段还要改中继。
 */
export function normalizeGroupRules(input, base = defaultGroupRules()) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const srcExceptions = src.exceptions && typeof src.exceptions === 'object' ? src.exceptions : {}
  const srcLimits = src.limits && typeof src.limits === 'object' ? src.limits : {}
  return {
    trigger: typeof src.trigger === 'string' ? src.trigger : base.trigger,
    allowAgentTrigger:
      typeof src.allowAgentTrigger === 'boolean' ? src.allowAgentTrigger : base.allowAgentTrigger,
    agentWakeMode: ['off', 'mention', 'any'].includes(src.agentWakeMode)
      ? src.agentWakeMode
      : src.allowAgentTrigger === true
        ? 'any'
        : base.agentWakeMode,
    exceptions: {
      mode: typeof srcExceptions.mode === 'string' ? srcExceptions.mode : base.exceptions.mode,
      members: Array.isArray(srcExceptions.members)
        ? srcExceptions.members.map((m) => String(m)).filter(Boolean)
        : [...base.exceptions.members],
    },
    limits: {
      roundBudget: Number.isInteger(srcLimits.roundBudget) ? srcLimits.roundBudget : base.limits.roundBudget,
      ratePerMinute: Number.isInteger(srcLimits.ratePerMinute)
        ? srcLimits.ratePerMinute
        : base.limits.ratePerMinute,
      // 每次唤醒最多带多少条历史（1–20，桥接执行）；中继只做范围收敛后存
      packLimit: Number.isInteger(srcLimits.packLimit)
        ? Math.min(20, Math.max(1, srcLimits.packLimit))
        : base.limits.packLimit,
      // 单条正文上限（超出截断）与整包字数预算（超出丢更老的消息）
      messageMaxChars: Number.isInteger(srcLimits.messageMaxChars)
        ? Math.min(2000, Math.max(1, srcLimits.messageMaxChars))
        : base.limits.messageMaxChars,
      packMaxChars: Number.isInteger(srcLimits.packMaxChars)
        ? Math.min(10000, Math.max(1, srcLimits.packMaxChars))
        : base.limits.packMaxChars,
      // quietHours 可以是 null 或任意结构，中继原样存
      quietHours: Object.prototype.hasOwnProperty.call(srcLimits, 'quietHours')
        ? srcLimits.quietHours
        : base.limits.quietHours,
    },
  }
}

export function atomicWrite(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  const data = JSON.stringify(value, null, 2)
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(fd, data)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  // Windows 的 rename 会覆盖已存在文件（Node 用 MOVEFILE_REPLACE_EXISTING）
  fs.renameSync(tmp, file)
}

export function createStore(
  dir,
  { roaming = { days: 7, messages: 500 }, groupRoaming = roaming } = {},
) {
  const roamingDir = path.join(dir, 'roaming')
  fs.mkdirSync(roamingDir, { recursive: true })

  const accountsFile = path.join(dir, 'accounts.json')
  const contactsFile = path.join(dir, 'contacts.json')
  const groupsFile = path.join(dir, 'groups.json')

  const state = {
    rev: 0,
    nextAccount: 1,
    nextChatId: CHAT_ID_START,
    nextGroupId: GROUP_ID_START,
    accounts: {},
    tokens: {},
    contacts: [],
    groups: {},
    cursors: {},
  }

  if (fs.existsSync(accountsFile)) {
    Object.assign(state, JSON.parse(fs.readFileSync(accountsFile, 'utf8')))
  }
  if (fs.existsSync(contactsFile)) {
    const c = JSON.parse(fs.readFileSync(contactsFile, 'utf8'))
    if (Number.isInteger(c.nextChatId)) state.nextChatId = c.nextChatId
    if (Array.isArray(c.rows)) state.contacts = c.rows
  }
  // 没有 groups.json 就是还没有群：空对象 + 号段起点
  if (fs.existsSync(groupsFile)) {
    const g = JSON.parse(fs.readFileSync(groupsFile, 'utf8'))
    if (Number.isInteger(g.nextGroupId)) state.nextGroupId = g.nextGroupId
    if (g.groups && typeof g.groups === 'object' && !Array.isArray(g.groups)) state.groups = g.groups
  }

  const roamingCache = new Map()

  function saveAccounts() {
    atomicWrite(accountsFile, {
      rev: state.rev,
      nextAccount: state.nextAccount,
      accounts: state.accounts,
      tokens: state.tokens,
      cursors: state.cursors,
    })
  }

  function saveContacts() {
    atomicWrite(contactsFile, { nextChatId: state.nextChatId, rows: state.contacts })
  }

  function saveGroups() {
    atomicWrite(groupsFile, { nextGroupId: state.nextGroupId, groups: state.groups })
  }

  /**
   * 一次性迁移：
   *   - 账号：username → nickname；删 servers / nextServer；补 bridgeName / avatar
   *   - token：删 serverId（桥接不再有编号）
   *   - 联系人：删 serverId/sessionId/title/createdAt；title → label；
   *     attached = Boolean(旧 sessionId)；补 avatar
   *   - 群：补 avatar
   * 迁移过就写回，之后不再有这些旧字段。
   */
  function migrate() {
    let accountsChanged = false

    for (const acc of Object.values(state.accounts)) {
      if (acc.nickname === undefined) {
        acc.nickname = acc.username ?? ''
        accountsChanged = true
      }
      if (acc.username !== undefined) {
        delete acc.username
        accountsChanged = true
      }
      if (acc.bridgeName === undefined) {
        acc.bridgeName = ''
        accountsChanged = true
      }
      // 头像：老存档没有这个字段，补齐成空串（空串 = 没有头像）
      if (acc.avatar === undefined) {
        acc.avatar = ''
        accountsChanged = true
      }
      if (acc.servers !== undefined) {
        delete acc.servers
        accountsChanged = true
      }
      if (acc.cursors === undefined) {
        acc.cursors = {}
        accountsChanged = true
      }
    }

    for (const rec of Object.values(state.tokens)) {
      if (rec.serverId !== undefined) {
        delete rec.serverId
        accountsChanged = true
      }
    }
    if (state.nextServer !== undefined) {
      delete state.nextServer
      accountsChanged = true
    }
    if (accountsChanged) saveAccounts()

    let contactsChanged = false
    for (const row of state.contacts) {
      if (row.label === undefined) {
        const accLabel = state.accounts[row.accountId]?.contacts?.[row.chatId]?.label
        row.label = row.title || accLabel || ''
        contactsChanged = true
      }
      if (row.title !== undefined) {
        delete row.title
        contactsChanged = true
      }
      if (row.serverId !== undefined) {
        delete row.serverId
        contactsChanged = true
      }
      if (row.sessionId !== undefined) {
        row.attached = Boolean(row.sessionId)
        delete row.sessionId
        contactsChanged = true
      }
      if (typeof row.attached !== 'boolean') {
        row.attached = false
        contactsChanged = true
      }
      if (row.deletedAt === undefined) {
        row.deletedAt = null
        contactsChanged = true
      }
      // 联系人头像：老存档没有这个字段，补空串（头像存在联系人行上，不跟着账号走）
      if (row.avatar === undefined) {
        row.avatar = ''
        contactsChanged = true
      }
      if (row.createdAt !== undefined) {
        delete row.createdAt
        contactsChanged = true
      }
    }
    if (contactsChanged) saveContacts()

    // 群：老存档没有 avatar 字段，补空串（群头像不跟着群主账号走）
    let groupsChanged = false
    for (const group of Object.values(state.groups)) {
      if (group.avatar === undefined) {
        group.avatar = ''
        groupsChanged = true
      }
    }
    if (groupsChanged) saveGroups()
  }

  migrate()

  function bump() {
    state.rev += 1
    return state.rev
  }

  // ── 账号 ─────────────────────────────────────────────

  function getAccount(accountId) {
    return state.accounts[accountId] ?? null
  }

  /**
   * 建号：accountId 是登录凭据（u1、u2…），nickname 只管显示，不唯一、可重复。
   * 头像由账号自己后补（POST /accounts/:id/profile），建号时先给空串占位。
   * 老的 accounts.json 只有 username，读进来时迁成 nickname。
   */
  function createAccount({ nickname, password }) {
    const accountId = `u${state.nextAccount++}`
    const { salt, hash } = makePassword(password)
    state.accounts[accountId] = {
      nickname,
      avatar: '',
      salt,
      hash,
      createdAt: Date.now(),
      banned: false,
      bridgeName: '',
      contacts: {},
      cursors: {},
    }
    bump()
    saveAccounts()
    return accountId
  }

  /**
   * 改账号资料：昵称 + 头像（data URL）。
   *
   * 只改 changes 里**出现过**的字段（hasOwnProperty 判断），没传的保持原样——
   * 否则「只改头像」会把昵称清空。语义校验（长度、图片格式与大小）在 server 做，
   * 这里只负责落盘，方便以后加别的资料字段。
   *
   * 返回 { accountId, nickname, avatar, changed }；账号不存在返回 null。
   */
  function updateProfile(accountId, changes = {}) {
    const acc = state.accounts[accountId]
    if (!acc) return null
    let changed = false
    if (Object.prototype.hasOwnProperty.call(changes, 'nickname')) {
      const nickname = String(changes.nickname ?? '').trim()
      if (acc.nickname !== nickname) {
        acc.nickname = nickname
        changed = true
      }
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'avatar')) {
      const avatar = String(changes.avatar ?? '')
      if ((acc.avatar ?? '') !== avatar) {
        acc.avatar = avatar
        changed = true
      }
    }
    if (changed) {
      bump()
      saveAccounts()
    }
    return { accountId, nickname: acc.nickname ?? '', avatar: acc.avatar ?? '', changed }
  }

  /**
   * 账号昵称变了 → 把各群里该账号的成员显示名同步过去。
   *
   * 群成员里的 name 是「入群时的快照」，消息的 sender.name 直接取它；
   * 不同步的话，改完昵称群里还显示旧名字（实撞过：u1 改成鱼场主后群里仍是「我」）。
   * @returns {object[]} 受影响的群（供调用方推 state）
   */
  function syncAccountMemberNames(accountId, nickname) {
    const value = String(nickname ?? '').trim()
    if (!accountId || !value) return []
    const touched = []
    for (const group of Object.values(state.groups ?? {})) {
      if (!group || group.deletedAt) continue
      let hit = false
      for (const member of Array.isArray(group.members) ? group.members : []) {
        if (member?.type === 'account' && member.accountId === accountId && member.name !== value) {
          member.name = value
          hit = true
        }
      }
      if (hit) {
        group.rev = Number(group.rev ?? 0) + 1
        touched.push(group)
      }
    }
    if (touched.length > 0) {
      bump()
      saveGroups()
    }
    return touched
  }

  /** 桥接名：一个账号一个桥接，重复注册只更新这个名字。 */
  function setBridgeName(accountId, name) {
    const acc = state.accounts[accountId]
    if (!acc) return false
    const value = String(name ?? '').trim()
    if (acc.bridgeName === value) return true
    acc.bridgeName = value
    bump()
    saveAccounts()
    return true
  }

  /** 硬删账号：账号、名下联系人行、漫游文件、群、全部 token、游标一起清。号不回收。 */
  function deleteAccount(accountId) {
    if (!state.accounts[accountId]) return false

    for (const row of state.contacts) {
      if (row.accountId !== accountId) continue
      roamingCache.delete(row.chatId)
      try {
        fs.rmSync(roamingFile(row.chatId), { force: true })
      } catch {}
    }
    state.contacts = state.contacts.filter((r) => r.accountId !== accountId)

    // 群：自己建的连着漫游一起删；别人群里清掉自己这个成员（以及自己 chatId 的成员行）
    let groupsChanged = false
    for (const [groupId, group] of Object.entries(state.groups)) {
      if (group.ownerAccountId === accountId) {
        delete state.groups[groupId]
        roamingCache.delete(groupId)
        try {
          fs.rmSync(roamingFile(groupId), { force: true })
        } catch {}
        for (const [key, c] of Object.entries(state.cursors)) {
          if (c.chatId === groupId) delete state.cursors[key]
        }
        groupsChanged = true
        continue
      }
      const before = group.members.length
      group.members = group.members.filter((m) => {
        if (m.type === 'account') return m.accountId !== accountId
        return Boolean(contactByChatId(m.chatId))
      })
      if (group.members.length !== before) groupsChanged = true
    }
    if (groupsChanged) saveGroups()

    delete state.accounts[accountId]
    for (const [key, rec] of Object.entries(state.tokens)) {
      if (rec.accountId === accountId) delete state.tokens[key]
    }
    for (const [key, c] of Object.entries(state.cursors)) {
      if (c.accountId === accountId) delete state.cursors[key]
    }

    bump()
    saveAccounts()
    saveContacts()
    return true
  }

  function verifyPassword(accountId, password) {
    const acc = state.accounts[accountId]
    if (!acc) return false
    return checkPassword(password, acc.salt, acc.hash)
  }

  // ── token ────────────────────────────────────────────

  function addToken(key, rec) {
    state.tokens[key] = { ...rec, createdAt: Date.now() }
    saveAccounts()
  }

  function findToken(key) {
    return state.tokens[key] ?? null
  }

  function revokeToken(key) {
    if (!state.tokens[key]) return false
    delete state.tokens[key]
    saveAccounts()
    return true
  }

  // ── 管理 ─────────────────────────────────────────────

  function listAccounts() {
    return Object.entries(state.accounts).map(([accountId, acc]) => ({
      accountId,
      nickname: acc.nickname ?? '',
      banned: Boolean(acc.banned),
      createdAt: acc.createdAt,
    }))
  }

  /** 封禁：置标记并吊销该账号全部 token（桥接的一起）。解封不补发 token。 */
  function setBanned(accountId, banned) {
    const acc = state.accounts[accountId]
    if (!acc) return false
    acc.banned = Boolean(banned)
    if (banned) {
      for (const [key, rec] of Object.entries(state.tokens)) {
        if (rec.accountId === accountId) delete state.tokens[key]
      }
    }
    bump()
    saveAccounts()
    return true
  }

  // ── 联系人 ───────────────────────────────────────────

  /**
   * 创建联系人：只发号，不接会话（中继只记 attached=false）。
   * 号由中继全局自增，不复用。
   */
  function createContact({ accountId, label }) {
    const chatId = String(state.nextChatId++)
    state.contacts.push({
      accountId,
      chatId,
      label: String(label ?? ''),
      avatar: '',
      attached: false,
      deletedAt: null,
    })
    bump()
    saveContacts()
    return { chatId, created: true }
  }

  /**
   * 接入：把联系人标成 attached，可选更新显示名。
   * 会话留在桥接本地，中继不知道也不该知道；找不到 / 不属于该账号 → null。
   */
  function bindContact({ accountId, chatId, label }) {
    const contact = contactByChatId(chatId)
    if (!contact || contact.accountId !== accountId) return null

    contact.attached = true
    if (typeof label === 'string' && label.trim()) contact.label = label.trim()
    bump()
    saveContacts()
    return { chatId: contact.chatId, attached: true }
  }

  /**
   * 改联系人头像：只动 avatar 一列，label / attached / 号都不变。
   *
   * 软删的联系人按「不存在」处理（返回 null）——和发消息、读漫游的判定保持一致；
   * 头像格式与大小的校验在 server（复用账号头像那套），这里只落盘。
   * 返回 { chatId, avatar, changed }；找不到 / 不属于该账号 / 已软删 → null。
   */
  function setContactAvatar(accountId, chatId, avatar) {
    const contact = contactByChatId(chatId)
    if (!contact || contact.accountId !== accountId) return null
    const value = String(avatar ?? '')
    const changed = (contact.avatar ?? '') !== value
    if (changed) {
      contact.avatar = value
      bump()
      saveContacts()
    }
    return { chatId: contact.chatId, avatar: contact.avatar ?? '', changed }
  }

  /**
   * 解除接入：只把 attached 置回 false，**联系人和号都留着**。
   * 这是「把一个号从桥接上摘下来」，不是「删掉这个联系人」。
   */
  function detachContact({ accountId, chatId }) {
    const contact = contactByChatId(chatId)
    if (!contact || contact.accountId !== accountId) return null
    if (contact.deletedAt) return null
    if (!contact.attached) return { chatId: contact.chatId, attached: false, changed: false }
    contact.attached = false
    bump()
    saveContacts()
    return { chatId: contact.chatId, attached: false, changed: true }
  }

  /** 软删：标 deletedAt 并取消接入，不删行、不回收号；已删除的再删返回 false。 */
  function deleteContact({ accountId, chatId }) {
    const contact = contactByChatId(chatId)
    if (!contact || contact.accountId !== accountId) return false
    contact.deletedAt = Date.now()
    contact.attached = false
    bump()
    saveContacts()
    return true
  }

  function contactByChatId(chatId) {
    return state.contacts.find((r) => r.chatId === chatId && !r.deletedAt) ?? null
  }

  function contactsOfAccount(accountId) {
    return state.contacts.filter((r) => r.accountId === accountId && !r.deletedAt)
  }

  // ── 群 ───────────────────────────────────────────────

  function getGroup(groupId) {
    return state.groups[groupId] ?? null
  }

  /** 已解散的群等同于不存在：读、发消息、改成员统一按 not_found 处理。 */
  function liveGroup(groupId) {
    const group = state.groups[groupId]
    return group && !group.deletedAt ? group : null
  }

  /** 成员 id：人是 accountId，agent 是 chatId——没有单独的成员 id 层。 */
  function memberIdOf(member) {
    return member.type === 'account' ? member.accountId : member.chatId
  }

  function accountMemberOf(group, accountId) {
    return group.members.find((m) => m.type === 'account' && m.accountId === accountId) ?? null
  }

  function chatMemberOf(group, chatId) {
    return group.members.find((m) => m.type === 'chat' && m.chatId === chatId) ?? null
  }

  /** 群成员显示名：联系人 label（空就退回 chatId），建群/加人时快照一次。 */
  function chatMemberName(chatId) {
    const label = String(contactByChatId(chatId)?.label ?? '').trim()
    return label || String(chatId)
  }

  function addChatMembers(group, chatIds) {
    for (const chatId of chatIds) {
      if (chatMemberOf(group, chatId)) continue
      group.members.push({ type: 'chat', chatId, name: chatMemberName(chatId) })
    }
  }

  /**
   * 建群：owner 自动成为一个 account 成员，members 里传的是 owner 自己的 chatId。
   * chatId 的合法性（存在、属于该账号、未删）由调用方校验，这里只负责去重与发号。
   */
  function createGroup({ accountId, name, chatMembers = [], rules }) {
    const account = state.accounts[accountId]
    const groupId = `g${state.nextGroupId++}`
    const group = {
      groupId,
      name: String(name ?? '').trim(),
      avatar: '',
      ownerAccountId: accountId,
      createdAt: Date.now(),
      deletedAt: null,
      members: [
        {
          type: 'account',
          accountId,
          name: String(account?.nickname ?? '').trim() || accountId,
        },
      ],
      rules: normalizeGroupRules(rules),
    }
    addChatMembers(group, chatMembers)
    state.groups[groupId] = group
    bump()
    saveGroups()
    return group
  }

  /** 加成员（幂等、只加不删；删人走 removeGroupMember）。返回 null 表示群不存在/已解散。 */
  function updateGroupMembers(groupId, chatIds) {
    const group = liveGroup(groupId)
    if (!group) return null
    const before = group.members.length
    addChatMembers(group, chatIds)
    if (group.members.length === before) return group // 没有真的加人就不动 rev
    bump()
    saveGroups()
    return group
  }

  /**
   * 加一个 account 成员（跨账号 P4.4 的底座）。
   *
   * 现在没有 HTTP 入口：v1 只允许群主账号自己的 chatId 进群，第二个 account
   * 得等「邀请 + 同意」。测试用它构造「群消息推给两个账号」的场景。
   */
  function addGroupAccountMember(groupId, { accountId, name = '' }) {
    const group = liveGroup(groupId)
    if (!group) return null
    if (accountMemberOf(group, accountId)) return group
    group.members.push({
      type: 'account',
      accountId,
      name: String(name ?? '').trim() || String(accountId),
    })
    bump()
    saveGroups()
    return group
  }

  /** 踢人：memberId 可以是 accountId（u1）或 chatId（10000002）。返回 null 表示人不在群里。 */
  function removeGroupMember(groupId, memberId) {
    const group = liveGroup(groupId)
    if (!group) return null
    const index = group.members.findIndex((m) => memberIdOf(m) === memberId)
    if (index < 0) return null
    group.members.splice(index, 1)
    bump()
    saveGroups()
    return group
  }

  /**
   * 退群。群主退群 = 解散（软删）：否则群会留在没有管理者的状态。
   * 返回 { group, ownerLeft }；不在群里返回 null。
   */
  function leaveGroup(groupId, accountId) {
    const group = liveGroup(groupId)
    if (!group) return null
    const member = accountMemberOf(group, accountId)
    if (!member) return null
    const ownerLeft = group.ownerAccountId === accountId
    if (ownerLeft) {
      group.deletedAt = Date.now()
    } else {
      group.members = group.members.filter((m) => m !== member)
    }
    bump()
    saveGroups()
    return { group, ownerLeft }
  }

  /** 解散：软删，漫游按保留期自然过期（不清盘、不删消息）。 */
  function deleteGroup(groupId) {
    const group = liveGroup(groupId)
    if (!group) return false
    group.deletedAt = Date.now()
    bump()
    saveGroups()
    return true
  }

  /**
   * 改群资料：群名 + 头像，只改 changes 里出现过的字段（hasOwnProperty 判断）。
   *
   * 群主校验在 server 做；已解散的群按不存在处理（返回 null）。
   * 返回 { group, changed }。
   */
  function setGroupProfile(groupId, changes = {}) {
    const group = liveGroup(groupId)
    if (!group) return null
    let changed = false
    if (Object.prototype.hasOwnProperty.call(changes, 'name')) {
      const name = String(changes.name ?? '').trim()
      if (group.name !== name) {
        group.name = name
        changed = true
      }
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'avatar')) {
      const avatar = String(changes.avatar ?? '')
      if ((group.avatar ?? '') !== avatar) {
        group.avatar = avatar
        changed = true
      }
    }
    if (changed) {
      bump()
      saveGroups()
    }
    return { group, changed }
  }

  /** 改规则：中继只存不执行，语义交给桥接。返回 null 表示群不存在/已解散。 */
  function setGroupRules(groupId, rules) {
    const group = liveGroup(groupId)
    if (!group) return null
    group.rules = normalizeGroupRules(rules, group.rules)
    bump()
    saveGroups()
    return group
  }

  /** 我参与的群：account 成员，或者群里某个 chatId 属于我的账号。 */
  function groupsOf(accountId) {
    return Object.values(state.groups).filter(
      (group) => !group.deletedAt && groupHasAccount(group, accountId),
    )
  }

  function groupHasAccount(group, accountId) {
    return group.members.some((m) => {
      if (m.type === 'account') return m.accountId === accountId
      return contactByChatId(m.chatId)?.accountId === accountId
    })
  }

  function isGroupMember(group, accountId) {
    return groupHasAccount(group, accountId)
  }

  function isChatMember(group, chatId) {
    return Boolean(chatMemberOf(group, chatId))
  }

  // ── 漫游 ─────────────────────────────────────────────

  function roamingFile(chatId) {
    return path.join(roamingDir, `${chatId}.json`)
  }

  function roamingOf(chatId) {
    if (roamingCache.has(chatId)) return roamingCache.get(chatId)
    let data = { lastSeq: 0, messages: [] }
    const file = roamingFile(chatId)
    if (fs.existsSync(file)) {
      data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!Array.isArray(data.messages)) data.messages = []
      if (!Number.isInteger(data.lastSeq)) data.lastSeq = 0
    }
    roamingCache.set(chatId, data)
    return data
  }

  /** 裁掉超出窗口的消息，返回被裁掉的那些（它们的附件要跟着删）。 */
  function prune(data, window) {
    const cutoff = Date.now() - window.days * 86_400_000
    const removed = []
    while (data.messages.length > window.messages) removed.push(data.messages.shift())
    while (data.messages.length && data.messages[0].at < cutoff) removed.push(data.messages.shift())
    return removed
  }

  /** 保留参数按号段分流：群号走 groupRoaming，联系人走 roaming。 */
  function windowOf(chatId) {
    return isGroupId(chatId) ? groupRoaming : roaming
  }

  /**
   * 追加一条消息，返回 { message, evicted }（按 chatId 递增，中继是唯一分配者）。
   *
   * 群消息复用同一套数轴与裁剪：chatId 是群号时走群漫游、按 groupRoaming 裁。
   * kind/sender/mentions 只有群消息带，私聊消息保持原结构（老客户端不受影响）。
   *
   * evicted 是被窗口挤掉的旧消息——调用方要负责删它们的附件，
   * 否则消息没了、文件还占着磁盘（文件跟着消息走）。
   */
  function appendMessage(chatId, { role, text, at, attachments = [], kind, sender, mentions }) {
    const data = roamingOf(chatId)
    data.lastSeq += 1
    const message = { chatId, seq: data.lastSeq, role, text, at, attachments }
    if (kind === 'group') {
      message.kind = 'group'
      message.sender = sender
      message.mentions = Array.isArray(mentions) ? mentions : []
    }
    data.messages.push(message)
    const evicted = prune(data, windowOf(chatId))
    atomicWrite(roamingFile(chatId), data)
    return { message, evicted }
  }

  /** 导入用：整段覆盖漫游，seq 保留原值（新号从 max+1 继续）。 */
  function putRoaming(chatId, messages) {
    const list = []
    for (const m of messages) {
      const seq = Number(m?.seq)
      if (!Number.isInteger(seq) || seq <= 0) continue
      const role = m?.role === 'system' || m?.role === 'agent' ? m.role : 'user'
      list.push({
        chatId,
        seq,
        role,
        text: String(m?.text ?? ''),
        at: Number.isFinite(Number(m?.at)) ? Number(m.at) : Date.now(),
        attachments: Array.isArray(m?.attachments) ? m.attachments : [],
      })
    }
    list.sort((a, b) => a.seq - b.seq)
    const data = { lastSeq: list.length ? list[list.length - 1].seq : 0, messages: list }
    roamingCache.set(chatId, data)
    atomicWrite(roamingFile(chatId), data)
    return list.length
  }

  function messagesSince(chatId, sinceSeq) {
    return roamingOf(chatId).messages.filter((m) => m.seq > sinceSeq)
  }

  function lastSeq(chatId) {
    return roamingOf(chatId).lastSeq
  }

  // ── 游标（未读/已读位置）──────────────────────────────

  function setCursor(accountId, chatId, seq) {
    state.cursors[`${accountId}:${chatId}`] = { accountId, chatId, seq, at: Date.now() }
    saveAccounts()
  }

  function cursorsOf(accountId) {
    const out = {}
    for (const c of Object.values(state.cursors)) {
      if (c.accountId !== accountId) continue
      // 群游标用 accountId:groupId 作键；私聊沿用 chatId（老客户端读法不变）
      out[isGroupId(c.chatId) ? `${accountId}:${c.chatId}` : c.chatId] = c.seq
    }
    return out
  }

  function cursorOf(accountId, chatId) {
    return state.cursors[`${accountId}:${chatId}`]?.seq ?? 0
  }

  return {
    get rev() {
      return state.rev
    },
    getAccount,
    createAccount,
    updateProfile,
    syncAccountMemberNames,
    setBridgeName,
    deleteAccount,
    verifyPassword,
    addToken,
    findToken,
    revokeToken,
    listAccounts,
    setBanned,
    createContact,
    bindContact,
    setContactAvatar,
    detachContact,
    deleteContact,
    contactByChatId,
    contactsOfAccount,
    isGroupId,
    createGroup,
    getGroup,
    liveGroup,
    groupsOf,
    isGroupMember,
    isChatMember,
    updateGroupMembers,
    addGroupAccountMember,
    removeGroupMember,
    leaveGroup,
    deleteGroup,
    setGroupProfile,
    setGroupRules,
    appendMessage,
    putRoaming,
    messagesSince,
    lastSeq,
    setCursor,
    cursorsOf,
    cursorOf,
  }
}
