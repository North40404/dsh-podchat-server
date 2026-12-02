// 群资料（群名 + 群头像）：POST /accounts/:id/groups/:groupId/profile、/sync 下发、老存档迁移。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-group-profile-'))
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

/** 注册账号 + 建联系人。 */
async function makeAccount(base, { nickname = '北方', chats = 2 } = {}) {
  const reg = await post(base, '/register', { nickname, password: '12345678' })
  assert.equal(reg.status, 200)
  const accountId = reg.body.accountId
  const token = reg.body.token
  const chatIds = []
  for (let i = 0; i < chats; i += 1) {
    const made = await post(base, `/accounts/${accountId}/contacts`, { label: `${nickname}的助手${i + 1}` }, token)
    assert.equal(made.status, 200)
    chatIds.push(made.body.chatId)
  }
  return { accountId, token, chatIds, nickname }
}

async function makeGroup(base, owner, name = '三个臭皮匠') {
  const res = await post(base, `/accounts/${owner.accountId}/groups`, { name, members: owner.chatIds }, owner.token)
  assert.equal(res.status, 200)
  return res.body.groupId
}

function groupRow(dir, groupId) {
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'groups.json'), 'utf8'))
  return doc.groups[groupId]
}

function syncGroup(syncBody, groupId) {
  return syncBody.doc.groups.find((g) => g.groupId === groupId)
}

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const AVATAR = `data:image/png;base64,${PNG_BASE64}`
const AVATAR_MAX = 200 * 1024

function avatarOfBytes(size) {
  return `data:image/png;base64,${Buffer.alloc(size).toString('base64')}`
}

// ── 群名 ───────────────────────────────────────────────

test('群主改群名：返回新名，/sync 与群列表都看到，头像不动', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await makeAccount(base)
    const groupId = await makeGroup(base, owner, '旧群名')
    const p = `/accounts/${owner.accountId}/groups/${groupId}/profile`

    const res = await post(base, p, { name: '  新群名  ' }, owner.token)
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, groupId, name: '新群名', avatar: '' })

    const sync = await get(base, '/sync', owner.token)
    const row = syncGroup(sync.body, groupId)
    assert.equal(row.name, '新群名')
    assert.equal(row.avatar, '') // 没传头像，保持默认
    // 其它字段保持原样
    assert.equal(row.groupId, groupId)
    assert.equal(typeof row.unread, 'number')
    assert.equal(typeof row.lastSeq, 'number')

    // 群列表接口也带新名字和新字段
    const list = await get(base, `/accounts/${owner.accountId}/groups`, owner.token)
    assert.equal(list.body.groups[0].name, '新群名')
    assert.equal(list.body.groups[0].avatar, '')

    // 落盘
    assert.equal(groupRow(dir, groupId).name, '新群名')
  } finally {
    await relay.close()
  }
})

// ── 群头像 ─────────────────────────────────────────────

test('群主改群头像：/sync 看到；空串与 null 都能清空；只传头像时群名不变', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await makeAccount(base)
    const groupId = await makeGroup(base, owner, '不动的群名')
    const p = `/accounts/${owner.accountId}/groups/${groupId}/profile`

    const set = await post(base, p, { avatar: AVATAR }, owner.token)
    assert.equal(set.status, 200)
    assert.equal(set.body.avatar, AVATAR)
    assert.equal(set.body.name, '不动的群名')

    let sync = await get(base, '/sync', owner.token)
    assert.equal(syncGroup(sync.body, groupId).avatar, AVATAR)
    assert.equal(syncGroup(sync.body, groupId).name, '不动的群名')

    // 空串清空
    const clear = await post(base, p, { avatar: '' }, owner.token)
    assert.equal(clear.status, 200)
    assert.equal(clear.body.avatar, '')
    sync = await get(base, '/sync', owner.token)
    assert.equal(syncGroup(sync.body, groupId).avatar, '')

    // null 同样清空
    await post(base, p, { avatar: AVATAR }, owner.token)
    const clearNull = await post(base, p, { avatar: null }, owner.token)
    assert.equal(clearNull.status, 200)
    assert.equal(clearNull.body.avatar, '')
    sync = await get(base, '/sync', owner.token)
    assert.equal(syncGroup(sync.body, groupId).avatar, '')

    // webp 前缀也放行
    const webp = await post(base, p, { avatar: 'data:image/webp;base64,AAAA' }, owner.token)
    assert.equal(webp.status, 200)
    assert.equal(groupRow(dir, groupId).avatar, 'data:image/webp;base64,AAAA')
  } finally {
    await relay.close()
  }
})

// ── 权限 ───────────────────────────────────────────────

test('非群主改 → 403 not_group_owner；无 token 401；路径账号不对 403', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await makeAccount(base, { nickname: '北方' })
    const outsider = await makeAccount(base, { nickname: '南方' })
    const groupId = await makeGroup(base, owner)

    // 南方自己的账号下改北方的群（不是群主）
    const res = await post(
      base,
      `/accounts/${outsider.accountId}/groups/${groupId}/profile`,
      { name: '篡改' },
      outsider.token,
    )
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'not_group_owner')

    // 即使把南方拉进群（account 成员），仍然不是群主
    relay.store.addGroupAccountMember(groupId, { accountId: outsider.accountId, name: '南方' })
    const member = await post(
      base,
      `/accounts/${outsider.accountId}/groups/${groupId}/profile`,
      { name: '篡改' },
      outsider.token,
    )
    assert.equal(member.status, 403)
    assert.equal(member.body.code, 'not_group_owner')

    // 路径里写别人的 accountId
    const crossPath = await post(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/profile`,
      { name: '篡改' },
      outsider.token,
    )
    assert.equal(crossPath.status, 403)

    // 没 token
    const anon = await post(base, `/accounts/${owner.accountId}/groups/${groupId}/profile`, { name: '篡改' })
    assert.equal(anon.status, 401)

    // 以上都没改到群
    assert.equal(groupRow(dir, groupId).name, '三个臭皮匠')
  } finally {
    await relay.close()
  }
})

test('群不存在 / 已解散 → 404 group_not_found', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await makeAccount(base)

    const missing = await post(
      base,
      `/accounts/${owner.accountId}/groups/g99999999/profile`,
      { name: '无主群' },
      owner.token,
    )
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'group_not_found')

    const groupId = await makeGroup(base, owner)
    const gone = await del(base, `/accounts/${owner.accountId}/groups/${groupId}`, owner.token)
    assert.equal(gone.status, 200)

    const deleted = await post(
      base,
      `/accounts/${owner.accountId}/groups/${groupId}/profile`,
      { name: '已解散' },
      owner.token,
    )
    assert.equal(deleted.status, 404)
    assert.equal(deleted.body.code, 'group_not_found')
  } finally {
    await relay.close()
  }
})

// ── 校验 ───────────────────────────────────────────────

test('非法头像 → invalid_avatar；非法群名 → invalid_name；失败的请求一项都不写', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await makeAccount(base)
    const groupId = await makeGroup(base, owner, '原名')
    const p = `/accounts/${owner.accountId}/groups/${groupId}/profile`

    const badAvatars = [
      'data:image/gif;base64,AAAA',
      'http://example.com/a.png',
      'data:image/png;base64,not base64!!',
      123,
      avatarOfBytes(AVATAR_MAX + 1),
    ]
    for (const avatar of badAvatars) {
      const res = await post(base, p, { avatar }, owner.token)
      assert.equal(res.status, 400, `应拒绝头像：${String(avatar).slice(0, 40)}`)
      assert.equal(res.body.code, 'invalid_avatar')
    }

    const badNames = ['', '   ', '好'.repeat(33), null]
    for (const name of badNames) {
      const res = await post(base, p, { name }, owner.token)
      assert.equal(res.status, 400, `应拒绝群名：${String(name).slice(0, 10)}`)
      assert.equal(res.body.code, 'invalid_name')
    }

    // 一次请求里同时带好名字 + 坏头像 → 名字也不能写进去
    const mixed = await post(base, p, { name: '想改的名', avatar: 'data:image/gif;base64,AAAA' }, owner.token)
    assert.equal(mixed.status, 400)
    assert.equal(mixed.body.code, 'invalid_avatar')
    assert.equal(groupRow(dir, groupId).name, '原名')

    // 坏名字 + 好头像 → 头像也不能写进去
    const mixed2 = await post(base, p, { name: '   ', avatar: AVATAR }, owner.token)
    assert.equal(mixed2.status, 400)
    assert.equal(mixed2.body.code, 'invalid_name')
    assert.equal(groupRow(dir, groupId).avatar, '')

    // 边界：32 字正好收，33 字已在上面的 badNames 里拒过
    const exact = await post(base, p, { name: '好'.repeat(32) }, owner.token)
    assert.equal(exact.status, 200)
    assert.equal(exact.body.name.length, 32)
  } finally {
    await relay.close()
  }
})

// ── 老存档迁移 ─────────────────────────────────────────

test('老群没有 avatar 字段：/sync 读出空串，启动时补进存档', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const owner = await makeAccount(first.base)
  const groupId = await makeGroup(first.base, owner)
  await first.relay.close()

  // 模拟旧版本存档：手动删掉 avatar 字段
  const file = path.join(dir, 'groups.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete doc.groups[groupId].avatar
  fs.writeFileSync(file, JSON.stringify(doc, null, 2))

  const second = await startRelay(dir)
  try {
    const sync = await get(second.base, '/sync', owner.token)
    assert.equal(sync.status, 200)
    const row = syncGroup(sync.body, groupId)
    assert.equal(row.avatar, '')
    assert.equal(row.name, '三个臭皮匠') // 老群名原样保留

    // 迁移写回：字段补上了，值还是空串
    assert.equal(groupRow(dir, groupId).avatar, '')

    // 迁移完还能正常改
    const set = await post(
      second.base,
      `/accounts/${owner.accountId}/groups/${groupId}/profile`,
      { name: '迁移后改的名', avatar: AVATAR },
      owner.token,
    )
    assert.equal(set.status, 200)
    assert.equal(groupRow(dir, groupId).name, '迁移后改的名')
    assert.equal(groupRow(dir, groupId).avatar, AVATAR)
  } finally {
    await second.relay.close()
  }
})

test('重启后群名与群头像都在；空 body 不改不报错', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  const owner = await makeAccount(first.base)
  const groupId = await makeGroup(first.base, owner, '旧名')
  await post(
    first.base,
    `/accounts/${owner.accountId}/groups/${groupId}/profile`,
    { name: '新名', avatar: AVATAR },
    owner.token,
  )

  // 空 body：200，返回当前值
  const noop = await post(first.base, `/accounts/${owner.accountId}/groups/${groupId}/profile`, {}, owner.token)
  assert.equal(noop.status, 200)
  assert.equal(noop.body.name, '新名')
  assert.equal(noop.body.avatar, AVATAR)
  await first.relay.close()

  const second = await startRelay(dir)
  try {
    const sync = await get(second.base, '/sync', owner.token)
    const row = syncGroup(sync.body, groupId)
    assert.equal(row.name, '新名')
    assert.equal(row.avatar, AVATAR)
  } finally {
    await second.relay.close()
  }
})
