// 聊天文件入盘（POST /drive/import）：本人成功、他人 source_forbidden、过期/不存在
// source_not_found、配额/单文件上限、文件夹归属、bridge token、不产生消息。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'

const MB = 1024 * 1024

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-drive-import-'))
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
    fileMaxBytes: 10 * MB,
    fileBufferBytes: 10 * MB,
    fileBufferTtlMs: 60 * 60 * 1000,
    driveFileMaxBytes: 10 * MB,
    driveQuotaBytes: 50 * MB,
    roaming: { days: 7, messages: 500 },
    groupRoaming: { days: 7, messages: 500 },
    ...overrides,
  }
  const relay = createRelay({ config, ...relayOptions })
  const port = await relay.listen()
  return { relay, base: `http://127.0.0.1:${port}`, dir: dataDir }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function post(base, p, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}

async function getJson(base, p, token) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { headers })
  return { status: res.status, body: await res.json() }
}

async function readFileResponse(res) {
  if (res.status === 200) return { status: 200, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) }
  return { status: res.status, headers: res.headers, body: await res.json() }
}

/** 聊天文件上传（/upload，body 裸字节 + x-file-name） */
async function uploadChat(base, body, { token, name }) {
  const headers = { 'Content-Type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${base}/upload`, { method: 'POST', headers, body })
  return { status: res.status, body: await res.json() }
}

/** 下载（头或 ?token=） */
async function download(base, url, token, byQuery = false) {
  const headers = {}
  let target = base + url
  if (byQuery) target += `${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
  else headers.Authorization = `Bearer ${token}`
  return readFileResponse(await fetch(target, { headers }))
}

async function register(base, nickname = '北方') {
  const reg = await post(base, '/register', { nickname, password: '12345678' })
  assert.equal(reg.status, 200)
  return { accountId: reg.body.accountId, token: reg.body.token }
}

function importDrive(base, accountId, body, token) {
  return post(base, `/accounts/${accountId}/drive/import`, body, token)
}

function filesJson(dir) {
  const file = path.join(dir, 'files.json')
  if (!fs.existsSync(file)) return []
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

// ── 本人成功 ───────────────────────────────────────────

test('import：本人聊天附件 → 新网盘文件（服务端复制、不发消息、源文件不动）', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await register(base)
    // 建一个联系人只为确认「import 不产生消息」
    const contact = await post(base, `/accounts/${owner.accountId}/contacts`, {}, owner.token)
    assert.equal(contact.status, 200)
    const chatId = contact.body.chatId

    const content = Buffer.from('聊天里的报告，保存到网盘')
    const chat = await uploadChat(base, content, { token: owner.token, name: '聊天报告.txt' })
    assert.equal(chat.status, 200)
    assert.equal(chat.body.buffered, false)

    const imported = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, owner.token)
    assert.equal(imported.status, 200)
    assert.equal(imported.body.ok, true)
    assert.ok(imported.body.file, '响应应该包一层 file')
    const file = imported.body.file
    assert.match(file.id, /^[0-9a-f]{32}$/)
    assert.notEqual(file.id, chat.body.id) // 新 id，不是原地转正
    assert.equal(file.name, '聊天报告.txt')
    assert.equal(file.size, content.length)
    assert.equal(file.mime, 'text/plain; charset=utf-8')
    assert.equal(file.folderId, null)
    assert.equal(file.uploader, owner.accountId)
    assert.equal(file.uploaderRole, 'app')

    // 字节真的复制了一份到 drive/<accountId>/<fileId>，内容一致
    assert.equal(fs.existsSync(path.join(dir, 'drive', owner.accountId, file.id)), true)
    const down = await download(base, `/accounts/${owner.accountId}/drive/files/${file.id}`, owner.token)
    assert.equal(down.status, 200)
    assert.ok(down.buf.equals(content))

    // 原聊天文件不动：还能按 /files/:id 下载，且没有 downloadedAt / 删除排期
    const sourceStill = await download(base, `/files/${chat.body.id}`, owner.token, true)
    assert.equal(sourceStill.status, 200)
    assert.ok(sourceStill.buf.equals(content))
    assert.equal(filesJson(dir).length, 1)
    assert.equal(filesJson(dir)[0].downloadedAt, undefined)

    // 不产生消息：没有漫游文件、lastSeq 还是 0
    assert.equal(fs.existsSync(path.join(dir, 'roaming', `${chatId}.json`)), false)
    assert.equal(relay.store.lastSeq(chatId), 0)

    // 再 import 一次 = 再复制一份（新 id），两份独立
    const second = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, owner.token)
    assert.equal(second.status, 200)
    assert.notEqual(second.body.file.id, file.id)
    const list = await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)
    assert.equal(list.body.files.length, 2)
    assert.equal(list.body.usage.usedBytes, content.length * 2)
  } finally {
    await relay.close()
  }
})

test('import：bridge token 也能把本账号聊天文件存进同一个盘', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await register(base)
    const bridge = await post(base, '/bridge/register', { name: '家里' }, owner.token)
    assert.equal(bridge.status, 200)

    const chat = await uploadChat(base, Buffer.from('agent 传的聊天附件'), {
      token: bridge.body.token,
      name: 'from-agent.txt',
    })
    assert.equal(chat.status, 200)

    const imported = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, bridge.body.token)
    assert.equal(imported.status, 200)
    assert.equal(imported.body.file.uploaderRole, 'bridge')
    assert.equal(imported.body.file.name, 'from-agent.txt')

    // app 端能看到 bridge 存进来的文件
    const list = await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)
    assert.deepEqual(list.body.files.map((f) => f.name), ['from-agent.txt'])
  } finally {
    await relay.close()
  }
})

test('import：folderId 指定目标文件夹，列表里归位', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await register(base)
    const folder = await post(base, `/accounts/${owner.accountId}/drive/folders`, { name: '资料' }, owner.token)
    assert.equal(folder.status, 200)
    const folderId = folder.body.folder.id

    const chat = await uploadChat(base, Buffer.from('进文件夹'), { token: owner.token, name: 'doc.txt' })
    const imported = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id, folderId }, owner.token)
    assert.equal(imported.status, 200)
    assert.equal(imported.body.file.folderId, folderId)

    const inFolder = await getJson(base, `/accounts/${owner.accountId}/drive?folder=${folderId}`, owner.token)
    assert.deepEqual(inFolder.body.files.map((f) => f.name), ['doc.txt'])
    assert.equal(inFolder.body.folder.fileCount, 1)

    // 文件夹不存在 → folder_not_found（源文件不受影响）
    const missingFolder = await importDrive(
      base,
      owner.accountId,
      { sourceFileId: chat.body.id, folderId: 'f'.repeat(32) },
      owner.token,
    )
    assert.equal(missingFolder.status, 404)
    assert.equal(missingFolder.body.code, 'folder_not_found')
    assert.equal((await download(base, `/files/${chat.body.id}`, owner.token, true)).status, 200)
  } finally {
    await relay.close()
  }
})

// ── 他人 / 过期 / 不存在 ───────────────────────────────

test('import：别人的聊天文件 → 403 source_forbidden，且不从对方盘里复制', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const u1 = await register(base, '北方')
    const u2 = await register(base, '南方')

    const theirs = await uploadChat(base, Buffer.from('别人的文件'), { token: u2.token, name: 'private.txt' })
    assert.equal(theirs.status, 200)

    // u1 不能把 u2 的聊天文件存进自己的盘
    const denied = await importDrive(base, u1.accountId, { sourceFileId: theirs.body.id }, u1.token)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'source_forbidden')

    // 也不能借 u2 的账号路径（token 对不上先被挡）
    const wrongPath = await importDrive(base, u2.accountId, { sourceFileId: theirs.body.id }, u1.token)
    assert.equal(wrongPath.status, 403)
    assert.equal(wrongPath.body.code, 'forbidden_owner')

    // 本人可以存自己的
    const ok = await importDrive(base, u2.accountId, { sourceFileId: theirs.body.id }, u2.token)
    assert.equal(ok.status, 200)
  } finally {
    await relay.close()
  }
})

test('import：不存在的 sourceFileId / 缺参数 / 坏 id → source_not_found / invalid_source', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await register(base)

    const random = await importDrive(base, owner.accountId, { sourceFileId: 'f'.repeat(32) }, owner.token)
    assert.equal(random.status, 404)
    assert.equal(random.body.code, 'source_not_found')

    const missing = await importDrive(base, owner.accountId, {}, owner.token)
    assert.equal(missing.status, 400)
    assert.equal(missing.body.code, 'invalid_source')

    // 无 token / 坏 token
    assert.equal((await fetch(`${base}/accounts/${owner.accountId}/drive/import`, { method: 'POST' })).status, 401)
  } finally {
    await relay.close()
  }
})

test('import：过期的缓冲聊天文件 → 404 source_not_found，并顺手清掉', async () => {
  const dir = tmpDir()
  // fileBufferBytes=16：64 字节进缓冲；ttl=1ms 后过期
  const { relay, base } = await startRelay(dir, { fileBufferBytes: 16, fileBufferTtlMs: 1 })
  try {
    const owner = await register(base)
    const chat = await uploadChat(base, Buffer.alloc(64, 7), { token: owner.token, name: 'tmp.bin' })
    assert.equal(chat.status, 200)
    assert.equal(chat.body.buffered, true)

    await sleep(20) // 等过 ttl

    const imported = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, owner.token)
    assert.equal(imported.status, 404)
    assert.equal(imported.body.code, 'source_not_found')

    // 过期文件被顺手清掉：元数据 + 磁盘都不留
    assert.equal(filesJson(dir).length, 0)
    assert.equal(fs.existsSync(path.join(dir, 'buffer', chat.body.id)), false)
    assert.equal((await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)).body.files.length, 0)
  } finally {
    await relay.close()
  }
})

test('import：未过期的缓冲文件可以入盘，聊天缓冲的 TTL 不受影响', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, { fileBufferBytes: 16, fileBufferTtlMs: 60_000 })
  try {
    const owner = await register(base)
    const chat = await uploadChat(base, Buffer.alloc(64, 8), { token: owner.token, name: 'buffered.bin' })
    assert.equal(chat.body.buffered, true)

    const imported = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, owner.token)
    assert.equal(imported.status, 200)
    assert.equal(imported.body.file.size, 64)
    assert.equal(imported.body.file.mime, 'application/octet-stream')

    // 源缓冲文件仍在（import 不消费它），副本是永久的
    assert.equal(fs.existsSync(path.join(dir, 'buffer', chat.body.id)), true)
    assert.equal((await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)).body.files.length, 1)
  } finally {
    await relay.close()
  }
})

// ── 配额 / 单文件上限 ──────────────────────────────────

test('import：目标盘配额满 → 413 quota_exceeded；源聊天文件不受影响', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, { driveFileMaxBytes: 100, driveQuotaBytes: 100 })
  try {
    const owner = await register(base)
    const content = Buffer.alloc(60, 3)
    const chat = await uploadChat(base, content, { token: owner.token, name: 'a.bin' })
    assert.equal(chat.status, 200)

    const first = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, owner.token)
    assert.equal(first.status, 200)

    // 再来一份 60：60 + 60 > 100
    const overflow = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, owner.token)
    assert.equal(overflow.status, 413)
    assert.equal(overflow.body.code, 'quota_exceeded')
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    // 盘里只有一份，聊天源文件照样能下
    assert.equal((await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)).body.usage.usedBytes, 60)
    assert.equal((await download(base, `/files/${chat.body.id}`, owner.token, true)).status, 200)
  } finally {
    await relay.close()
  }
})

test('import：聊天文件超过网盘单文件上限 → 413 too_large，不入盘', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, { driveFileMaxBytes: 16, driveQuotaBytes: 1024 })
  try {
    const owner = await register(base)
    const chat = await uploadChat(base, Buffer.alloc(64, 9), { token: owner.token, name: 'big.bin' })
    assert.equal(chat.status, 200)

    const imported = await importDrive(base, owner.accountId, { sourceFileId: chat.body.id }, owner.token)
    assert.equal(imported.status, 413)
    assert.equal(imported.body.code, 'too_large')
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])
    assert.equal((await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)).body.files.length, 0)
  } finally {
    await relay.close()
  }
})
