// 联系人头像同步：POST /accounts/:id/contacts/:chatId/profile、/sync 下发、老存档迁移。
//
// 头像存联系人行上（跟着账号走），不再只留在客户端 localStorage。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-contact-profile-'))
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

/** 注册账号并建一个联系人，返回 { accountId, token, chatId }。 */
async function makeAccount(base, { nickname = '鱼场主', label = '写作鲸' } = {}) {
  const reg = await post(base, '/register', { nickname, password: '12345678' })
  assert.equal(reg.status, 200)
  const accountId = reg.body.accountId
  const token = reg.body.token
  const made = await post(base, `/accounts/${accountId}/contacts`, { label }, token)
  assert.equal(made.status, 200)
  return { accountId, token, chatId: made.body.chatId, nickname }
}

function contactRows(dir) {
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'contacts.json'), 'utf8'))
  return doc.rows
}

function contactRow(dir, chatId) {
  return contactRows(dir).find((r) => r.chatId === chatId)
}

function syncContact(syncBody, chatId) {
  return syncBody.doc.contacts.find((c) => c.chatId === chatId)
}

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const AVATAR = `data:image/png;base64,${PNG_BASE64}`
const AVATAR_MAX = 200 * 1024

function avatarOfBytes(size) {
  return `data:image/png;base64,${Buffer.alloc(size).toString('base64')}`
}

// ── 改头像 ─────────────────────────────────────────────

test('改联系人头像：/sync 看到、存档落盘、label/attached 不动', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await makeAccount(base)

    // 建号默认空串
    let sync = await get(base, '/sync', acc.token)
    assert.equal(sync.status, 200)
    assert.equal(syncContact(sync.body, acc.chatId).avatar, '')
    assert.equal(syncContact(sync.body, acc.chatId).label, '写作鲸')
    assert.equal(syncContact(sync.body, acc.chatId).attached, false)

    const res = await post(
      base,
      `/accounts/${acc.accountId}/contacts/${acc.chatId}/profile`,
      { avatar: AVATAR },
      acc.token,
    )
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, chatId: acc.chatId, avatar: AVATAR })

    sync = await get(base, '/sync', acc.token)
    const row = syncContact(sync.body, acc.chatId)
    assert.equal(row.avatar, AVATAR)
    assert.equal(row.label, '写作鲸') // 其它字段不变
    assert.equal(row.attached, false)
    assert.equal(typeof row.unread, 'number')

    // 落盘到 contacts.json 的行上（不是账号里）
    assert.equal(contactRow(dir, acc.chatId).avatar, AVATAR)
    assert.equal(contactRow(dir, acc.chatId).label, '写作鲸')

    // 只改联系人，不碰账号头像
    assert.equal(sync.body.doc.account.avatar, '')
  } finally {
    await relay.close()
  }
})

test('联系人头像：空串和 null 都能清空', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await makeAccount(base)
    const p = `/accounts/${acc.accountId}/contacts/${acc.chatId}/profile`

    await post(base, p, { avatar: AVATAR }, acc.token)
    let sync = await get(base, '/sync', acc.token)
    assert.equal(syncContact(sync.body, acc.chatId).avatar, AVATAR)

    const clear = await post(base, p, { avatar: '' }, acc.token)
    assert.equal(clear.status, 200)
    assert.equal(clear.body.avatar, '')
    sync = await get(base, '/sync', acc.token)
    assert.equal(syncContact(sync.body, acc.chatId).avatar, '')

    // null 同样清空
    await post(base, p, { avatar: AVATAR }, acc.token)
    const clearNull = await post(base, p, { avatar: null }, acc.token)
    assert.equal(clearNull.status, 200)
    assert.equal(clearNull.body.avatar, '')
    sync = await get(base, '/sync', acc.token)
    assert.equal(syncContact(sync.body, acc.chatId).avatar, '')
  } finally {
    await relay.close()
  }
})

test('联系人头像校验复用账号那套：坏前缀 / 超 200KB / 非字符串 → invalid_avatar', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await makeAccount(base)
    const p = `/accounts/${acc.accountId}/contacts/${acc.chatId}/profile`
    await post(base, p, { avatar: AVATAR }, acc.token)

    const bads = [
      'data:image/gif;base64,AAAA',
      'http://example.com/a.png',
      'data:image/png;base64,not base64!!',
      123,
      avatarOfBytes(AVATAR_MAX + 1),
    ]
    for (const avatar of bads) {
      const res = await post(base, p, { avatar }, acc.token)
      assert.equal(res.status, 400, `应拒绝：${String(avatar).slice(0, 40)}`)
      assert.equal(res.body.code, 'invalid_avatar')
    }
    // 拒绝不覆盖已存的那张
    assert.equal(contactRow(dir, acc.chatId).avatar, AVATAR)

    // 正好 200KB 收（jpeg / webp 前缀和账号头像一样放行）
    const exact = avatarOfBytes(AVATAR_MAX)
    const ok = await post(base, p, { avatar: exact }, acc.token)
    assert.equal(ok.status, 200)
    const webp = await post(base, p, { avatar: 'data:image/webp;base64,AAAA' }, acc.token)
    assert.equal(webp.status, 200)
    assert.equal(webp.body.avatar, 'data:image/webp;base64,AAAA')
  } finally {
    await relay.close()
  }
})

// ── 归属校验 ───────────────────────────────────────────

test('归属：别人的 token / 别人的 chatId 403，不存在与已软删 404，无 token 401', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const a = await makeAccount(base, { nickname: '甲' })
    const b = await makeAccount(base, { nickname: '乙' })

    // 乙拿自己的 token 改甲的联系人（路径里是甲的账号）
    const crossAccount = await post(
      base,
      `/accounts/${a.accountId}/contacts/${a.chatId}/profile`,
      { avatar: AVATAR },
      b.token,
    )
    assert.equal(crossAccount.status, 403)
    assert.equal(crossAccount.body.code, 'forbidden_owner')

    // 甲用自己的 token，把路径写自己的账号、chatId 填乙的
    const crossChat = await post(
      base,
      `/accounts/${a.accountId}/contacts/${b.chatId}/profile`,
      { avatar: AVATAR },
      a.token,
    )
    assert.equal(crossChat.status, 403)
    assert.equal(crossChat.body.code, 'forbidden_owner')

    // 谁的都不是
    const missing = await post(
      base,
      `/accounts/${a.accountId}/contacts/99999999/profile`,
      { avatar: AVATAR },
      a.token,
    )
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'contact_not_found')

    // 没 token / 坏 token
    assert.equal(
      (await post(base, `/accounts/${a.accountId}/contacts/${a.chatId}/profile`, { avatar: AVATAR })).status,
      401,
    )
    assert.equal(
      (await post(base, `/accounts/${a.accountId}/contacts/${a.chatId}/profile`, { avatar: AVATAR }, 'bad')).status,
      401,
    )

    // 软删的联系人按不存在处理（404），号还在、头像也不偷偷改
    const gone = await makeAccount(base, { nickname: '丙' })
    await del(base, `/accounts/${gone.accountId}/contacts/${gone.chatId}`, gone.token)
    const deleted = await post(
      base,
      `/accounts/${gone.accountId}/contacts/${gone.chatId}/profile`,
      { avatar: AVATAR },
      gone.token,
    )
    assert.equal(deleted.status, 404)
    assert.equal(deleted.body.code, 'contact_not_found')
    assert.equal(contactRow(dir, gone.chatId).avatar, '')

    // 以上都被拒，甲、乙的记录一点没动
    assert.equal(contactRow(dir, a.chatId).avatar, '')
    assert.equal(contactRow(dir, b.chatId).avatar, '')
  } finally {
    await relay.close()
  }
})

// ── 老存档迁移 ─────────────────────────────────────────

test('老联系人没有 avatar 字段：/sync 读出空串，启动时补进存档', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const acc = await makeAccount(first.base)
  await first.relay.close()

  // 模拟旧版本存档：手动删掉 avatar 字段
  const file = path.join(dir, 'contacts.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const row of doc.rows) delete row.avatar
  fs.writeFileSync(file, JSON.stringify(doc, null, 2))

  const second = await startRelay(dir)
  try {
    // token 还在 accounts.json 里，不用重新登录
    const sync = await get(second.base, '/sync', acc.token)
    assert.equal(sync.status, 200)
    assert.equal(syncContact(sync.body, acc.chatId).avatar, '')

    // 迁移写回：字段补上了，值还是空串
    assert.equal(contactRow(dir, acc.chatId).avatar, '')

    // 迁移完还能正常改
    const set = await post(
      second.base,
      `/accounts/${acc.accountId}/contacts/${acc.chatId}/profile`,
      { avatar: AVATAR },
      acc.token,
    )
    assert.equal(set.status, 200)
    assert.equal(contactRow(dir, acc.chatId).avatar, AVATAR)
  } finally {
    await second.relay.close()
  }
})

test('重启后联系人头像还在（头像跟着账号走，不靠本机）', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const acc = await makeAccount(first.base)
  await post(
    first.base,
    `/accounts/${acc.accountId}/contacts/${acc.chatId}/profile`,
    { avatar: AVATAR },
    acc.token,
  )
  await first.relay.close()

  const second = await startRelay(dir)
  try {
    const sync = await get(second.base, '/sync', acc.token)
    assert.equal(syncContact(sync.body, acc.chatId).avatar, AVATAR)
  } finally {
    await second.relay.close()
  }
})

test('没传 avatar 字段：200 且不改（缺字段不是清空）', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const acc = await makeAccount(base)
    const p = `/accounts/${acc.accountId}/contacts/${acc.chatId}/profile`
    await post(base, p, { avatar: AVATAR }, acc.token)

    const res = await post(base, p, {}, acc.token)
    assert.equal(res.status, 200)
    assert.equal(res.body.avatar, AVATAR)
    assert.equal(contactRow(dir, acc.chatId).avatar, AVATAR)
  } finally {
    await relay.close()
  }
})
