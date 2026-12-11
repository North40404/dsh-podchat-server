import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-'))
}

async function startRelay(dataDir, overrides = {}, relayOptions = {}) {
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
    ...overrides,
  }
  const relay = createRelay({ config, ...relayOptions })
  const port = await relay.listen()
  return { relay, base: `http://127.0.0.1:${port}` }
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

/** 上传：body 是裸字节，文件名走 x-file-name（URL 编码）。name 不传就不带这个头。 */
async function upload(base, body, { token, name } = {}) {
  const headers = { 'Content-Type': 'application/octet-stream' }
  if (token) headers.Authorization = `Bearer ${token}`
  if (name !== undefined) headers['x-file-name'] = encodeURIComponent(name)
  const res = await fetch(base + '/upload', { method: 'POST', headers, body })
  return { status: res.status, body: await res.json(), headers: res.headers }
}

async function download(base, id, token) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  return readFileResponse(await fetch(`${base}/files/${id}`, { headers }))
}

async function downloadByQuery(base, id, token) {
  return readFileResponse(await fetch(`${base}/files/${id}?token=${encodeURIComponent(token)}`))
}

async function readFileResponse(res) {
  if (res.status === 200) return { status: 200, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) }
  return { status: res.status, headers: res.headers, body: await res.json() }
}

/** files.json 里的元数据数组（没建过文件时返回空数组） */
function fileRows(dir) {
  const file = path.join(dir, 'files.json')
  if (!fs.existsSync(file)) return []
  return JSON.parse(fs.readFileSync(file, 'utf8'))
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
  return new Sse(res)
}

/** 注册账号 → 创建联系人 → 注册桥接 → 接入；返回一个能直接收发的上下文 */
async function setup(base, { label = '记忆库' } = {}) {
  const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
  assert.equal(reg.status, 200)
  const { accountId, token: appToken } = reg.body

  const contact = await post(base, `/accounts/${accountId}/contacts`, { label }, appToken)
  assert.equal(contact.status, 200)
  assert.ok(contact.body.chatId)

  const br = await post(base, '/bridge/register', { name: '家里' }, appToken)
  assert.equal(br.status, 200)
  const { token: bridgeToken } = br.body

  const bind = await post(
    base,
    `/accounts/${accountId}/contacts/${contact.body.chatId}/bind`,
    { label },
    bridgeToken,
  )
  assert.equal(bind.status, 200)
  assert.equal(bind.body.attached, true)

  return { accountId, appToken, bridgeToken, chatId: contact.body.chatId }
}

test('GET /info 不鉴权', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const r = await get(base, '/info')
    assert.equal(r.status, 200)
    // 协议 3：新增账号网盘、删除云端群文件接口
    assert.equal(r.body.protocol, 3)
    assert.equal(r.body.name, 'test')
    assert.equal(r.body.registrationOpen, true)
  } finally {
    await relay.close()
  }
})

test('注册返回 accountId 与昵称；登录必须用 accountId', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
    assert.equal(reg.status, 200)
    assert.match(reg.body.accountId, /^u\d+$/)
    assert.equal(reg.body.nickname, '记忆库')
    assert.ok(reg.body.token)

    const login = await post(base, '/login', { accountId: reg.body.accountId, password: '12345678' })
    assert.equal(login.status, 200)
    assert.equal(login.body.accountId, reg.body.accountId)
    assert.equal(login.body.nickname, '记忆库')

    // 昵称不是凭据：拿昵称当 accountId 登录 → 找不到
    const byNick = await post(base, '/login', { accountId: '记忆库', password: '12345678' })
    assert.equal(byNick.status, 401)
    assert.equal(byNick.body.code, 'invalid_credentials')

    // 旧字段 username 也不再是登录凭据
    const byUsername = await post(base, '/login', { username: '记忆库', password: '12345678' })
    assert.equal(byUsername.status, 401)

    const bad = await post(base, '/login', { accountId: reg.body.accountId, password: 'wrong-pass' })
    assert.equal(bad.status, 401)
    assert.equal(bad.body.code, 'invalid_credentials')

    // 账号不存在与密码错给同一个 401，不泄露账号是否存在
    const noSuch = await post(base, '/login', { accountId: 'u999', password: '12345678' })
    assert.equal(noSuch.status, 401)
    assert.equal(noSuch.body.code, 'invalid_credentials')
    assert.equal(noSuch.body.message, bad.body.message)

    // 昵称空 / 密码太短都拦下
    assert.equal((await post(base, '/register', { nickname: '  ', password: '12345678' })).body.code, 'invalid_nickname')
    assert.equal((await post(base, '/register', { nickname: '短密码', password: '123' })).body.code, 'invalid_password')
  } finally {
    await relay.close()
  }
})

test('昵称可重复：两个账号能同名，各用 accountId 登录', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const a = await post(base, '/register', { nickname: '同名', password: '12345678' })
    const b = await post(base, '/register', { nickname: '同名', password: '12345678' })
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.notEqual(a.body.accountId, b.body.accountId)

    const la = await post(base, '/login', { accountId: a.body.accountId, password: '12345678' })
    const lb = await post(base, '/login', { accountId: b.body.accountId, password: '12345678' })
    assert.equal(la.body.accountId, a.body.accountId)
    assert.equal(lb.body.accountId, b.body.accountId)
    assert.equal(la.body.nickname, '同名')

    // /sync 也带上昵称，app 不用另查接口
    const sync = await get(base, '/sync', la.body.token)
    assert.equal(sync.body.doc.nickname, '同名')
  } finally {
    await relay.close()
  }
})

test('桥接注册需要账号 token；同一账号重复调用是幂等的', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const noAuth = await post(base, '/bridge/register', { name: 'x' })
    assert.equal(noAuth.status, 401)

    const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
    const first = await post(base, '/bridge/register', { name: '家里' }, reg.body.token)
    assert.equal(first.status, 200)
    assert.ok(first.body.token)
    assert.equal('serverId' in first.body, false)

    // 调两次都成功：只刷新 token，不新建身份，也不吊销旧 token
    const second = await post(base, '/bridge/register', { name: '家里' }, reg.body.token)
    assert.equal(second.status, 200)
    assert.ok(second.body.token)

    const made = await post(base, `/accounts/${reg.body.accountId}/contacts`, {}, reg.body.token)
    await post(base, `/accounts/${reg.body.accountId}/contacts/${made.body.chatId}/bind`, {}, second.body.token)

    const sync = await get(base, '/sync', reg.body.token)
    assert.equal(sync.body.doc.bridges.length, 1)
    assert.equal(sync.body.doc.bridges[0].name, '家里')
    assert.equal(sync.body.doc.bridges[0].online, false) // 没有 SSE 连接
    assert.equal(sync.body.doc.contacts[0].attached, true)
    // 整个 sync 里不能有任何 serverId / servers / bindings
    for (const c of sync.body.doc.contacts) assert.equal('serverId' in c, false)
    assert.equal('serverId' in sync.body.doc, false)
    assert.equal('servers' in sync.body.doc, false)
    assert.equal('bindings' in sync.body.doc, false)

    // 旧 bridge token 还能继续用（重连不该被自己踢掉）
    const byOld = await post(base, `/accounts/${reg.body.accountId}/contacts`, {}, first.body.token)
    assert.equal(byOld.status, 200)

    // 桥接再注册一次（模拟重启）：attached 不回落，新 token 直接能发
    const third = await post(base, '/bridge/register', { name: '家里' }, reg.body.token)
    assert.equal(third.status, 200)
    const afterReconnect = await get(base, '/sync', reg.body.token)
    assert.equal(afterReconnect.body.doc.contacts[0].attached, true)
    const sent = await post(base, '/send', { kind: 'msg', chatId: made.body.chatId, text: '重连' }, third.body.token)
    assert.equal(sent.status, 200)

    // 另一个账号的桥接归它自己，互不影响
    const other = await post(base, '/register', { nickname: '别的', password: '12345678' })
    const otherBridge = await post(base, '/bridge/register', { name: '别的' }, other.body.token)
    assert.equal(otherBridge.status, 200)
    const otherSync = await get(base, '/sync', other.body.token)
    assert.equal(otherSync.body.doc.bridges.length, 1)
    assert.equal(otherSync.body.doc.bridges[0].name, '别的')
  } finally {
    await relay.close()
  }
})

test('app 能创建联系人：8 位号、初始未接入、可带 label', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
    const { accountId, token } = reg.body

    const made = await post(base, `/accounts/${accountId}/contacts`, { label: '二号机' }, token)
    assert.equal(made.status, 200)
    assert.equal(made.body.created, true)
    assert.match(made.body.chatId, /^\d{8}$/)

    const sync = await get(base, '/sync', token)
    assert.equal(sync.status, 200)
    assert.equal(sync.body.doc.contacts.length, 1)
    assert.equal(sync.body.doc.contacts[0].chatId, made.body.chatId)
    assert.equal(sync.body.doc.contacts[0].attached, false) // 未接入
    assert.equal(sync.body.doc.contacts[0].label, '二号机')
    assert.equal('sessionId' in sync.body.doc.contacts[0], false)
    assert.equal('bindings' in sync.body.doc, false)

    // 别人的账号不能替他建号
    const other = await post(base, '/register', { nickname: '别的', password: '12345678' })
    const denied = await post(base, `/accounts/${accountId}/contacts`, {}, other.body.token)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'forbidden_owner')
  } finally {
    await relay.close()
  }
})

test('创建不再幂等：每调用一次都是新号', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
    const { accountId, token } = reg.body

    const a = await post(base, `/accounts/${accountId}/contacts`, {}, token)
    const b = await post(base, `/accounts/${accountId}/contacts`, {}, token)
    assert.equal(a.body.created, true)
    assert.equal(b.body.created, true)
    assert.notEqual(a.body.chatId, b.body.chatId)
  } finally {
    await relay.close()
  }
})

test('创建时旧客户端传的 sessionId 被忽略：联系人仍是未接入', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
    const { accountId, token } = reg.body
    const r = await post(base, `/accounts/${accountId}/contacts`, { sessionId: 'sess-1' }, token)
    assert.equal(r.status, 200)

    const sync = await get(base, '/sync', token)
    assert.equal(sync.body.doc.contacts[0].chatId, r.body.chatId)
    assert.equal(sync.body.doc.contacts[0].attached, false)
    assert.equal('sessionId' in sync.body.doc.contacts[0], false)
  } finally {
    await relay.close()
  }
})

test('未接入的联系人不能发消息：409 not_attached', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
    const { accountId, token: appToken } = reg.body
    const br = await post(base, '/bridge/register', { name: '家里' }, appToken)
    const { token: bridgeToken } = br.body
    const made = await post(base, `/accounts/${accountId}/contacts`, {}, appToken)
    const chatId = made.body.chatId

    const byApp = await post(base, '/send', { kind: 'msg', chatId, text: 'hi' }, appToken)
    assert.equal(byApp.status, 409)
    assert.equal(byApp.body.code, 'not_attached')
    assert.match(byApp.body.message, /还没有接入桥接/)

    const byBridge = await post(base, '/send', { kind: 'msg', chatId, text: 'hi' }, bridgeToken)
    assert.equal(byBridge.status, 409)
    assert.equal(byBridge.body.code, 'not_attached')

    // 接入之后同一条路就走得通；接入只带 label，不带 sessionId
    const bind = await post(base, `/accounts/${accountId}/contacts/${chatId}/bind`, { label: '记忆库' }, bridgeToken)
    assert.equal(bind.status, 200)
    assert.equal(bind.body.attached, true)
    assert.equal('sessionId' in bind.body, false)
    const ok = await post(base, '/send', { kind: 'msg', chatId, text: 'hi' }, appToken)
    assert.equal(ok.status, 200)
  } finally {
    await relay.close()
  }
})

test('接入后能收发', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)
    const app = await openSse(base, ctx.appToken)
    const bridge = await openSse(base, ctx.bridgeToken)
    await app.next() // welcome
    await bridge.next()

    await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '在吗' }, ctx.appToken)
    const atBridge = await bridge.next()
    assert.equal(atBridge.message.text, '在吗')
    assert.equal(atBridge.message.role, 'user')

    // 发送方不会收到自己的回推（本地已渲染）

    await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '在的' }, ctx.bridgeToken)
    const atApp = await app.next()
    assert.equal(atApp.message.text, '在的')
    assert.equal(atApp.message.role, 'agent')

    await app.close()
    await bridge.close()
  } finally {
    await relay.close()
  }
})

test('app 不能接入：只有桥接能调 bind', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '记忆库', password: '12345678' })
    const { accountId, token } = reg.body
    const made = await post(base, `/accounts/${accountId}/contacts`, {}, token)

    const r = await post(base, `/accounts/${accountId}/contacts/${made.body.chatId}/bind`, {}, token)
    assert.equal(r.status, 403)
    assert.equal(r.body.code, 'forbidden_owner')
  } finally {
    await relay.close()
  }
})

test('接入：多个联系人各自 attached；再次 bind 只更新 label', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base) // 已接入，label=记忆库
    const fresh = await post(base, `/accounts/${ctx.accountId}/contacts`, {}, ctx.appToken)

    // 中继不知道会话，所以同账号两个号可以同时 attached（一个会话只接一个号由桥接本地保证）
    const rebind = await post(
      base,
      `/accounts/${ctx.accountId}/contacts/${fresh.body.chatId}/bind`,
      { label: '新名字' },
      ctx.bridgeToken,
    )
    assert.equal(rebind.status, 200)
    assert.equal(rebind.body.chatId, fresh.body.chatId)
    assert.equal(rebind.body.attached, true)

    // 不带 label 的重复接入不清空原 label
    const relabel = await post(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}/bind`, {}, ctx.bridgeToken)
    assert.equal(relabel.status, 200)

    const sync = await get(base, '/sync', ctx.appToken)
    const byChat = Object.fromEntries(sync.body.doc.contacts.map((c) => [c.chatId, c]))
    assert.equal(byChat[ctx.chatId].attached, true)
    assert.equal(byChat[ctx.chatId].label, '记忆库')
    assert.equal(byChat[fresh.body.chatId].attached, true)
    assert.equal(byChat[fresh.body.chatId].label, '新名字')

    const oldSend = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: 'x' }, ctx.appToken)
    assert.equal(oldSend.status, 200)
    const newSend = await post(base, '/send', { kind: 'msg', chatId: fresh.body.chatId, text: 'x' }, ctx.appToken)
    assert.equal(newSend.status, 200)
  } finally {
    await relay.close()
  }
})

test('接入：不存在的 chatId → 404；空 body 可接入；别人的联系人 403', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)

    const missing = await post(base, `/accounts/${ctx.accountId}/contacts/99999999/bind`, {}, ctx.bridgeToken)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'not_registered')

    // 接入不需要任何 body：会话在桥接本地
    const empty = await post(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}/bind`, {}, ctx.bridgeToken)
    assert.equal(empty.status, 200)
    assert.equal(empty.body.attached, true)

    // 别人的联系人同样按"不存在"处理
    const other = await post(base, '/register', { nickname: '别的', password: '12345678' })
    const otherBridge = await post(base, '/bridge/register', { name: '别的' }, other.body.token)
    const foreign = await post(
      base,
      `/accounts/${ctx.accountId}/contacts/${ctx.chatId}/bind`,
      { label: 'x' },
      otherBridge.body.token,
    )
    assert.equal(foreign.status, 403)
    assert.equal(foreign.body.code, 'forbidden_owner')
  } finally {
    await relay.close()
  }
})

test('删除联系人：软删后从 sync 消失、发消息 404、再删 404', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base) // 已接入的号
    const before = await get(base, '/sync', ctx.appToken)
    assert.equal(before.body.doc.contacts[0].attached, true)
    assert.equal(before.body.doc.contacts.length, 1)

    const del1 = await del(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}`, ctx.bridgeToken)
    assert.equal(del1.status, 200)
    assert.equal(del1.body.ok, true)
    assert.equal(del1.body.chatId, ctx.chatId)

    const after = await get(base, '/sync', ctx.appToken)
    assert.equal(after.body.doc.contacts.length, 0)

    // 已接入的号删掉后是"不存在"，不是 not_attached
    const send = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: 'x' }, ctx.appToken)
    assert.equal(send.status, 404)
    assert.equal(send.body.code, 'not_registered')

    // 第二次删：已删除等同于不存在 → 404（不做幂等 200）
    const del2 = await del(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}`, ctx.bridgeToken)
    assert.equal(del2.status, 404)
    assert.equal(del2.body.code, 'not_registered')

    // 未接入的号，app 也能删
    const fresh = await post(base, `/accounts/${ctx.accountId}/contacts`, {}, ctx.appToken)
    const delByApp = await del(base, `/accounts/${ctx.accountId}/contacts/${fresh.body.chatId}`, ctx.appToken)
    assert.equal(delByApp.status, 200)
    assert.equal(delByApp.body.chatId, fresh.body.chatId)
  } finally {
    await relay.close()
  }
})

test('删除联系人：别的账号 403，无 token 401，号还在', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)
    const other = await post(base, '/register', { nickname: '别的', password: '12345678' })

    const foreign = await del(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}`, other.body.token)
    assert.equal(foreign.status, 403)
    assert.equal(foreign.body.code, 'forbidden_owner')

    const noAuth = await del(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}`)
    assert.equal(noAuth.status, 401)

    const sync = await get(base, '/sync', ctx.appToken)
    assert.equal(sync.body.doc.contacts[0].attached, true)
    assert.equal(sync.body.doc.contacts.length, 1)
  } finally {
    await relay.close()
  }
})

test('app 与 bridge 双向收发', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)
    const app = await openSse(base, ctx.appToken)
    const bridge = await openSse(base, ctx.bridgeToken)

    const w1 = await app.next()
    assert.equal(w1.kind, 'welcome')
    assert.equal(w1.accountId, ctx.accountId)
    const w2 = await bridge.next()
    assert.equal(w2.kind, 'welcome')
    assert.equal(w2.role, 'bridge')
    assert.equal(w2.accountId, ctx.accountId)
    assert.equal('serverId' in w2, false)

    const send = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '晚上好', clientMsgId: 'c1' }, ctx.appToken)
    assert.equal(send.status, 200)
    assert.equal(send.body.seq, 1)

    const atBridge = await bridge.next()
    assert.equal(atBridge.kind, 'msg')
    assert.equal(atBridge.message.text, '晚上好')
    assert.equal(atBridge.message.role, 'user')

    // 发送方不会收到自己的回推（本地已渲染）

    await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '在的' }, ctx.bridgeToken)
    const atApp = await app.next()
    assert.equal(atApp.kind, 'msg')
    assert.equal(atApp.message.text, '在的')
    assert.equal(atApp.message.role, 'agent')
    assert.equal(atApp.message.seq, 2)

    // 同 clientMsgId 重发不应产生第二条
    const dup = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '晚上好', clientMsgId: 'c1' }, ctx.appToken)
    assert.equal(dup.body.duplicate, true)
    assert.equal(dup.body.seq, 1)

    await app.close()
    await bridge.close()
  } finally {
    await relay.close()
  }
})

test('两个账号互不干扰：A 的联系人 B 发不了、B 也收不到 A 的消息', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const a = await setup(base)
    const b = await setup(base)
    assert.notEqual(a.accountId, b.accountId)

    // B 的 app / 桥接都不能往 A 的联系人发
    const byApp = await post(base, '/send', { kind: 'msg', chatId: a.chatId, text: 'hi' }, b.appToken)
    assert.equal(byApp.status, 403)
    assert.equal(byApp.body.code, 'forbidden_owner')
    const byBridge = await post(base, '/send', { kind: 'msg', chatId: a.chatId, text: 'hi' }, b.bridgeToken)
    assert.equal(byBridge.status, 403)
    assert.equal(byBridge.body.code, 'forbidden_owner')

    // B 在线设备收不到 A 的消息
    const bApp = await openSse(base, b.appToken)
    await bApp.next() // welcome
    const sent = await post(base, '/send', { kind: 'msg', chatId: a.chatId, text: '只给 A 的' }, a.appToken)
    assert.equal(sent.status, 200)
    const leaked = await bApp.next(500).catch(() => null)
    assert.equal(leaked, null)
    await bApp.close()

    // 各看各的联系人
    const syncB = await get(base, '/sync', b.appToken)
    assert.equal(syncB.body.doc.contacts.length, 1)
    assert.equal(syncB.body.doc.contacts[0].chatId, b.chatId)
    assert.equal(syncB.body.doc.contacts[0].attached, true)
  } finally {
    await relay.close()
  }
})

test('断线后按 since 补发', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)

    const first = await openSse(base, ctx.appToken)
    await first.next() // welcome
    await first.close()

    await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '第一' }, ctx.bridgeToken)
    await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '第二' }, ctx.bridgeToken)

    const again = await openSse(base, `${ctx.appToken}`)
    const welcome = await again.next()
    assert.equal(welcome.kind, 'welcome')

    // 无 since：不补发，只等新消息
    const m = await again.next(800).catch(() => null)
    assert.equal(m, null)
    await again.close()

    const withSince = await fetch(`${base}/events?since=${encodeURIComponent(`${ctx.chatId}:0`)}`, {
      headers: { Authorization: `Bearer ${ctx.appToken}` },
    })
    const sse = new Sse(withSince)
    const w = await sse.next()
    assert.equal(w.kind, 'welcome')
    const a = await sse.next()
    const b = await sse.next()
    assert.equal(a.message.text, '第一')
    assert.equal(b.message.text, '第二')
    await sse.close()
  } finally {
    await relay.close()
  }
})

test('重启后账号、联系人、漫游都在', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const ctx = await setup(first.base)
  await post(first.base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '持久化' }, ctx.bridgeToken)
  await first.relay.close()

  const second = await startRelay(dir)
  try {
    const login = await post(second.base, '/login', { accountId: ctx.accountId, password: '12345678' })
    assert.equal(login.status, 200)
    assert.equal(login.body.accountId, ctx.accountId)
    assert.equal(login.body.nickname, '记忆库')

    const sync = await get(second.base, '/sync', login.body.token)
    assert.equal(sync.status, 200)
    assert.equal(sync.body.doc.contacts.length, 1)
    assert.equal(sync.body.doc.contacts[0].chatId, ctx.chatId)
    assert.equal(sync.body.doc.contacts[0].attached, true)

    const sse = await openSse(second.base, login.body.token)
    await sse.next() // welcome
    await sse.close()

    const resumed = await fetch(`${second.base}/events?since=${encodeURIComponent(`${ctx.chatId}:0`)}`, {
      headers: { Authorization: `Bearer ${login.body.token}` },
    })
    const s2 = new Sse(resumed)
    await s2.next()
    const msg = await s2.next()
    assert.equal(msg.message.text, '持久化')
    await s2.close()
  } finally {
    await second.relay.close()
  }
})

test('注销账号：密码错 403，成功后旧 token 全部 401、连接被踢', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)
    const app = await openSse(base, ctx.appToken)
    await app.next() // welcome

    // 没 token、密码错都不行
    assert.equal((await post(base, '/account/delete', { password: '12345678' })).status, 401)
    const wrong = await post(base, '/account/delete', { password: 'nope-nope-nope' }, ctx.appToken)
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.code, 'invalid_credentials')
    assert.equal((await get(base, '/sync', ctx.appToken)).status, 200) // 还在

    const ok = await post(base, '/account/delete', { password: '12345678' }, ctx.appToken)
    assert.equal(ok.status, 200)
    assert.equal(ok.body.ok, true)

    // 在线连接先收到 closed 再断
    const closed = await app.next()
    assert.equal(closed.kind, 'closed')
    assert.equal(closed.reason, 'account_deleted')
    await app.close()

    // 旧 token 一律 401（app、bridge 都是）
    assert.equal((await get(base, '/sync', ctx.appToken)).status, 401)
    assert.equal((await post(base, `/accounts/${ctx.accountId}/contacts`, {}, ctx.appToken)).status, 401)
    assert.equal(
      (await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: 'x' }, ctx.bridgeToken)).status,
      401,
    )

    // 密码也登不回来
    const login = await post(base, '/login', { accountId: ctx.accountId, password: '12345678' })
    assert.equal(login.status, 401)
  } finally {
    await relay.close()
  }
})

test('注销会清掉联系人、漫游文件与 token（重启后也不在）', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const ctx = await setup(first.base)
  await post(first.base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '会一起没' }, ctx.appToken)
  const roamingFile = path.join(dir, 'roaming', `${ctx.chatId}.json`)
  assert.equal(fs.existsSync(roamingFile), true)

  const ok = await post(first.base, '/account/delete', { password: '12345678' }, ctx.appToken)
  assert.equal(ok.status, 200)
  await first.relay.close()

  // 磁盘上：账号、token、联系人行、漫游文件都没了
  assert.equal(fs.existsSync(roamingFile), false)
  const accountsOnDisk = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'))
  assert.deepEqual(Object.keys(accountsOnDisk.accounts), [])
  assert.deepEqual(Object.keys(accountsOnDisk.tokens), [])
  assert.deepEqual(Object.keys(accountsOnDisk.cursors), [])
  const contactsOnDisk = JSON.parse(fs.readFileSync(path.join(dir, 'contacts.json'), 'utf8'))
  assert.equal(contactsOnDisk.rows.length, 0)

  // 重启：号登不进，新注册的号继续往后发（不回收）
  const second = await startRelay(dir)
  try {
    assert.equal((await post(second.base, '/login', { accountId: ctx.accountId, password: '12345678' })).status, 401)
    const fresh = await post(second.base, '/register', { nickname: '新来的', password: '12345678' })
    assert.equal(fresh.status, 200)
    assert.notEqual(fresh.body.accountId, ctx.accountId)
  } finally {
    await second.relay.close()
  }
})

test('老数据兼容：accounts.json 里的 username 迁成 nickname', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const reg = await post(first.base, '/register', { nickname: '老账号', password: '12345678' })
  await first.relay.close()

  // 把文件改回旧格式（只有 username）
  const file = path.join(dir, 'accounts.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const acc of Object.values(data.accounts)) {
    acc.username = acc.nickname
    delete acc.nickname
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2))

  const second = await startRelay(dir)
  try {
    const login = await post(second.base, '/login', { accountId: reg.body.accountId, password: '12345678' })
    assert.equal(login.status, 200)
    assert.equal(login.body.nickname, '老账号') // 迁移后昵称不是空
  } finally {
    await second.relay.close()
  }
})

test('老数据迁移：丢 serverId/sessionId，title 填 label，attached 由 sessionId 推出', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const reg = await post(first.base, '/register', { nickname: '老账号', password: '12345678' })
  const { accountId, token } = reg.body
  const c1 = await post(first.base, `/accounts/${accountId}/contacts`, { label: '甲' }, token)
  const c2 = await post(first.base, `/accounts/${accountId}/contacts`, { label: '乙' }, token)
  await first.relay.close()

  // 把文件改回旧格式：账号带 servers，联系人带 serverId/sessionId/title
  const accountsFile = path.join(dir, 'accounts.json')
  const accountsData = JSON.parse(fs.readFileSync(accountsFile, 'utf8'))
  const acc = accountsData.accounts[accountId]
  acc.servers = { s1: { name: '家里', createdAt: 1 } }
  delete acc.bridgeName
  acc.contacts = { [c2.body.chatId]: { label: '账号里的旧标签' } }
  for (const rec of Object.values(accountsData.tokens)) rec.serverId = 's1'
  accountsData.nextServer = 9
  fs.writeFileSync(accountsFile, JSON.stringify(accountsData, null, 2))

  const contactsFile = path.join(dir, 'contacts.json')
  const contactsData = JSON.parse(fs.readFileSync(contactsFile, 'utf8'))
  contactsData.rows = [
    {
      accountId,
      serverId: 's1',
      chatId: c1.body.chatId,
      sessionId: 'sess-1',
      title: '旧标题',
      createdAt: 111,
    },
    {
      accountId,
      serverId: 's1',
      chatId: c2.body.chatId,
      sessionId: '',
      title: '',
      createdAt: 222,
    },
  ]
  fs.writeFileSync(contactsFile, JSON.stringify(contactsData, null, 2))

  const second = await startRelay(dir)
  try {
    const login = await post(second.base, '/login', { accountId, password: '12345678' })
    assert.equal(login.status, 200) // salt/hash 没被动过
    const sync = await get(second.base, '/sync', login.body.token)
    const byChat = Object.fromEntries(sync.body.doc.contacts.map((c) => [c.chatId, c]))

    // title 优先填 label；没有 title 时退回账号里旧的 label
    assert.equal(byChat[c1.body.chatId].label, '旧标题')
    assert.equal(byChat[c1.body.chatId].attached, true) // Boolean('sess-1')
    assert.equal(byChat[c2.body.chatId].label, '账号里的旧标签')
    assert.equal(byChat[c2.body.chatId].attached, false) // Boolean('')
    assert.deepEqual(sync.body.doc.bridges, []) // 旧 servers 不复活
    assert.equal('servers' in sync.body.doc, false)
    assert.equal('bindings' in sync.body.doc, false)

    // 磁盘上已写回新形状：联系人只剩五列，账号/token 里的 serverId 没了
    const rows = JSON.parse(fs.readFileSync(contactsFile, 'utf8')).rows
    const expected = ['accountId', 'attached', 'avatar', 'chatId', 'deletedAt', 'label']
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), expected)

    const onDisk = JSON.parse(fs.readFileSync(accountsFile, 'utf8'))
    assert.equal('nextServer' in onDisk, false)
    assert.equal('servers' in onDisk.accounts[accountId], false)
    assert.equal(onDisk.accounts[accountId].bridgeName, '')
    for (const rec of Object.values(onDisk.tokens)) assert.equal('serverId' in rec, false)
  } finally {
    await second.relay.close()
  }
})

test('导出/导入：联系人换新号、漫游保留 seq、导入后未接入', async () => {
  const dirA = tmpDir()
  const a = await startRelay(dirA)
  let exported
  try {
    const ctx = await setup(a.base)
    await post(a.base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '第一' }, ctx.appToken)
    await post(a.base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '第二' }, ctx.bridgeToken)

    const exp = await post(a.base, '/export', {}, ctx.appToken)
    assert.equal(exp.status, 200)
    assert.equal(exp.body.version, 2)
    assert.equal(exp.body.contacts.length, 1)
    assert.equal(exp.body.contacts[0].label, '记忆库')
    assert.equal(exp.body.contacts[0].attached, true)
    assert.equal(exp.body.roaming[ctx.chatId].length, 2)
    assert.equal('salt' in exp.body.account, false)
    assert.equal('token' in exp.body, false)
    exported = exp.body
  } finally {
    await a.relay.close()
  }

  const b = await startRelay(tmpDir())
  try {
    const reg = await post(b.base, '/register', { nickname: '新账号', password: '12345678' })
    const appToken = reg.body.token
    // 先占掉 10000000，导入的新号才会变
    const filler = await post(b.base, `/accounts/${reg.body.accountId}/contacts`, {}, appToken)
    const br = await post(b.base, '/bridge/register', { name: '新桥接' }, appToken)

    const imp = await post(b.base, '/import', exported, appToken)
    assert.equal(imp.status, 200)
    assert.equal(imp.body.imported.contacts, 1)
    assert.equal(imp.body.imported.messages, 2)

    const oldId = Object.keys(imp.body.chatIdMap)[0]
    const newId = imp.body.chatIdMap[oldId]
    assert.notEqual(newId, oldId)
    assert.notEqual(newId, filler.body.chatId)

    // 导入后一律未接入；发消息 409
    const sync = await get(b.base, '/sync', appToken)
    const imported = sync.body.doc.contacts.find((c) => c.chatId === newId)
    assert.equal(imported.label, '记忆库')
    assert.equal(imported.attached, false)
    const blocked = await post(b.base, '/send', { kind: 'msg', chatId: newId, text: 'x' }, appToken)
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.code, 'not_attached')

    // 桥接重新接入后能发
    const bind = await post(b.base, `/accounts/${reg.body.accountId}/contacts/${newId}/bind`, {}, br.body.token)
    assert.equal(bind.status, 200)
    assert.equal(bind.body.attached, true)
    const ok = await post(b.base, '/send', { kind: 'msg', chatId: newId, text: '导入后' }, appToken)
    assert.equal(ok.status, 200)
    assert.equal(ok.body.seq, 3) // 原 seq 1、2 保留，新消息从 3 继续

    // 漫游跟着导入了
    const resumed = await fetch(`${b.base}/events?since=${encodeURIComponent(`${newId}:0`)}`, {
      headers: { Authorization: `Bearer ${appToken}` },
    })
    const sse = new Sse(resumed)
    await sse.next() // welcome
    const m1 = await sse.next()
    const m2 = await sse.next()
    assert.equal(m1.message.text, '第一')
    assert.equal(m2.message.text, '第二')
    assert.equal(m1.message.seq, 1)
    await sse.close()
  } finally {
    await b.relay.close()
  }
})

test('导入：version 不对 → 400', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '新账号', password: '12345678' })
    const r = await post(base, '/import', { version: 1, contacts: [] }, reg.body.token)
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'invalid_version')
  } finally {
    await relay.close()
  }
})

test('管理：封禁踢人、旧 token 失效、登录被拒；解封恢复', async () => {
  const { relay, base } = await startRelay(tmpDir())
  const admin = { Authorization: 'Bearer admin-test-key' }
  try {
    const ctx = await setup(base)
    const app = await openSse(base, ctx.appToken)
    await app.next() // welcome

    const list = await fetch(base + '/admin/accounts', { headers: admin })
    const listBody = await list.json()
    assert.equal(listBody.ok, true)
    assert.equal(listBody.accounts.length, 1)
    assert.equal(listBody.accounts[0].banned, false)
    assert.equal(listBody.accounts[0].nickname, '记忆库')

    const ban = await fetch(`${base}/admin/accounts/${ctx.accountId}/ban`, { method: 'POST', headers: admin })
    assert.equal(ban.status, 200)

    const closed = await app.next()
    assert.equal(closed.kind, 'closed')
    assert.equal(closed.reason, 'banned')

    const denied = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: 'hi' }, ctx.appToken)
    assert.equal(denied.status, 401)

    const login = await post(base, '/login', { accountId: ctx.accountId, password: '12345678' })
    assert.equal(login.status, 403)
    assert.equal(login.body.code, 'account_banned')

    const unban = await fetch(`${base}/admin/accounts/${ctx.accountId}/unban`, { method: 'POST', headers: admin })
    assert.equal(unban.status, 200)

    const relogin = await post(base, '/login', { accountId: ctx.accountId, password: '12345678' })
    assert.equal(relogin.status, 200)

    await app.close()
  } finally {
    await relay.close()
  }
})

test('管理：错误的 adminKey 一律 403', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const res = await fetch(base + '/admin/accounts', { headers: { Authorization: 'Bearer wrong' } })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.equal(body.code, 'forbidden_admin')
  } finally {
    await relay.close()
  }
})

test('登录限流：同一 IP 一分钟内超限返回 429', async () => {
  const { relay, base } = await startRelay(tmpDir(), { loginPerIpPerMinute: 3 })
  try {
    const reg = await post(base, '/register', { nickname: '限流鱼', password: '12345678' })
    const accountId = reg.body.accountId

    for (let i = 0; i < 3; i += 1) {
      const r = await post(base, '/login', { accountId, password: 'wrong-pass' })
      assert.equal(r.status, 401)
    }
    const blocked = await post(base, '/login', { accountId, password: '12345678' })
    assert.equal(blocked.status, 429)
    assert.equal(blocked.body.code, 'too_many_login_attempts')
  } finally {
    await relay.close()
  }
})

test('system 消息：桥接可发，app 被拒', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)

    const sys = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: '这个设备还没配对', role: 'system' }, ctx.bridgeToken)
    assert.equal(sys.status, 200)

    const bad = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: 'x', role: 'system' }, ctx.appToken)
    assert.equal(bad.status, 403)
    assert.equal(bad.body.code, 'forbidden_role')
  } finally {
    await relay.close()
  }
})

// ── 文件通道 ───────────────────────────────────────────

test('文件：小文件永久保存，下载内容一致', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const reg = await post(base, '/register', { nickname: '文件鱼', password: '12345678' })
    const { accountId, token } = reg.body

    const content = Buffer.from('你好，这是文件通道的第一条测试。\nsecond line\n')
    const up = await upload(base, content, { token, name: '说明 文档.txt' })
    assert.equal(up.status, 200)
    assert.equal(up.body.ok, true)
    assert.match(up.body.id, /^[0-9a-f]{32}$/) // 32 位 hex，不跟 chatId/accountId 混
    assert.notEqual(up.body.id, accountId)
    assert.equal(up.body.name, '说明 文档.txt')
    assert.equal(up.body.size, content.length)
    assert.equal(up.body.mime, 'text/plain; charset=utf-8')
    assert.equal(up.body.buffered, false)
    assert.equal('expiresAt' in up.body, false) // 永久文件不该有过期时间

    // 落盘位置与元数据
    assert.equal(fs.existsSync(path.join(dir, 'files', up.body.id)), true)
    assert.equal(fs.existsSync(path.join(dir, 'buffer', up.body.id)), false)
    const rows = fileRows(dir)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].ownerAccountId, accountId)
    assert.equal(rows[0].expiresAt, null)

    const down = await download(base, up.body.id, token)
    assert.equal(down.status, 200)
    assert.equal(down.headers.get('content-type'), 'text/plain; charset=utf-8')
    const disposition = down.headers.get('content-disposition')
    assert.match(disposition, /^attachment; filename\*=UTF-8''/)
    assert.ok(disposition.includes(encodeURIComponent('说明 文档.txt')))
    assert.ok(down.buf.equals(content))

    // 浏览器 <a download> 加不了 Authorization 头，所以 token 也认 query
    const byQuery = await downloadByQuery(base, up.body.id, token)
    assert.equal(byQuery.status, 200)
    assert.ok(byQuery.buf.equals(content))

    // 永久文件重复下载不会消失
    assert.equal((await download(base, up.body.id, token)).status, 200)
    assert.equal(fileRows(dir).length, 1)

    // 桥接 token 也能上传；同账号的文件 app 照样能下
    const br = await post(base, '/bridge/register', { name: '家里' }, token)
    const byBridge = await upload(base, Buffer.from('bridge 上传'), { token: br.body.token, name: 'b.txt' })
    assert.equal(byBridge.status, 200)
    assert.equal(byBridge.body.buffered, false)
    assert.equal((await download(base, byBridge.body.id, token)).status, 200)
  } finally {
    await relay.close()
  }
})

test('文件：超过 fileBufferBytes 进缓冲区，下载成功后延迟删除', async () => {
  const dir = tmpDir()
  // deleteDelayMs 是从「下载完」到「真删」的等待，生产 5 分钟，测试压到 300ms
  const { relay, base } = await startRelay(
    dir,
    { fileBufferBytes: 1024, fileMaxBytes: 10 * 1024 * 1024, fileBufferTtlMs: 60_000 },
    { fileDeleteDelayMs: 300 },
  )
  try {
    const reg = await post(base, '/register', { nickname: '文件鱼', password: '12345678' })
    const { token } = reg.body

    const big = Buffer.alloc(4096, 7)
    const up = await upload(base, big, { token, name: 'big.bin' })
    assert.equal(up.status, 200)
    assert.equal(up.body.buffered, true)
    assert.equal(up.body.size, 4096)
    assert.equal(up.body.mime, 'application/octet-stream')
    assert.ok(Number.isInteger(up.body.expiresAt))
    assert.ok(up.body.expiresAt > Date.now())

    assert.equal(fs.existsSync(path.join(dir, 'buffer', up.body.id)), true)
    assert.equal(fs.existsSync(path.join(dir, 'files', up.body.id)), false)
    // 没有半截临时文件留下
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    const down = await download(base, up.body.id, token)
    assert.equal(down.status, 200)
    assert.ok(down.buf.equals(big))
    // 下载后不立刻删：先标 downloadedAt，给同账号其他设备留时间
    assert.equal(fs.existsSync(path.join(dir, 'buffer', up.body.id)), true)
    assert.ok(Number.isInteger(fileRows(dir)[0].downloadedAt))

    // 5 分钟（这里 300ms）内再下载一次：正常返回，不重复排期
    assert.equal((await download(base, up.body.id, token)).status, 200)

    await sleep(650)
    assert.equal(fs.existsSync(path.join(dir, 'buffer', up.body.id)), false)
    assert.equal(fileRows(dir).length, 0)

    const gone = await download(base, up.body.id, token)
    assert.equal(gone.status, 404)
    assert.equal(gone.body.code, 'file_not_found')
  } finally {
    await relay.close()
  }
})

test('文件：缺 x-file-name → 400', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const reg = await post(base, '/register', { nickname: '文件鱼', password: '12345678' })
    const { token } = reg.body

    const missing = await upload(base, Buffer.from('x'), { token })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.code, 'missing_file_name')

    // 只有空白也算没给
    const blank = await upload(base, Buffer.from('x'), { token, name: '   ' })
    assert.equal(blank.status, 400)
    assert.equal(blank.body.code, 'missing_file_name')

    // 无 token 时先 401：不鉴权就不该走到解析文件名
    const noAuth = await upload(base, Buffer.from('x'), { name: 'a.txt' })
    assert.equal(noAuth.status, 401)
    assert.equal(noAuth.body.code, 'invalid_token')

    assert.equal(fileRows(dir).length, 0)
  } finally {
    await relay.close()
  }
})

test('文件：超过 fileMaxBytes → 413，磁盘不留东西', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, { fileMaxBytes: 64, fileBufferBytes: 64 })
  try {
    const reg = await post(base, '/register', { nickname: '文件鱼', password: '12345678' })
    const { token } = reg.body

    const up = await upload(base, Buffer.alloc(256, 1), { token, name: 'too-big.bin' })
    assert.equal(up.status, 413)
    assert.equal(up.body.code, 'too_large')
    assert.match(up.body.message, /上限/)
    assert.match(up.body.message, /64 字节/)

    assert.equal(fileRows(dir).length, 0)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'files')), [])
    assert.deepEqual(fs.readdirSync(path.join(dir, 'buffer')), [])
  } finally {
    await relay.close()
  }
})

test('文件：别的账号下载 403，自己的文件不受影响', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await post(base, '/register', { nickname: '文件鱼', password: '12345678' })
    const other = await post(base, '/register', { nickname: '别的', password: '12345678' })

    const content = Buffer.from('只给我的')
    const up = await upload(base, content, { token: owner.body.token, name: 'private.txt' })
    assert.equal(up.status, 200)

    const foreign = await download(base, up.body.id, other.body.token)
    assert.equal(foreign.status, 403)
    assert.equal(foreign.body.code, 'forbidden_owner')
    // query 方式同样要过 owner 检查
    const foreignQuery = await downloadByQuery(base, up.body.id, other.body.token)
    assert.equal(foreignQuery.status, 403)

    // 不存在 / 格式离谱的 id 都是 404
    assert.equal((await download(base, 'f'.repeat(32), owner.body.token)).status, 404)
    assert.equal((await download(base, '%zz', owner.body.token)).status, 404)

    const mine = await download(base, up.body.id, owner.body.token)
    assert.equal(mine.status, 200)
    assert.ok(mine.buf.equals(content))
  } finally {
    await relay.close()
  }
})

test('文件：无 token / 坏 token 下载 → 401', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const reg = await post(base, '/register', { nickname: '文件鱼', password: '12345678' })
    const up = await upload(base, Buffer.from('x'), { token: reg.body.token, name: 'a.txt' })
    assert.equal(up.status, 200)

    assert.equal((await download(base, up.body.id)).status, 401)
    assert.equal((await download(base, up.body.id, 'not-a-token')).status, 401)
    const byQuery = await readFileResponse(await fetch(`${base}/files/${up.body.id}?token=nope`))
    assert.equal(byQuery.status, 401)
    assert.equal(byQuery.body.code, 'invalid_token')
  } finally {
    await relay.close()
  }
})

test('文件：过期缓冲文件下载 → 404 file_expired，并顺手清掉', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, { fileBufferBytes: 16, fileBufferTtlMs: 1 })
  try {
    const reg = await post(base, '/register', { nickname: '文件鱼', password: '12345678' })
    const { token } = reg.body

    const up = await upload(base, Buffer.alloc(64, 3), { token, name: 'tmp.bin' })
    assert.equal(up.status, 200)
    assert.equal(up.body.buffered, true)

    await sleep(20) // 等过 ttl=1ms

    const expired = await download(base, up.body.id, token)
    assert.equal(expired.status, 404)
    assert.equal(expired.body.code, 'file_expired')

    // 过期文件不该继续占地方
    assert.equal(fs.existsSync(path.join(dir, 'buffer', up.body.id)), false)
    assert.equal(fileRows(dir).length, 0)

    // 第二次就是普通的「不存在」了
    const again = await download(base, up.body.id, token)
    assert.equal(again.status, 404)
    assert.equal(again.body.code, 'file_not_found')
  } finally {
    await relay.close()
  }
})

test('文件：重启后永久文件还在，过期缓冲文件被启动时清掉', async () => {
  const dir = tmpDir()
  const overrides = { fileMaxBytes: 1024 * 1024, fileBufferBytes: 16, fileBufferTtlMs: 1 }
  const first = await startRelay(dir, overrides)

  const reg = await post(first.base, '/register', { nickname: '文件鱼', password: '12345678' })
  const small = await upload(first.base, Buffer.from('keep me'), { token: reg.body.token, name: 'keep.txt' })
  const buffered = await upload(first.base, Buffer.alloc(64, 9), { token: reg.body.token, name: 'tmp.bin' })
  assert.equal(small.body.buffered, false)
  assert.equal(buffered.body.buffered, true)
  await sleep(20)
  await first.relay.close()

  const second = await startRelay(dir, overrides)
  try {
    const login = await post(second.base, '/login', { accountId: reg.body.accountId, password: '12345678' })
    assert.equal(login.status, 200)

    const kept = await download(second.base, small.body.id, login.body.token)
    assert.equal(kept.status, 200)
    assert.equal(kept.buf.toString('utf8'), 'keep me')

    const swept = await download(second.base, buffered.body.id, login.body.token)
    assert.equal(swept.status, 404)
    assert.equal(fs.existsSync(path.join(dir, 'buffer', buffered.body.id)), false)

    const rows = fileRows(dir)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, small.body.id)
  } finally {
    await second.relay.close()
  }
})

test('文件跟着消息一起被挤掉（漫游窗口 2 条）', async () => {
  const { relay, base } = await startRelay(tmpDir(), { roaming: { days: 7, messages: 2 } })
  try {
    const ctx = await setup(base)
    const ids = []
    for (let i = 1; i <= 3; i += 1) {
      const up = await upload(base, Buffer.from(`file-${i}`), { token: ctx.appToken, name: `f${i}.txt` })
      assert.equal(up.status, 200)
      ids.push(up.body.id)
      const sent = await post(
        base,
        '/send',
        { kind: 'msg', chatId: ctx.chatId, text: `m${i}`, attachments: [up.body.id] },
        ctx.appToken,
      )
      assert.equal(sent.status, 200)
    }

    // 窗口只留 2 条：第 1 条消息被挤掉，它的附件也该跟着没了
    const first = await fetch(`${base}/files/${ids[0]}?token=${encodeURIComponent(ctx.appToken)}`)
    assert.equal(first.status, 404)

    // 最近那条的文件还在
    const third = await fetch(`${base}/files/${ids[2]}?token=${encodeURIComponent(ctx.appToken)}`)
    assert.equal(third.status, 200)
    assert.equal(Buffer.from(await third.arrayBuffer()).toString('utf8'), 'file-3')
  } finally {
    await relay.close()
  }
})



﻿
test('解除接入只清 attached，联系人和号都还在', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const ctx = await setup(base)

    const bind = await post(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}/bind`, {}, ctx.bridgeToken)
    assert.equal(bind.status, 200)

    let sync = await get(base, '/sync?since_rev=0', ctx.appToken)
    let row = sync.body.doc.contacts.find((item) => item.chatId === ctx.chatId)
    assert.equal(row.attached, true)

    const detach = await post(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}/detach`, {}, ctx.bridgeToken)
    assert.equal(detach.status, 200)
    assert.equal(detach.body.attached, false)

    // 关键：联系人还在列表里，只是未接入
    sync = await get(base, '/sync?since_rev=0', ctx.appToken)
    row = sync.body.doc.contacts.find((item) => item.chatId === ctx.chatId)
    assert.ok(row, '联系人被删掉了')
    assert.equal(row.attached, false)

    // 未接入时发消息 409
    const send = await post(base, '/send', { kind: 'msg', chatId: ctx.chatId, text: 'hi' }, ctx.appToken)
    assert.equal(send.status, 409)
    assert.equal(send.body.code, 'not_attached')

    // 还能再接回来
    const again = await post(base, `/accounts/${ctx.accountId}/contacts/${ctx.chatId}/bind`, {}, ctx.bridgeToken)
    assert.equal(again.status, 200)
    sync = await get(base, '/sync?since_rev=0', ctx.appToken)
    row = sync.body.doc.contacts.find((item) => item.chatId === ctx.chatId)
    assert.equal(row.attached, true)
  } finally {
    await relay.close()
  }
})


test('群消息：/send 接受 kind=group 并落成群漫游', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const ctx = await setup(base)
    const created = await post(
      base,
      `/accounts/${ctx.accountId}/groups`,
      { name: '一群', members: [ctx.chatId] },
      ctx.appToken,
    )
    assert.equal(created.status, 200)
    const groupId = created.body.groupId

    const sent = await post(
      base,
      '/send',
      { kind: 'group', chatId: groupId, text: '群里的第一句', mentions: [ctx.chatId] },
      ctx.appToken,
    )
    assert.equal(sent.status, 200)

    const room = JSON.parse(fs.readFileSync(path.join(dir, 'roaming', `${groupId}.json`), 'utf8'))
    const last = room.messages.at(-1)
    assert.equal(last.kind, 'group')
    assert.equal(last.text, '群里的第一句')
    assert.deepEqual(last.mentions, [ctx.chatId])
  } finally {
    await relay.close()
  }
})


test('群规则：群主可改，非群主 403，改动会进 sync', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const ctx = await setup(base)
    const created = await post(
      base,
      `/accounts/${ctx.accountId}/groups`,
      { name: '规则群', members: [ctx.chatId] },
      ctx.appToken,
    )
    assert.equal(created.status, 200)
    const groupId = created.body.groupId

    const changed = await post(
      base,
      `/accounts/${ctx.accountId}/groups/${groupId}/rules`,
      { rules: { trigger: 'all', exceptions: { mode: 'deny', members: [ctx.chatId] }, limits: { roundBudget: 1 } } },
      ctx.appToken,
    )
    assert.equal(changed.status, 200)
    assert.equal(changed.body.group.rules.trigger, 'all')
    assert.deepEqual(changed.body.group.rules.exceptions, { mode: 'deny', members: [ctx.chatId] })
    // 未传的限额字段保持默认
    assert.equal(changed.body.group.rules.limits.roundBudget, 1)
    assert.equal(changed.body.group.rules.limits.ratePerMinute, 6)

    const sync = await get(base, '/sync?since_rev=0', ctx.appToken)
    const row = (sync.body.doc.groups ?? []).find((g) => g.groupId === groupId)
    assert.equal(row.rules.trigger, 'all')

    // 桥接 token 也能改规则（面板代用户保存），但不能改成员
    const byBridge = await post(
      base,
      `/accounts/${ctx.accountId}/groups/${groupId}/rules`,
      { rules: { trigger: 'human-only' } },
      ctx.bridgeToken,
    )
    assert.equal(byBridge.status, 200)
    assert.equal(byBridge.body.group.rules.trigger, 'human-only')
    const memberByBridge = await post(
      base,
      `/accounts/${ctx.accountId}/groups/${groupId}/members`,
      { members: [] },
      ctx.bridgeToken,
    )
    assert.equal(memberByBridge.status, 403)

    // 另一个账号改不了（不是群主 / 不是成员）
    const other = await post(base, '/register', {
      nickname: '路人乙',
      password: 'rules1234',
      serverPassword: globalThis.__relayServerPassword ?? '',
    })
    const denied = await post(
      base,
      `/accounts/${ctx.accountId}/groups/${groupId}/rules`,
      { rules: { trigger: 'all' } },
      other.body.token,
    )
    assert.equal(denied.status, 403)
  } finally {
    await relay.close()
  }
})
