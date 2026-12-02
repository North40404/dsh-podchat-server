// 账号资料同步（昵称 + 头像）：POST /accounts/:id/profile、/sync 下发、SSE welcome、老存档迁移。
//
// 头像存 data URL：换设备时要跟着账号走，所以不能再留在客户端本机。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-profile-'))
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
    ...overrides,
  }
  const relay = createRelay({ config })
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

/** 注册一个账号，返回 { accountId, token }。 */
async function register(base, nickname = '鱼场主') {
  const reg = await post(base, '/register', { nickname, password: '12345678' })
  assert.equal(reg.status, 200)
  return { accountId: reg.body.accountId, token: reg.body.token, nickname }
}

function accountOf(dir, accountId) {
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'))
  return doc.accounts[accountId]
}

/** 1x1 的 png（25 字节，最小合法图片）。 */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const AVATAR = `data:image/png;base64,${PNG_BASE64}`

/** 解码后正好 size 字节的 data URL（base64 合法，内容不用是真图）。 */
function avatarOfBytes(size) {
  return `data:image/png;base64,${Buffer.alloc(size).toString('base64')}`
}

const AVATAR_MAX = 200 * 1024

/** 读 SSE 的第一帧（welcome），读到就断。 */
async function readWelcome(base, token) {
  const res = await fetch(base + '/events', { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const idx = buffer.lastIndexOf('\n\n')
      if (idx < 0) continue
      const complete = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      for (const line of complete.split('\n')) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        const frame = JSON.parse(payload)
        if (frame.kind === 'welcome') return frame
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {}
  }
  throw new Error('没有读到 welcome 帧')
}

// ── 改资料 ─────────────────────────────────────────────

test('改昵称：返回新昵称，/sync 与 /login 都能看到', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base, '旧名字')
    const res = await post(base, `/accounts/${acc.accountId}/profile`, { nickname: '  鱼场主  ' }, acc.token)
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.accountId, acc.accountId)
    assert.equal(res.body.nickname, '鱼场主') // 去空白

    const sync = await get(base, '/sync', acc.token)
    assert.equal(sync.status, 200)
    assert.equal(sync.body.doc.account.accountId, acc.accountId)
    assert.equal(sync.body.doc.account.nickname, '鱼场主')
    assert.equal(sync.body.doc.account.avatar, '') // 没传头像，保持默认
    // 老字段还在：老客户端读 doc.nickname 不受影响
    assert.equal(sync.body.doc.nickname, '鱼场主')

    // 登录返回的昵称也读新的
    const login = await post(base, '/login', { accountId: acc.accountId, password: '12345678' })
    assert.equal(login.status, 200)
    assert.equal(login.body.nickname, '鱼场主')

    // 落盘了：重启后还是新昵称
    assert.equal(accountOf(dir, acc.accountId).nickname, '鱼场主')
  } finally {
    await relay.close()
  }
})

test('改头像：/sync 能看到；空串与 null 都能清空；webp 也收', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base)
    const set = await post(base, `/accounts/${acc.accountId}/profile`, { avatar: AVATAR }, acc.token)
    assert.equal(set.status, 200)
    assert.equal(set.body.avatar, AVATAR)

    let sync = await get(base, '/sync', acc.token)
    assert.equal(sync.body.doc.account.avatar, AVATAR)

    // 空串清空
    const clear = await post(base, `/accounts/${acc.accountId}/profile`, { avatar: '' }, acc.token)
    assert.equal(clear.status, 200)
    assert.equal(clear.body.avatar, '')
    sync = await get(base, '/sync', acc.token)
    assert.equal(sync.body.doc.account.avatar, '')

    // null 同样清空
    await post(base, `/accounts/${acc.accountId}/profile`, { avatar: AVATAR }, acc.token)
    const clearNull = await post(base, `/accounts/${acc.accountId}/profile`, { avatar: null }, acc.token)
    assert.equal(clearNull.status, 200)
    assert.equal(clearNull.body.avatar, '')
    sync = await get(base, '/sync', acc.token)
    assert.equal(sync.body.doc.account.avatar, '')

    // jpeg / webp 前缀都收（大小在限制内）
    const webp = 'data:image/webp;base64,AAAA'
    const setWebp = await post(base, `/accounts/${acc.accountId}/profile`, { avatar: webp }, acc.token)
    assert.equal(setWebp.status, 200)
    assert.equal(setWebp.body.avatar, webp)
  } finally {
    await relay.close()
  }
})

test('非法头像：坏前缀 / 非法 base64 / 非字符串 / 超 200 KB → invalid_avatar', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base)

    const bads = [
      'data:image/gif;base64,AAAA', // 格式不在白名单
      `http://example.com/a.png`, // 不是 data URL
      'data:image/png;base64,not base64!!', // 有非 base64 字符
      'data:image/png;base64,', // 空 payload
      123, // 类型不对
      avatarOfBytes(AVATAR_MAX + 1), // 解码后超 1 字节
    ]
    for (const avatar of bads) {
      const res = await post(base, `/accounts/${acc.accountId}/profile`, { avatar }, acc.token)
      assert.equal(res.status, 400, `应拒绝：${String(avatar).slice(0, 40)}`)
      assert.equal(res.body.code, 'invalid_avatar')
      assert.equal(res.body.ok, false)
    }

    // 一次都没写进去
    assert.equal(accountOf(dir, acc.accountId).avatar, '')
  } finally {
    await relay.close()
  }
})

test('头像边界：正好 200 KB 收，多 1 字节拒', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base)

    const exact = avatarOfBytes(AVATAR_MAX)
    const okRes = await post(base, `/accounts/${acc.accountId}/profile`, { avatar: exact }, acc.token)
    assert.equal(okRes.status, 200)
    assert.equal(okRes.body.avatar.length, exact.length)

    const sync = await get(base, '/sync', acc.token)
    assert.equal(sync.body.doc.account.avatar, exact)

    const tooBig = await post(base, `/accounts/${acc.accountId}/profile`, { avatar: avatarOfBytes(AVATAR_MAX + 1) }, acc.token)
    assert.equal(tooBig.status, 400)
    assert.equal(tooBig.body.code, 'invalid_avatar')
    // 拒绝不清空已存的那张
    assert.equal(accountOf(dir, acc.accountId).avatar, exact)
  } finally {
    await relay.close()
  }
})

// ── 权限 ───────────────────────────────────────────────

test('只有账号自己的 token 能改：别人的 403，没 token 401', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const a = await register(base, '甲')
    const b = await register(base, '乙')

    // 乙拿自己的 token 改甲的资料
    const cross = await post(base, `/accounts/${a.accountId}/profile`, { nickname: '被改了' }, b.token)
    assert.equal(cross.status, 403)
    assert.equal(cross.body.code, 'forbidden_owner')
    assert.equal(accountOf(dir, a.accountId).nickname, '甲')

    // 没 token
    const anon = await post(base, `/accounts/${a.accountId}/profile`, { nickname: '被改了' })
    assert.equal(anon.status, 401)

    // 坏 token
    const bad = await post(base, `/accounts/${a.accountId}/profile`, { nickname: '被改了' }, 'not-a-token')
    assert.equal(bad.status, 401)

    // 自己改自己没问题
    const own = await post(base, `/accounts/${a.accountId}/profile`, { nickname: '甲改' }, a.token)
    assert.equal(own.status, 200)
    assert.equal(own.body.nickname, '甲改')
  } finally {
    await relay.close()
  }
})

// ── 只改传了的字段 ─────────────────────────────────────

test('只传 avatar 时昵称不变；只传 nickname 时头像不变', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base, '原名')
    await post(base, `/accounts/${acc.accountId}/profile`, { avatar: AVATAR }, acc.token)

    // 只传头像：昵称保持
    const avatarOnly = await post(base, `/accounts/${acc.accountId}/profile`, { avatar: AVATAR }, acc.token)
    assert.equal(avatarOnly.status, 200)
    assert.equal(avatarOnly.body.nickname, '原名')
    assert.equal(avatarOnly.body.avatar, AVATAR)

    // 只传昵称：头像保持
    const nickOnly = await post(base, `/accounts/${acc.accountId}/profile`, { nickname: '新名' }, acc.token)
    assert.equal(nickOnly.status, 200)
    assert.equal(nickOnly.body.nickname, '新名')
    assert.equal(nickOnly.body.avatar, AVATAR)

    const sync = await get(base, '/sync', acc.token)
    assert.equal(sync.body.doc.account.nickname, '新名')
    assert.equal(sync.body.doc.account.avatar, AVATAR)

    // 存档里两项都在
    const saved = accountOf(dir, acc.accountId)
    assert.equal(saved.nickname, '新名')
    assert.equal(saved.avatar, AVATAR)
  } finally {
    await relay.close()
  }
})

test('空 body 不改资料、也不推进 rev', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base, '不动')
    await post(base, `/accounts/${acc.accountId}/profile`, { nickname: '还是不动', avatar: AVATAR }, acc.token)

    const before = await get(base, '/sync', acc.token)
    const res = await post(base, `/accounts/${acc.accountId}/profile`, {}, acc.token)
    assert.equal(res.status, 200)
    assert.equal(res.body.nickname, '还是不动')
    assert.equal(res.body.avatar, AVATAR)

    const after = await get(base, `/sync?since_rev=${before.body.rev}`, acc.token)
    assert.equal(after.body.unchanged, true) // 空 body 不该 bump rev
  } finally {
    await relay.close()
  }
})

// ── 校验：昵称 ─────────────────────────────────────────

test('非法昵称：空 / 全空白 / 33 字 → invalid_nickname 且原资料不变', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base, '原名')

    for (const nickname of ['', '   ', '好'.repeat(33), null]) {
      const res = await post(base, `/accounts/${acc.accountId}/profile`, { nickname, avatar: AVATAR }, acc.token)
      assert.equal(res.status, 400, `应拒绝昵称：${String(nickname).slice(0, 10)}`)
      assert.equal(res.body.code, 'invalid_nickname')
    }
    assert.equal(accountOf(dir, acc.accountId).nickname, '原名')
    assert.equal(accountOf(dir, acc.accountId).avatar, '') // 同一次请求里的头像也不落盘

    // 32 字正好收
    const ok = await post(base, `/accounts/${acc.accountId}/profile`, { nickname: '好'.repeat(32) }, acc.token)
    assert.equal(ok.status, 200)
    assert.equal(ok.body.nickname.length, 32)
  } finally {
    await relay.close()
  }
})

// ── 老存档迁移 ─────────────────────────────────────────

test('老账号没有 avatar 字段：读出来是空串，启动时补进存档', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const acc = await register(first.base, '老账号')
  await first.relay.close()

  // 模拟旧版本存档：手动删掉 avatar 字段
  const file = path.join(dir, 'accounts.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete doc.accounts[acc.accountId].avatar
  fs.writeFileSync(file, JSON.stringify(doc, null, 2))
  assert.equal(doc.accounts[acc.accountId].avatar, undefined)

  // 重启：迁移负责补字段，token 还在存档里，不用重新登录
  const second = await startRelay(dir)
  try {
    const sync = await get(second.base, '/sync', acc.token)
    assert.equal(sync.status, 200)
    assert.equal(sync.body.doc.account.avatar, '')
    assert.equal(sync.body.doc.account.nickname, '老账号')

    // 迁移写回：字段补上了，值还是空串
    assert.equal(accountOf(dir, acc.accountId).avatar, '')

    // 迁移完还能正常改
    const set = await post(second.base, `/accounts/${acc.accountId}/profile`, { avatar: AVATAR }, acc.token)
    assert.equal(set.status, 200)
    assert.equal(accountOf(dir, acc.accountId).avatar, AVATAR)
  } finally {
    await second.relay.close()
  }
})

test('建号默认 avatar 为空串；/sync 的 account 对象字段齐全', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base, '新号')
    assert.equal(accountOf(dir, acc.accountId).avatar, '')

    const sync = await get(base, '/sync', acc.token)
    assert.deepEqual(sync.body.doc.account, {
      accountId: acc.accountId,
      nickname: '新号',
      avatar: '',
    })
    // 原有结构没被破坏
    assert.ok(Array.isArray(sync.body.doc.contacts))
    assert.ok(Array.isArray(sync.body.doc.groups))
    assert.equal(typeof sync.body.doc.bridges, 'object')
    assert.equal(typeof sync.body.doc.cursors, 'object')
    assert.equal(sync.body.doc.nickname, '新号')
  } finally {
    await relay.close()
  }
})

// ── SSE welcome ────────────────────────────────────────

test('SSE welcome 带 account（昵称 + 头像），老字段 accountId 不变', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await register(base, '欢迎页')

    const before = await readWelcome(base, acc.token)
    assert.equal(before.kind, 'welcome')
    assert.equal(before.v, 2)
    assert.equal(before.accountId, acc.accountId) // 原有字段保留
    assert.equal(before.role, 'app')
    assert.deepEqual(before.account, { accountId: acc.accountId, nickname: '欢迎页', avatar: '' })

    await post(base, `/accounts/${acc.accountId}/profile`, { nickname: '欢迎页改', avatar: AVATAR }, acc.token)

    const after = await readWelcome(base, acc.token)
    assert.deepEqual(after.account, {
      accountId: acc.accountId,
      nickname: '欢迎页改',
      avatar: AVATAR,
    })
  } finally {
    await relay.close()
  }
})
