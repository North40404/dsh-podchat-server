// 群聊核心（P4.1）：建群 / 成员 / 群消息路由 / 独立漫游 / 推送 / 同步。
//
// 和 smoke.test.js 用同一套启动方式与假 SSE；这里不重复测私聊，只测群带来的新行为。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-groups-'))
}

async function startRelay(dataDir, overrides = {}) {
  const config = {
    serverName: 'test',
    port: 0,
    host: '127.0.0.1',
    dataDir,
    adminKey: 'admin-test-key',
    allowRegistration: true,
    serverPassword: null,
    registrationPerIpPerDay: 100,
    loginPerIpPerMinute: 100,
    fileMaxBytes: 100 * 1024 * 1024,
    fileBufferBytes: 10 * 1024 * 1024,
    fileBufferTtlMs: 60 * 60 * 1000,
    roaming: { days: 7, messages: 500 },
    groupRoaming: { days: 7, messages: 500 },
    ...overrides,
  }
  const relay = createRelay({ config })
  const port = await relay.listen()
  return { relay, base: `http://127.0.0.1:${port}`, dir: dataDir }
}

async function post(base, p, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}

async function get(base, p, token) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { headers })
  return { status: res.status, body: await res.json() }
}

async function del(base, p, token) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { method: 'DELETE', headers })
  return { status: res.status, body: await res.json() }
}

async function upload(base, body, { token, name, scope } = {}) {
  const headers = { 'Content-Type': 'application/octet-stream' }
  if (token) headers.Authorization = `Bearer ${token}`
  if (name !== undefined) headers['x-file-name'] = encodeURIComponent(name)
  if (scope !== undefined) headers['x-file-scope'] = String(scope)
  const res = await fetch(base + '/upload', { method: 'POST', headers, body })
  return { status: res.status, body: await res.json() }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class Sse {
  constructor(response) {
    this.reader = response.body.getReader()
    this.decoder = new TextDecoder()
    this.buffer = ''
    this.queue = []
    this.waiters = []
    this.done = false
    this._pump()
  }

  async _pump() {
    try {
      while (true) {
        const { value, done } = await this.reader.read()
        if (done) break
        this.buffer += this.decoder.decode(value, { stream: true })
        let idx
        while ((idx = this.buffer.indexOf('\n\n')) >= 0) {
          const block = this.buffer.slice(0, idx)
          this.buffer = this.buffer.slice(idx + 2)
          for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (!payload) continue
            try {
              this._push(JSON.parse(payload))
            } catch {}
          }
        }
      }
    } catch {}
    this.done = true
    this._push(null)
  }

  _push(item) {
    const waiter = this.waiters.shift()
    if (waiter) waiter(item)
    else this.queue.push(item)
  }

  async next(timeout = 3000) {
    if (this.queue.length) return this.queue.shift()
    if (this.done) return null
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSE 超时')), timeout)
      this.waiters.push((item) => {
        clearTimeout(timer)
        resolve(item)
      })
    })
  }

  async close() {
    try {
      await this.reader.cancel()
    } catch {}
  }
}

async function openSse(base, token) {
  const res = await fetch(base + '/events', { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(res.status, 200)
  const sse = new Sse(res)
  await nextKind(sse, 'welcome')
  return sse
}

/** 跳过 state 等无关帧，等到指定 kind（超时抛错）。 */
async function nextKind(sse, kind, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (true) {
    const left = Math.max(1, deadline - Date.now())
    const frame = await sse.next(left)
    if (!frame) return null
    if (frame.kind === kind) return frame
  }
}

/** 建一个账号 + 若干联系人（不接入）+ 一个桥接，返回发群消息需要的上下文。 */
async function makeOwner(base, { nickname = '北方', chats = 3 } = {}) {
  const reg = await post(base, '/register', { nickname, password: '12345678' })
  assert.equal(reg.status, 200)
  const { accountId, token: appToken } = reg.body
  const chatIds = []
  for (let i = 0; i < chats; i += 1) {
    const made = await post(base, `/accounts/${accountId}/contacts`, { label: `${nickname}的助手${i + 1}` }, appToken)
    assert.equal(made.status, 200)
    chatIds.push(made.body.chatId)
  }
  const br = await post(base, '/bridge/register', { name: '家里' }, appToken)
  assert.equal(br.status, 200)
  return { accountId, appToken, bridgeToken: br.body.token, chatIds, nickname }
}

async function makeGroup(base, owner, { name = '三个臭皮匠', members = owner.chatIds } = {}) {
  const res = await post(base, `/accounts/${owner.accountId}/groups`, { name, members }, owner.appToken)
  assert.equal(res.status, 200)
  return res.body.groupId
}

// ── 建群 / 列表 ─────────────────────────────────────────

test('建群：g20000001 起号、群主自动入群、默认规则、/sync 带 groups', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 2 })
    const res = await post(
      base,
      `/accounts/${owner.accountId}/groups`,
      { name: '三个臭皮匠', members: owner.chatIds },
      owner.appToken,
    )
    assert.equal(res.status, 200)
    assert.equal(res.body.groupId, 'g20000001') // 群号号段 20000000 起

    const group = res.body.group
    assert.equal(group.name, '三个臭皮匠')
    assert.equal(group.ownerAccountId, owner.accountId)
    assert.equal(group.members.length, 3) // 1 个 account + 2 个 chat
    assert.deepEqual(group.members[0], { type: 'account', accountId: owner.accountId, name: '北方' })
    assert.deepEqual(group.members[1], { type: 'chat', chatId: owner.chatIds[0], name: '北方的助手1' })
    // 默认规则原样带走：触发策略、例外、限额
    assert.deepEqual(group.rules, {
      trigger: 'mention-only',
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
    })
    assert.equal(group.unread, 0)
    assert.equal(group.lastSeq, 0)

    const list = await get(base, `/accounts/${owner.accountId}/groups`, owner.appToken)
    assert.equal(list.status, 200)
    assert.equal(list.body.groups.length, 1)
    assert.equal(list.body.groups[0].groupId, res.body.groupId)

    // /sync 的 groups 只要这 7 个字段（不把 ownerAccountId/createdAt 塞给客户端）
    const sync = await get(base, '/sync', owner.appToken)
    const syncGroup = sync.body.doc.groups[0]
    assert.deepEqual(
      Object.keys(syncGroup).sort(),
      ['avatar', 'groupId', 'lastSeq', 'members', 'name', 'rules', 'unread'],
    )
    assert.equal(syncGroup.groupId, res.body.groupId)
    assert.equal(syncGroup.members.length, 3)
    // 一个账号一个桥接，私聊联系人仍在同一份文档里
    assert.equal(sync.body.doc.contacts.length, 2)
  } finally {
    await relay.close()
  }
})

test('建群校验：群名 1–40 字，成员必须是自己的未删 chatId', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 1 })
    const other = await makeOwner(base, { nickname: '南方', chats: 1 })
    const url = `/accounts/${owner.accountId}/groups`

    assert.equal((await post(base, url, { name: '', members: [] }, owner.appToken)).status, 400)
    assert.equal((await post(base, url, { name: '群'.repeat(41), members: [] }, owner.appToken)).body.code, 'invalid_group_name')
    assert.equal((await post(base, url, { members: [] }, owner.appToken)).body.code, 'invalid_group_name')

    // 别人的 chatId / 不存在的号
    const foreign = await post(base, url, { name: '群', members: [other.chatIds[0]] }, owner.appToken)
    assert.equal(foreign.status, 400)
    assert.equal(foreign.body.code, 'invalid_member')
    assert.equal(
      (await post(base, url, { name: '群', members: ['99999999'] }, owner.appToken)).body.code,
      'invalid_member',
    )

    // 已删除的联系人不能进群
    const doomed = await post(base, `/accounts/${owner.accountId}/contacts`, { label: '要删的' }, owner.appToken)
    await del(base, `/accounts/${owner.accountId}/contacts/${doomed.body.chatId}`, owner.appToken)
    assert.equal(
      (await post(base, url, { name: '群', members: [doomed.body.chatId] }, owner.appToken)).body.code,
      'invalid_member',
    )

    // 建群可以不拉 agent：只有群主一个 account 成员
    const empty = await post(base, url, { name: '空群', members: [] }, owner.appToken)
    assert.equal(empty.status, 200)
    assert.equal(empty.body.group.members.length, 1)

    // 不是你的账号路径 → 403
    const denied = await post(base, `/accounts/${other.accountId}/groups`, { name: '群' }, owner.appToken)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'forbidden_owner')
  } finally {
    await relay.close()
  }
})

test('成员上限：5 个 chatId + 1 个 account，重复成员忽略', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 6 })
    const url = `/accounts/${owner.accountId}/groups`

    const tooMany = await post(base, url, { name: '太挤了', members: owner.chatIds }, owner.appToken)
    assert.equal(tooMany.status, 400)
    assert.equal(tooMany.body.code, 'too_many_members')

    const five = await post(base, url, { name: '正好', members: owner.chatIds.slice(0, 5) }, owner.appToken)
    assert.equal(five.status, 200)
    assert.equal(five.body.group.members.length, 6)

    const overflow = await post(
      base,
      `/accounts/${owner.accountId}/groups/${five.body.groupId}/members`,
      { members: [owner.chatIds[5]] },
      owner.appToken,
    )
    assert.equal(overflow.status, 400)
    assert.equal(overflow.body.code, 'too_many_members')

    // 同一个 chatId 传三遍：只算一个成员，不占三个名额
    const dup = await post(base, url, { name: '重复', members: [owner.chatIds[0], owner.chatIds[0], owner.chatIds[0]] }, owner.appToken)
    assert.equal(dup.status, 200)
    assert.equal(dup.body.group.members.length, 2)
  } finally {
    await relay.close()
  }
})

// ── 成员管理 ───────────────────────────────────────────

test('加成员 / 踢人：重复忽略、踢不存在的 404、owner 不能踢自己', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 3 })
    const groupId = await makeGroup(base, owner, { members: [owner.chatIds[0]] })

    const added = await post(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/members`,
      { members: [owner.chatIds[1], owner.chatIds[1]] },
      owner.appToken,
    )
    assert.equal(added.status, 200)
    assert.deepEqual(added.body.added, [owner.chatIds[1]])
    assert.equal(added.body.group.members.length, 3)

    // 再加一次：added 为空，成员数不变（幂等）
    const again = await post(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/members`,
      { members: [owner.chatIds[1]] },
      owner.appToken,
    )
    assert.equal(again.status, 200)
    assert.deepEqual(again.body.added, [])
    assert.equal(again.body.group.members.length, 3)

    const kicked = await del(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/members/${owner.chatIds[1]}`,
      owner.appToken,
    )
    assert.equal(kicked.status, 200)
    assert.equal(kicked.body.group.members.length, 2)

    // 再踢一次：这人已经不在群里
    const twice = await del(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/members/${owner.chatIds[1]}`,
      owner.appToken,
    )
    assert.equal(twice.status, 404)
    assert.equal(twice.body.code, 'not_member')

    const self = await del(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/members/${owner.accountId}`,
      owner.appToken,
    )
    assert.equal(self.status, 403)
    assert.equal(self.body.code, 'cannot_remove_owner')
  } finally {
    await relay.close()
  }
})

test('权限：非群主改成员 403，桥接不能改成员，非成员读不到群', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 2 })
    const stranger = await makeOwner(base, { nickname: '南方', chats: 1 })
    const groupId = await makeGroup(base, owner)

    // 非成员（群主之外没有 account 成员）不能加人
    const byStranger = await post(
      base,
      `/accounts/${stranger.accountId}/groups/${groupId}/members`,
      { members: [stranger.chatIds[0]] },
      stranger.appToken,
    )
    assert.equal(byStranger.status, 403)
    assert.equal(byStranger.body.code, 'forbidden_owner')

    // agent 不能改成员：桥接 token 一票否决
    const byBridge = await post(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/members`,
      { members: [owner.chatIds[1]] },
      owner.bridgeToken,
    )
    assert.equal(byBridge.status, 403)
    assert.equal(byBridge.body.code, 'forbidden_role')

    // 非成员看不到群，也删不掉
    const strangerSync = await get(base, '/sync', stranger.appToken)
    assert.deepEqual(strangerSync.body.doc.groups, [])
    const strangerDel = await del(base, `/accounts/${owner.accountId}/groups/${groupId}`, stranger.appToken)
    assert.equal(strangerDel.status, 403)
    assert.equal(strangerDel.body.code, 'forbidden_owner')

    // 群主自己能看到
    const ownerSync = await get(base, '/sync', owner.appToken)
    assert.equal(ownerSync.body.doc.groups.length, 1)
  } finally {
    await relay.close()
  }
})

// ── 群消息 ─────────────────────────────────────────────

test('非成员发群消息 403 not_member；不存在的群 404', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 1 })
    const stranger = await makeOwner(base, { nickname: '南方', chats: 1 })
    const groupId = await makeGroup(base, owner)

    const byApp = await post(base, '/send', { kind: 'msg', chatId: groupId, text: 'hi' }, stranger.appToken)
    assert.equal(byApp.status, 403)
    assert.equal(byApp.body.code, 'not_member')

    // 桥接也不能拿自己账号的 chatId 混进别人的群
    const byBridge = await post(
      base,
      '/send',
      { kind: 'msg', chatId: groupId, senderChatId: stranger.chatIds[0], text: 'hi' },
      stranger.bridgeToken,
    )
    assert.equal(byBridge.status, 403)
    assert.equal(byBridge.body.code, 'not_member')

    const missing = await post(base, '/send', { kind: 'msg', chatId: 'g99999999', text: 'x' }, owner.appToken)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'group_not_found')
  } finally {
    await relay.close()
  }
})

test('桥接用 senderChatId 发群消息；缺 senderChatId 400，不在群里 403', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 3 })
    const groupId = await makeGroup(base, owner, { members: [owner.chatIds[0]] })

    const app = await openSse(base, owner.appToken)
    const bridge = await openSse(base, owner.bridgeToken)

    const sent = await post(
      base,
      '/send',
      { kind: 'msg', chatId: groupId, senderChatId: owner.chatIds[0], text: '我先说' },
      owner.bridgeToken,
    )
    assert.equal(sent.status, 200)
    assert.equal(sent.body.chatId, groupId)

    const atApp = await nextKind(app, 'msg')
    assert.equal(atApp.message.kind, 'group')
    assert.equal(atApp.message.role, 'agent')
    assert.deepEqual(atApp.message.sender, {
      type: 'agent',
      id: owner.chatIds[0],
      name: '北方的助手1',
    })
    assert.deepEqual(atApp.message.mentions, [])
    assert.equal(atApp.message.chatId, groupId)
    assert.equal(atApp.message.seq, sent.body.seq)

    // 没告诉中继是谁说的：宁可 400，也不编一个 sender
    const missing = await post(
      base,
      '/send',
      { kind: 'msg', chatId: groupId, text: '忘了署名' },
      owner.bridgeToken,
    )
    assert.equal(missing.status, 400)
    assert.equal(missing.body.code, 'missing_sender')

    // chatId 在账号下，但不在群里
    const notMember = await post(
      base,
      '/send',
      { kind: 'msg', chatId: groupId, senderChatId: owner.chatIds[1], text: 'x' },
      owner.bridgeToken,
    )
    assert.equal(notMember.status, 403)
    assert.equal(notMember.body.code, 'not_member')

    // 桥接也会收到同账号其它 agent 的回显（同群互唤醒需要），先消费掉这条
    const echo = await nextKind(bridge, 'msg')
    assert.equal(echo.message.sender.type, 'agent')

    // 桥接收到群里别人（app）的消息
    await post(base, '/send', { kind: 'msg', chatId: groupId, text: '人说的' }, owner.appToken)
    const atBridge = await nextKind(bridge, 'msg')
    assert.equal(atBridge.message.sender.type, 'account')

    await app.close()
    await bridge.close()
  } finally {
    await relay.close()
  }
})

test('群消息推给两个账号的 app 设备；不推给非成员，发送方不回推', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const a = await makeOwner(base, { nickname: '北方', chats: 1 })
    const b = await makeOwner(base, { nickname: '南方', chats: 1 })
    const groupId = await makeGroup(base, a)

    // v1 没有跨账号邀请接口；用 store 底座把 B 变成 account 成员（P4.4 的入口）
    const withB = relay.store.addGroupAccountMember(groupId, { accountId: b.accountId, name: '南方' })
    assert.ok(withB)
    assert.equal(withB.members.length, 3)

    const aApp = await openSse(base, a.appToken)
    const aBridge = await openSse(base, a.bridgeToken)
    const bApp = await openSse(base, b.appToken)
    const bBridge = await openSse(base, b.bridgeToken) // B 没有 chat 成员，不该收到

    const sent = await post(base, '/send', { kind: 'msg', chatId: groupId, text: '大家好' }, a.appToken)
    assert.equal(sent.status, 200)

    // ① 另一个 account 成员的 app 设备收到
    const atB = await nextKind(bApp, 'msg')
    assert.equal(atB.message.text, '大家好')
    assert.deepEqual(atB.message.sender, { type: 'account', id: a.accountId, name: '北方' })

    // ② chat 成员所属账号的桥接收到
    const atBridge = await nextKind(aBridge, 'msg')
    assert.equal(atBridge.message.seq, sent.body.seq)

    // B 也能发，A 的 app 与桥接都收到
    const reply = await post(base, '/send', { kind: 'msg', chatId: groupId, text: '收到' }, b.appToken)
    assert.equal(reply.status, 200)
    const atA = await nextKind(aApp, 'msg')
    assert.equal(atA.message.text, '收到')
    assert.deepEqual(atA.message.sender, { type: 'account', id: b.accountId, name: '南方' })
    const bridgeAgain = await nextKind(aBridge, 'msg')
    assert.equal(bridgeAgain.message.text, '收到')

    // 否定断言放在最后：next(300) 超时后 fixture 的 waiter 还排在队列里，
    // 之后再等同一连接会被它吞掉一帧（smoke 的 Sse 就这样），所以不许混着用。
    // 发送方自己的 app 不回推（本地已渲染）
    assert.equal(await aApp.next(300).catch(() => null), null)
    // B 自己的 app 不回推
    assert.equal(await bApp.next(300).catch(() => null), null)
    // B 的桥接不属于任何 chat 成员 → 一帧都没有
    assert.equal(await bBridge.next(300).catch(() => null), null)

    await aApp.close()
    await aBridge.close()
    await bApp.close()
    await bBridge.close()
  } finally {
    await relay.close()
  }
})

test('mentions：去重、只留成员 id，正文 @ 不参与解析', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await makeOwner(base, { chats: 2 })
    const groupId = await makeGroup(base, owner, { members: [owner.chatIds[0]] })

    const sent = await post(
      base,
      '/send',
      {
        kind: 'msg',
        chatId: groupId,
        text: '@助手1 帮我看下这段', // 正文里的 @ 只是显示，中继不解析
        mentions: [owner.chatIds[0], owner.chatIds[0], owner.accountId, '99999999', '  ', null],
      },
      owner.appToken,
    )
    assert.equal(sent.status, 200)

    const roaming = JSON.parse(fs.readFileSync(path.join(dir, 'roaming', `${groupId}.json`), 'utf8'))
    const message = roaming.messages[0]
    assert.deepEqual(message.mentions, [owner.chatIds[0], owner.accountId]) // 去重 + 只留成员
    assert.equal(message.kind, 'group')
    assert.equal(message.text, '@助手1 帮我看下这段')
  } finally {
    await relay.close()
  }
})

// ── 保留期与附件 ───────────────────────────────────────

test('群漫游独立裁剪：groupRoaming 2 条，私聊不受影响', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, {
    roaming: { days: 7, messages: 500 },
    groupRoaming: { days: 7, messages: 2 },
  })
  try {
    const owner = await makeOwner(base, { chats: 1 })
    const chatId = owner.chatIds[0]

    // 私聊先接上（没接入不能发私聊）
    const bind = await post(base, `/accounts/${owner.accountId}/contacts/${chatId}/bind`, {}, owner.bridgeToken)
    assert.equal(bind.status, 200)
    assert.equal((await post(base, '/send', { kind: 'msg', chatId, text: '私聊留 500 条' }, owner.appToken)).status, 200)

    const groupId = await makeGroup(base, owner, { members: [chatId] })
    for (let i = 1; i <= 3; i += 1) {
      const r = await post(base, '/send', { kind: 'msg', chatId: groupId, text: `g${i}` }, owner.appToken)
      assert.equal(r.status, 200)
      assert.equal(r.body.seq, i)
    }

    const groupRoaming = JSON.parse(fs.readFileSync(path.join(dir, 'roaming', `${groupId}.json`), 'utf8'))
    assert.equal(groupRoaming.lastSeq, 3) // seq 不回收
    assert.deepEqual(groupRoaming.messages.map((m) => m.text), ['g2', 'g3']) // 只留 2 条

    const privateRoaming = JSON.parse(fs.readFileSync(path.join(dir, 'roaming', `${chatId}.json`), 'utf8'))
    assert.equal(privateRoaming.messages.length, 1) // 私聊窗口没被群参数影响
  } finally {
    await relay.close()
  }
})

test('群附件跟着群消息挤掉；上传时 x-file-scope 存进 files.json', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, {
    groupRoaming: { days: 7, messages: 2 },
  })
  try {
    const owner = await makeOwner(base, { chats: 1 })
    const groupId = await makeGroup(base, owner)
    const ids = []

    for (let i = 1; i <= 3; i += 1) {
      const up = await upload(base, Buffer.from(`file-${i}`), {
        token: owner.appToken,
        name: `f${i}.txt`,
        scope: `group:${groupId}`,
      })
      assert.equal(up.status, 200)
      assert.equal(up.body.scope, `group:${groupId}`)
      ids.push(up.body.id)
      const sent = await post(
        base,
        '/send',
        { kind: 'msg', chatId: groupId, text: `g${i}`, attachments: [up.body.id] },
        owner.appToken,
      )
      assert.equal(sent.status, 200)
    }

    // 第 1 条被挤掉 → 它的附件也删了；第 3 条的还在
    const first = await fetch(`${base}/files/${ids[0]}?token=${encodeURIComponent(owner.appToken)}`)
    assert.equal(first.status, 404)
    const third = await fetch(`${base}/files/${ids[2]}?token=${encodeURIComponent(owner.appToken)}`)
    assert.equal(third.status, 200)
    assert.equal(Buffer.from(await third.arrayBuffer()).toString('utf8'), 'file-3')

    const rows = JSON.parse(fs.readFileSync(path.join(dir, 'files.json'), 'utf8'))
    assert.equal(rows.length, 2)
    for (const row of rows) assert.equal(row.scope, `group:${groupId}`)
  } finally {
    await relay.close()
  }
})

// ── 退群 / 解散 / 同步 ─────────────────────────────────

test('退群：群主退群 = 解散（软删），之后不列、不发、再删 404', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 1 })
    const groupId = await makeGroup(base, owner)

    const left = await post(base, `/accounts/${owner.accountId}/groups/${groupId}/leave`, {}, owner.appToken)
    assert.equal(left.status, 200)
    assert.equal(left.body.ownerLeft, true)
    assert.equal(left.body.deleted, true)

    const list = await get(base, `/accounts/${owner.accountId}/groups`, owner.appToken)
    assert.deepEqual(list.body.groups, [])
    const sync = await get(base, '/sync', owner.appToken)
    assert.deepEqual(sync.body.doc.groups, [])

    const send = await post(base, '/send', { kind: 'msg', chatId: groupId, text: '还在吗' }, owner.appToken)
    assert.equal(send.status, 404)
    assert.equal(send.body.code, 'group_not_found')

    const again = await del(base, `/accounts/${owner.accountId}/groups/${groupId}`, owner.appToken)
    assert.equal(again.status, 404)
    assert.equal(again.body.code, 'group_not_found')
  } finally {
    await relay.close()
  }
})

test('解散：只有群主能删（软删），重复解散 404', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 1 })
    const stranger = await makeOwner(base, { nickname: '南方', chats: 1 })
    const groupId = await makeGroup(base, owner)

    // 不是成员的人哪怕路径填自己的账号也不行
    const byStranger = await del(base, `/accounts/${stranger.accountId}/groups/${groupId}`, stranger.appToken)
    assert.equal(byStranger.status, 403)
    assert.equal(byStranger.body.code, 'forbidden_owner')

    const ok = await del(base, `/accounts/${owner.accountId}/groups/${groupId}`, owner.appToken)
    assert.equal(ok.status, 200)
    assert.equal(ok.body.groupId, groupId)

    const twice = await del(base, `/accounts/${owner.accountId}/groups/${groupId}`, owner.appToken)
    assert.equal(twice.status, 404)
    assert.equal(twice.body.code, 'group_not_found')
  } finally {
    await relay.close()
  }
})

test('/sync 的群游标用 accountId:groupId；群消息可 /ack 已读', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeOwner(base, { chats: 1 })
    const stranger = await makeOwner(base, { nickname: '南方', chats: 1 })
    const groupId = await makeGroup(base, owner)

    assert.equal((await post(base, '/send', { kind: 'msg', chatId: groupId, text: '一' }, owner.appToken)).status, 200)
    assert.equal((await post(base, '/send', { kind: 'msg', chatId: groupId, text: '二' }, owner.appToken)).status, 200)

    let sync = await get(base, '/sync', owner.appToken)
    assert.equal(sync.body.doc.groups[0].unread, 2)
    assert.equal(sync.body.doc.groups[0].lastSeq, 2)
    assert.equal(sync.body.doc.cursors[groupId] ?? 0, 0)

    const ack = await post(base, '/ack', { chatId: groupId, seq: 2 }, owner.appToken)
    assert.equal(ack.status, 200)

    sync = await get(base, '/sync', owner.appToken)
    assert.equal(sync.body.doc.cursors[`${owner.accountId}:${groupId}`], 2)
    assert.equal(sync.body.doc.groups[0].unread, 0)

    // 非成员不能给自己的游标写群位置
    const denied = await post(base, '/ack', { chatId: groupId, seq: 2 }, stranger.appToken)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'not_member')
  } finally {
    await relay.close()
  }
})

test('重启后群、成员、群漫游都在，seq 接着走', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const owner = await makeOwner(first.base, { chats: 2 })
  const groupId = await makeGroup(first.base, owner)
  await post(first.base, '/send', { kind: 'msg', chatId: groupId, text: '重启前' }, owner.appToken)
  await first.relay.close()

  const second = await startRelay(dir)
  try {
    const login = await post(second.base, '/login', { accountId: owner.accountId, password: '12345678' })
    assert.equal(login.status, 200)
    const appToken = login.body.token

    const sync = await get(second.base, '/sync', appToken)
    assert.equal(sync.body.doc.groups.length, 1)
    const group = sync.body.doc.groups[0]
    assert.equal(group.groupId, groupId)
    assert.equal(group.members.length, 3)
    assert.equal(group.rules.trigger, 'mention-only')
    assert.equal(group.lastSeq, 1)

    // 群号、成员、漫游都持久化了：重启后接着发，seq 从 2 开始
    const sent = await post(second.base, '/send', { kind: 'msg', chatId: groupId, text: '重启后' }, appToken)
    assert.equal(sent.status, 200)
    assert.equal(sent.body.seq, 2)

    // 漫游补发也认群号
    const resumed = await fetch(
      `${second.base}/events?since=${encodeURIComponent(`${groupId}:0`)}`,
      { headers: { Authorization: `Bearer ${appToken}` } },
    )
    const sse = new Sse(resumed)
    await nextKind(sse, 'welcome')
    const m1 = await nextKind(sse, 'msg')
    const m2 = await nextKind(sse, 'msg')
    assert.equal(m1.message.text, '重启前')
    assert.equal(m2.message.text, '重启后')
    await sse.close()
    await sleep(10)
  } finally {
    await second.relay.close()
  }
})
