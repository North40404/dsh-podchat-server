// 网盘 HTTP 接口（协议 3）：/info、上传/列表/分页/搜索、文件夹、配额、账号隔离、
// 分享到会话（/send 附件引用 + /files/:id 双 store 查找）、持久化、注销清理、旧路由 404。
//
// 全走 HTTP；只有「重启持久化」「注销清盘」直接看 relay.driveStore / 磁盘。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'
import { createDriveStore } from '../src/drive.js'
import { DEFAULTS, loadConfig } from '../src/config.js'

const MB = 1024 * 1024

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-drive-'))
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
    fileMaxBytes: 100 * MB,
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

async function patch(base, p, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { method: 'PATCH', headers, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}

async function del(base, p, token) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { method: 'DELETE', headers })
  return { status: res.status, body: await res.json() }
}

/** 上传网盘文件：body 裸字节，文件名走 x-file-name（URL 编码），文件夹走 x-folder-id。 */
async function uploadDrive(base, accountId, body, { token, name, folderId, contentType, uploaderChatId } = {}) {
  const headers = { 'Content-Type': contentType ?? 'application/octet-stream' }
  if (token) headers.Authorization = `Bearer ${token}`
  if (name !== undefined) headers['x-file-name'] = encodeURIComponent(name)
  if (folderId) headers['x-folder-id'] = folderId
  if (uploaderChatId) headers['x-uploader-chat-id'] = uploaderChatId
  const res = await fetch(`${base}/accounts/${accountId}/drive/files`, { method: 'POST', headers, body })
  return { status: res.status, body: await res.json() }
}

/** chunked 上传（不带 Content-Length）：测「收完再判配额」那道闸。 */
function uploadDriveChunked(base, accountId, body, { token, name, folderId }) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${base}/accounts/${accountId}/drive/files`)
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'x-file-name': encodeURIComponent(name),
          ...(folderId ? { 'x-folder-id': folderId } : {}),
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          raw += chunk
        })
        res.on('end', () => {
          let parsed = null
          try {
            parsed = JSON.parse(raw)
          } catch {}
          resolve({ status: res.statusCode, body: parsed })
        })
      },
    )
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

async function readFileResponse(res) {
  if (res.status === 200) return { status: 200, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) }
  return { status: res.status, headers: res.headers, body: await res.json() }
}

async function downloadDrive(base, { accountId, fileId, token, byQuery = false }) {
  const headers = {}
  let url = `${base}/accounts/${accountId}/drive/files/${fileId}`
  if (byQuery) url += `?token=${encodeURIComponent(token)}`
  else headers.Authorization = `Bearer ${token}`
  return readFileResponse(await fetch(url, { headers }))
}

async function downloadViaFiles(base, fileId, token) {
  const url = `${base}/files/${fileId}?token=${encodeURIComponent(token)}`
  return readFileResponse(await fetch(url))
}

async function register(base, nickname = '北方') {
  const reg = await post(base, '/register', { nickname, password: '12345678' })
  assert.equal(reg.status, 200)
  return { accountId: reg.body.accountId, token: reg.body.token }
}

/** 一个账号 + 已接入的联系人（/send 与 /files 用） */
async function makeChat(base) {
  const account = await register(base)
  const contact = await post(base, `/accounts/${account.accountId}/contacts`, { label: '助手' }, account.token)
  assert.equal(contact.status, 200)
  const chatId = contact.body.chatId
  const bridge = await post(base, '/bridge/register', { name: '家里' }, account.token)
  assert.equal(bridge.status, 200)
  const bind = await post(base, `/accounts/${account.accountId}/contacts/${chatId}/bind`, {}, bridge.body.token)
  assert.equal(bind.status, 200)
  return { ...account, chatId, bridgeToken: bridge.body.token }
}

function roamingOf(dir, chatId) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'roaming', `${chatId}.json`), 'utf8'))
}

// ── 协议版本 / 旧群文件路由 ────────────────────────────

test('协议 3：/info.protocol = 3、版本 0.2.0；旧群文件路由全部 404', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const info = await getJson(base, '/info')
    assert.equal(info.status, 200)
    assert.equal(info.body.protocol, 3)
    assert.equal(info.body.version, '0.2.0')

    const owner = await makeChat(base)
    const group = await post(
      base,
      `/accounts/${owner.accountId}/groups`,
      { name: '旧群', members: [owner.chatId] },
      owner.token,
    )
    assert.equal(group.status, 200)
    const groupId = group.body.groupId

    // 群文件接口整体删除：路径不再匹配，统一 404 not_found
    const checks = [
      { method: 'GET', p: `/accounts/${owner.accountId}/groups/${groupId}/files` },
      { method: 'POST', p: `/accounts/${owner.accountId}/groups/${groupId}/files` },
      { method: 'GET', p: `/accounts/${owner.accountId}/groups/${groupId}/files/${'a'.repeat(32)}` },
      { method: 'DELETE', p: `/accounts/${owner.accountId}/groups/${groupId}/files/${'a'.repeat(32)}` },
    ]
    for (const { method, p } of checks) {
      const res = await fetch(base + p, { method, headers: { Authorization: `Bearer ${owner.token}` } })
      assert.equal(res.status, 404, `${method} ${p} 应该 404`)
      assert.equal((await res.json()).code, 'not_found')
    }
  } finally {
    await relay.close()
  }
})

// ── 上传 / 列表 / 下载 ─────────────────────────────────

test('网盘：上传→列表（字段/usage）→下载（头 + ?token=）→/files/:id 也能下', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await register(base)
    const content = Buffer.from('网盘第一份：你好，世界。\nsecond line\n')

    const up = await uploadDrive(base, owner.accountId, content, { token: owner.token, name: '报告 一.txt' })
    assert.equal(up.status, 200)
    assert.equal(up.body.ok, true)
    assert.ok(up.body.file, '响应应该包一层 file')
    const file = up.body.file
    assert.match(file.id, /^[0-9a-f]{32}$/)
    assert.equal(file.name, '报告 一.txt')
    assert.equal(file.size, content.length)
    assert.equal(file.mime, 'text/plain; charset=utf-8')
    assert.equal(file.folderId, null)
    assert.equal(file.uploader, owner.accountId)
    assert.equal(file.uploaderRole, 'app')
    assert.ok(Number.isInteger(file.createdAt))
    assert.equal(file.createdAt, file.updatedAt)

    // 字节落盘：drive/<accountId>/<fileId>；drive.db 建出来了；incoming 没残渣
    assert.equal(fs.existsSync(path.join(dir, 'drive', owner.accountId, file.id)), true)
    assert.equal(fs.existsSync(path.join(dir, 'drive.db')), true)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    // 列表：folder=null、folders=[]、usage 是 { usedBytes, quotaBytes }
    const list = await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)
    assert.equal(list.status, 200)
    assert.equal(list.body.ok, true)
    assert.equal(list.body.folder, null)
    assert.deepEqual(list.body.folders, [])
    assert.equal(list.body.files.length, 1)
    assert.deepEqual(list.body.files[0], file)
    assert.deepEqual(list.body.usage, { usedBytes: content.length, quotaBytes: 50 * MB })
    assert.equal(list.body.nextCursor, null)

    // 下载：Authorization 头 + ?token= 两种都行
    const byHeader = await downloadDrive(base, { accountId: owner.accountId, fileId: file.id, token: owner.token })
    assert.equal(byHeader.status, 200)
    assert.equal(byHeader.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(byHeader.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''/)
    assert.ok(byHeader.headers.get('content-disposition').includes(encodeURIComponent('报告 一.txt')))
    assert.ok(byHeader.buf.equals(content))

    const byQuery = await downloadDrive(base, {
      accountId: owner.accountId,
      fileId: file.id,
      token: owner.token,
      byQuery: true,
    })
    assert.equal(byQuery.status, 200)
    assert.ok(byQuery.buf.equals(content))

    // /files/:id 第二 store：聊天缓冲里没有就查网盘
    const viaFiles = await downloadViaFiles(base, file.id, owner.token)
    assert.equal(viaFiles.status, 200)
    assert.ok(viaFiles.buf.equals(content))

    // 网盘文件下载不删、不过期
    assert.equal((await downloadDrive(base, { accountId: owner.accountId, fileId: file.id, token: owner.token })).status, 200)
    assert.equal((await getJson(base, `/accounts/${owner.accountId}/drive`, owner.token)).body.files.length, 1)
  } finally {
    await relay.close()
  }
})

test('网盘：空文件、mime 只看扩展名、x-folder-id 指定文件夹', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await register(base)
    const folder = await post(base, `/accounts/${owner.accountId}/drive/folders`, { name: '收件箱' }, owner.token)
    assert.equal(folder.status, 200)
    const folderId = folder.body.folder.id

    // 客户端声明 image/png 不算数，名字是 .zzz 就 octet-stream
    const unknown = await uploadDrive(base, owner.accountId, Buffer.from('zzz'), {
      token: owner.token,
      name: 'payload.zzz',
      folderId,
      contentType: 'image/png',
    })
    assert.equal(unknown.status, 200)
    assert.equal(unknown.body.file.mime, 'application/octet-stream')
    assert.equal(unknown.body.file.folderId, folderId)

    // 空文件也允许（0 字节）
    const empty = await uploadDrive(base, owner.accountId, Buffer.alloc(0), { token: owner.token, name: 'empty.txt' })
    assert.equal(empty.status, 200)
    assert.equal(empty.body.file.size, 0)

    const list = await getJson(base, `/accounts/${owner.accountId}/drive?folder=${folderId}`, owner.token)
    assert.equal(list.body.folder.id, folderId)
    assert.equal(list.body.folder.fileCount, 1)
    assert.deepEqual(list.body.files.map((f) => f.name), ['payload.zzz'])
  } finally {
    await relay.close()
  }
})

// ── 文件夹 ─────────────────────────────────────────────

test('网盘：文件夹建/改名/移动/防环、文件移动、删文件夹 move 与 purge', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await register(base)
    const baseUrl = `/accounts/${owner.accountId}/drive`

    const created = await post(base, `${baseUrl}/folders`, { name: '项目资料' }, owner.token)
    assert.equal(created.status, 200)
    const root = created.body.folder
    assert.match(root.id, /^[0-9a-f]{32}$/)
    assert.equal(root.name, '项目资料')
    assert.equal(root.parentId, null)
    assert.equal(root.fileCount, 0)

    const sub = await post(base, `${baseUrl}/folders`, { name: '2026-12', parentId: root.id }, owner.token)
    assert.equal(sub.status, 200)
    assert.equal(sub.body.folder.parentId, root.id)

    const a = await uploadDrive(base, owner.accountId, Buffer.from('aaa'), {
      token: owner.token,
      name: 'a.txt',
      folderId: root.id,
    })
    const b = await uploadDrive(base, owner.accountId, Buffer.from('bbb'), {
      token: owner.token,
      name: 'b.txt',
      folderId: sub.body.folder.id,
    })
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)

    // 当前层的 folders/files
    const inRoot = await getJson(base, `${baseUrl}?folder=${root.id}`, owner.token)
    assert.equal(inRoot.body.folder.name, '项目资料')
    assert.deepEqual(inRoot.body.folders.map((f) => f.name), ['2026-12'])
    assert.deepEqual(inRoot.body.files.map((f) => f.name), ['a.txt'])

    // 改名 + 移到根
    const renamed = await patch(base, `${baseUrl}/folders/${root.id}`, { name: '项目资料2' }, owner.token)
    assert.equal(renamed.status, 200)
    assert.equal(renamed.body.folder.name, '项目资料2')
    const movedFolder = await patch(base, `${baseUrl}/folders/${sub.body.folder.id}`, { parentId: null }, owner.token)
    assert.equal(movedFolder.status, 200)
    assert.equal(movedFolder.body.folder.parentId, null)
    // 空 body = 什么都不改
    const untouched = await patch(base, `${baseUrl}/folders/${root.id}`, {}, owner.token)
    assert.equal(untouched.status, 200)
    assert.equal(untouched.body.folder.name, '项目资料2')

    // 防环：移到自己 / 移到自己的子文件夹
    const selfCycle = await patch(base, `${baseUrl}/folders/${root.id}`, { parentId: root.id }, owner.token)
    assert.equal(selfCycle.status, 400)
    assert.equal(selfCycle.body.code, 'folder_cycle')
    await patch(base, `${baseUrl}/folders/${sub.body.folder.id}`, { parentId: root.id }, owner.token)
    const deepCycle = await patch(base, `${baseUrl}/folders/${root.id}`, { parentId: sub.body.folder.id }, owner.token)
    assert.equal(deepCycle.status, 400)
    assert.equal(deepCycle.body.code, 'folder_cycle')

    // 文件改名 / 移动
    const fileRenamed = await patch(base, `${baseUrl}/files/${a.body.file.id}`, { name: 'a2.txt' }, owner.token)
    assert.equal(fileRenamed.status, 200)
    assert.equal(fileRenamed.body.file.name, 'a2.txt')
    const fileMoved = await patch(base, `${baseUrl}/files/${a.body.file.id}`, { folderId: null }, owner.token)
    assert.equal(fileMoved.status, 200)
    assert.equal(fileMoved.body.file.folderId, null)

    // 删文件夹 mode=move：里面的文件移到根，子文件夹挂到上级
    const moved = await del(base, `${baseUrl}/folders/${root.id}?mode=move`, owner.token)
    assert.equal(moved.status, 200)
    assert.equal(moved.body.mode, 'move')
    assert.equal(moved.body.movedFiles, 0) // a 已经被移到根了
    const afterMove = await getJson(base, `${baseUrl}?folder=${sub.body.folder.id}`, owner.token)
    assert.equal(afterMove.body.folder.parentId, null)

    // 删文件夹 mode=purge：连同文件一起删
    const purge = await del(base, `${baseUrl}/folders/${sub.body.folder.id}?mode=purge`, owner.token)
    assert.equal(purge.status, 200)
    assert.equal(purge.body.deletedFiles, 1)
    const gone = await downloadDrive(base, { accountId: owner.accountId, fileId: b.body.file.id, token: owner.token })
    assert.equal(gone.status, 404)
    assert.equal(gone.body.code, 'file_not_found')

    // 非法 mode
    const again = await post(base, `${baseUrl}/folders`, { name: '再建' }, owner.token)
    const badMode = await del(base, `${baseUrl}/folders/${again.body.folder.id}?mode=nuke`, owner.token)
    assert.equal(badMode.status, 400)
    assert.equal(badMode.body.code, 'invalid_mode')
  } finally {
    await relay.close()
  }
})

// ── 分页 / 搜索 ────────────────────────────────────────

test('网盘：游标分页（默认 50 / 上限 200）、q 搜索、非法参数', async () => {
  const dir = tmpDir()
  let clock = 1_800_000_000_000
  const { relay, base } = await startRelay(dir, {}, { now: () => clock })
  try {
    const owner = await register(base)
    const baseUrl = `/accounts/${owner.accountId}/drive`
    const names = ['报告-1.txt', '报告-2.txt', '设计稿.pdf', '照片.png', '杂项.bin']
    for (const name of names) {
      clock += 1000
      const up = await uploadDrive(base, owner.accountId, Buffer.from(name), { token: owner.token, name })
      assert.equal(up.status, 200)
    }
    clock += 1000
    const folder = await post(base, `${baseUrl}/folders`, { name: '报告文件夹' }, owner.token)
    assert.equal(folder.status, 200)

    // 默认 limit=50：一页全给
    const all = await getJson(base, `${baseUrl}`, owner.token)
    assert.equal(all.body.files.length, 5)
    assert.deepEqual(all.body.files.map((f) => f.name), [...names].reverse())
    assert.equal(all.body.nextCursor, null)

    // limit=2 游标翻页
    const first = await getJson(base, `${baseUrl}?limit=2`, owner.token)
    assert.deepEqual(first.body.files.map((f) => f.name), ['杂项.bin', '照片.png'])
    assert.ok(first.body.nextCursor)
    const second = await getJson(base, `${baseUrl}?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`, owner.token)
    assert.deepEqual(second.body.files.map((f) => f.name), ['设计稿.pdf', '报告-2.txt'])
    const third = await getJson(base, `${baseUrl}?limit=2&cursor=${encodeURIComponent(second.body.nextCursor)}`, owner.token)
    assert.deepEqual(third.body.files.map((f) => f.name), ['报告-1.txt'])
    assert.equal(third.body.nextCursor, null)

    // limit 超过 200 按 200 处理；非数字 400
    const clamped = await getJson(base, `${baseUrl}?limit=999`, owner.token)
    assert.equal(clamped.status, 200)
    assert.equal(clamped.body.files.length, 5)
    const badLimit = await getJson(base, `${baseUrl}?limit=abc`, owner.token)
    assert.equal(badLimit.status, 400)
    assert.equal(badLimit.body.code, 'invalid_limit')
    const badCursor = await getJson(base, `${baseUrl}?cursor=not-a-cursor`, owner.token)
    assert.equal(badCursor.status, 400)
    assert.equal(badCursor.body.code, 'invalid_cursor')

    // q 搜索：只出文件（folders=[]），跨文件夹，忽略 folder 参数
    const search = await getJson(base, `${baseUrl}?q=${encodeURIComponent('报告')}`, owner.token)
    assert.equal(search.status, 200)
    assert.deepEqual(search.body.files.map((f) => f.name), ['报告-2.txt', '报告-1.txt'])
    assert.deepEqual(search.body.folders, [])
    assert.equal(search.body.folder, null)
  } finally {
    await relay.close()
  }
})

// ── 上限 / 配额 ────────────────────────────────────────

test('网盘：超过单文件上限 413 too_large；超配额 413 quota_exceeded（含 chunked）；删后恢复', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, { driveFileMaxBytes: 64, driveQuotaBytes: 100 })
  try {
    const owner = await register(base)
    const baseUrl = `/accounts/${owner.accountId}/drive`

    const tooBig = await uploadDrive(base, owner.accountId, Buffer.alloc(65, 1), { token: owner.token, name: 'big.bin' })
    assert.equal(tooBig.status, 413)
    assert.equal(tooBig.body.code, 'too_large')
    assert.match(tooBig.body.message, /上限/)

    const first = await uploadDrive(base, owner.accountId, Buffer.alloc(60, 2), { token: owner.token, name: 'a.bin' })
    assert.equal(first.status, 200)

    // 60 + 60 > 100：有 Content-Length 时提前挡
    const overflow = await uploadDrive(base, owner.accountId, Buffer.alloc(60, 3), { token: owner.token, name: 'b.bin' })
    assert.equal(overflow.status, 413)
    assert.equal(overflow.body.code, 'quota_exceeded')
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    // chunked（没有 Content-Length）：收完在事务里再判，必须挡住且不留 .part
    const chunked = await uploadDriveChunked(base, owner.accountId, Buffer.alloc(60, 4), {
      token: owner.token,
      name: 'chunked.bin',
    })
    assert.equal(chunked.status, 413)
    assert.equal(chunked.body.code, 'quota_exceeded')
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    const listed = await getJson(base, baseUrl, owner.token)
    assert.equal(listed.body.files.length, 1)
    assert.equal(listed.body.usage.usedBytes, 60)

    // 删掉后额度回收，同样大小的文件又能传
    assert.equal((await del(base, `${baseUrl}/files/${first.body.file.id}`, owner.token)).status, 200)
    const retry = await uploadDrive(base, owner.accountId, Buffer.alloc(60, 5), { token: owner.token, name: 'b.bin' })
    assert.equal(retry.status, 200)
    assert.equal((await getJson(base, baseUrl, owner.token)).body.usage.usedBytes, 60)
  } finally {
    await relay.close()
  }
})

// ── 账号隔离 / 权限 ────────────────────────────────────

test('网盘：u1 与 u2 隔离；桥接 token 同账号可用；无 token 401', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const u1 = await register(base, '北方')
    const u2 = await register(base, '南方')
    const mine = await uploadDrive(base, u1.accountId, Buffer.from('u1 的文件'), { token: u1.token, name: 'mine.txt' })
    const theirs = await uploadDrive(base, u2.accountId, Buffer.from('u2 的文件'), { token: u2.token, name: 'theirs.txt' })
    assert.equal(mine.status, 200)
    assert.equal(theirs.status, 200)

    // 路径账号与 token 不符 → 403
    const foreignPath = await getJson(base, `/accounts/${u2.accountId}/drive`, u1.token)
    assert.equal(foreignPath.status, 403)
    assert.equal(foreignPath.body.code, 'forbidden_owner')

    // 各看各的盘
    const list1 = await getJson(base, `/accounts/${u1.accountId}/drive`, u1.token)
    assert.deepEqual(list1.body.files.map((f) => f.name), ['mine.txt'])
    assert.equal(list1.body.usage.usedBytes, Buffer.byteLength('u1 的文件'))
    const list2 = await getJson(base, `/accounts/${u2.accountId}/drive`, u2.token)
    assert.deepEqual(list2.body.files.map((f) => f.name), ['theirs.txt'])

    // 拿别人的 file id 到自己账号路径下下载 → 403（文件不属于这个账号）
    const crossDownload = await downloadDrive(base, {
      accountId: u1.accountId,
      fileId: theirs.body.file.id,
      token: u1.token,
    })
    assert.equal(crossDownload.status, 403)
    assert.equal(crossDownload.body.code, 'forbidden_owner')
    // /files/:id 同样要过归属校验
    const crossFiles = await downloadViaFiles(base, theirs.body.file.id, u1.token)
    assert.equal(crossFiles.status, 403)
    assert.equal(crossFiles.body.code, 'forbidden_owner')

    // 改/删别人的文件（在自己的路径下）→ 404；对方文件原样还在
    const crossPatch = await patch(base, `/accounts/${u1.accountId}/drive/files/${theirs.body.file.id}`, { name: 'x.txt' }, u1.token)
    assert.equal(crossPatch.status, 404)
    assert.equal(crossPatch.body.code, 'file_not_found')
    const crossDelete = await del(base, `/accounts/${u1.accountId}/drive/files/${theirs.body.file.id}`, u1.token)
    assert.equal(crossDelete.status, 404)
    assert.equal(
      (await downloadDrive(base, { accountId: u2.accountId, fileId: theirs.body.file.id, token: u2.token })).status,
      200,
    )

    // 同账号 bridge token：读写同一个盘，uploader_role=bridge
    const br = await post(base, '/bridge/register', { name: '家里' }, u1.token)
    assert.equal(br.status, 200)
    const byBridge = await uploadDrive(base, u1.accountId, Buffer.from('bridge 传的'), {
      token: br.body.token,
      name: 'from-bridge.txt',
    })
    assert.equal(byBridge.status, 200)
    assert.equal(byBridge.body.file.uploaderRole, 'bridge')
    const bridgeList = await getJson(base, `/accounts/${u1.accountId}/drive`, br.body.token)
    assert.equal(bridgeList.status, 200)
    assert.deepEqual(bridgeList.body.files.map((f) => f.name).sort(), ['from-bridge.txt', 'mine.txt'])

    // 没 token / 坏 token
    assert.equal((await getJson(base, `/accounts/${u1.accountId}/drive`)).status, 401)
    assert.equal((await getJson(base, `/accounts/${u1.accountId}/drive`, 'nope')).status, 401)
    const anonDownload = await fetch(`${base}/accounts/${u1.accountId}/drive/files/${mine.body.file.id}`)
    assert.equal(anonDownload.status, 401)
  } finally {
    await relay.close()
  }
})

// ── 分享到会话 ─────────────────────────────────────────

test('分享：/send 只带网盘 file id → 消息附件补齐元信息；/files/:id 下载；删后 404', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await makeChat(base)
    const content = Buffer.from('分享给会话的网盘文件')
    const up = await uploadDrive(base, owner.accountId, content, { token: owner.token, name: '分享.txt' })
    assert.equal(up.status, 200)
    const file = up.body.file

    // 客户端只带 id（还故意传了错的 name/size/mime）：中继按网盘元信息补齐
    const sent = await post(
      base,
      '/send',
      {
        kind: 'msg',
        chatId: owner.chatId,
        text: '看这个',
        attachments: [{ id: file.id, name: '骗人.exe', size: 1, mime: 'text/html' }],
      },
      owner.token,
    )
    assert.equal(sent.status, 200)

    const roaming = roamingOf(dir, owner.chatId)
    const attachment = roaming.messages.at(-1).attachments[0]
    assert.equal(attachment.id, file.id)
    assert.equal(attachment.name, '分享.txt')
    assert.equal(attachment.size, content.length)
    assert.equal(attachment.mime, 'text/plain; charset=utf-8')

    // 接收方（同账号）用 /files/:id 下载：先查聊天缓冲、再查网盘
    const down = await downloadViaFiles(base, file.id, owner.token)
    assert.equal(down.status, 200)
    assert.ok(down.buf.equals(content))

    // 群消息也能带网盘文件（群附件 scope 逻辑不碰网盘元数据）
    const group = await post(
      base,
      `/accounts/${owner.accountId}/groups`,
      { name: '分享群', members: [owner.chatId] },
      owner.token,
    )
    assert.equal(group.status, 200)
    const sentGroup = await post(
      base,
      '/send',
      { kind: 'group', chatId: group.body.groupId, text: '群里也发一份', attachments: [{ id: file.id }] },
      owner.token,
    )
    assert.equal(sentGroup.status, 200)
    const groupAttachment = roamingOf(dir, group.body.groupId).messages.at(-1).attachments[0]
    assert.equal(groupAttachment.name, '分享.txt')

    // 别人盘里的 file id 不能拿来发
    const stranger = await register(base, '南方')
    const strangerFile = await uploadDrive(base, stranger.accountId, Buffer.from('别人的'), {
      token: stranger.token,
      name: 'stranger.txt',
    })
    const denied = await post(
      base,
      '/send',
      { kind: 'msg', chatId: owner.chatId, text: '偷发', attachments: [{ id: strangerFile.body.file.id }] },
      owner.token,
    )
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'forbidden_owner')

    // bridge 带 x-uploader-chat-id：uploader 记 chatId；别人的 chatId → 403
    const byBridge = await uploadDrive(base, owner.accountId, Buffer.from('agent 记的'), {
      token: owner.bridgeToken,
      name: 'agent-note.txt',
      uploaderChatId: owner.chatId,
    })
    assert.equal(byBridge.status, 200)
    assert.equal(byBridge.body.file.uploader, owner.chatId)
    assert.equal(byBridge.body.file.uploaderRole, 'bridge')
    const strangerContact = await post(base, `/accounts/${stranger.accountId}/contacts`, {}, stranger.token)
    const foreignUploader = await uploadDrive(base, owner.accountId, Buffer.from('x'), {
      token: owner.bridgeToken,
      name: 'x.txt',
      uploaderChatId: strangerContact.body.chatId,
    })
    assert.equal(foreignUploader.status, 403)
    assert.equal(foreignUploader.body.code, 'forbidden_owner')

    // 网盘里删掉后：/files/:id 404（客户端据此显示“文件已删除”），消息本身还在
    assert.equal((await del(base, `/accounts/${owner.accountId}/drive/files/${file.id}`, owner.token)).status, 200)
    const gone = await downloadViaFiles(base, file.id, owner.token)
    assert.equal(gone.status, 404)
    assert.equal(gone.body.code, 'file_not_found')
    assert.equal(roamingOf(dir, owner.chatId).messages.at(-1).attachments[0].name, '分享.txt')
  } finally {
    await relay.close()
  }
})

// ── 持久化 / 注销 ──────────────────────────────────────

test('网盘：重启后元数据与字节都在，文件夹结构保留', async () => {
  const dir = tmpDir()
  const first = await startRelay(dir)
  let owner
  let file
  let folder
  try {
    owner = await register(first.base)
    const baseUrl = `/accounts/${owner.accountId}/drive`
    folder = (await post(first.base, `${baseUrl}/folders`, { name: '资料' }, owner.token)).body.folder
    file = (
      await uploadDrive(first.base, owner.accountId, Buffer.from('重启也要在'), {
        token: owner.token,
        name: 'keep.txt',
        folderId: folder.id,
      })
    ).body.file
  } finally {
    await first.relay.close()
  }

  const second = await startRelay(dir)
  try {
    // token 持久化，重启后直接用
    const list = await getJson(second.base, `/accounts/${owner.accountId}/drive`, owner.token)
    assert.equal(list.status, 200)
    assert.equal(list.body.folders.length, 1)
    assert.equal(list.body.folders[0].name, '资料')
    assert.equal(list.body.folders[0].fileCount, 1)
    const inFolder = await getJson(second.base, `/accounts/${owner.accountId}/drive?folder=${folder.id}`, owner.token)
    assert.deepEqual(inFolder.body.files.map((f) => f.name), ['keep.txt'])
    assert.equal(inFolder.body.usage.usedBytes, Buffer.byteLength('重启也要在'))

    const down = await downloadDrive(second.base, {
      accountId: owner.accountId,
      fileId: file.id,
      token: owner.token,
    })
    assert.equal(down.status, 200)
    assert.equal(down.buf.toString('utf8'), '重启也要在')
    assert.equal(fs.existsSync(path.join(dir, 'drive', owner.accountId, file.id)), true)
  } finally {
    await second.relay.close()
  }
})

test('注销账号：网盘元数据与磁盘文件一起清掉', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const owner = await register(base)
    const up = await uploadDrive(base, owner.accountId, Buffer.from('注销就没了'), { token: owner.token, name: 'bye.txt' })
    assert.equal(up.status, 200)
    const file = up.body.file
    const blobDir = path.join(dir, 'drive', owner.accountId)
    assert.equal(fs.existsSync(path.join(blobDir, file.id)), true)

    const deleted = await post(base, '/account/delete', { password: '12345678' }, owner.token)
    assert.equal(deleted.status, 200)

    assert.equal(relay.driveStore.getRawFile(file.id), null)
    assert.equal(fs.existsSync(blobDir), false)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'drive')), [])
  } finally {
    await relay.close()
  }
})

// ── 配置 ───────────────────────────────────────────────

test('配置：网盘默认值写入新 relay.json、老配置自动补默认、校验与绑定', async () => {
  const dir = tmpDir()

  // 旧群文件配置已从 DEFAULTS 删除（代码里不再定义/校验这些字段）
  assert.equal('groupCloudFileMaxBytes' in DEFAULTS, false)
  assert.equal('groupCloudQuotaBytes' in DEFAULTS, false)
  assert.equal('groupCloudFileTtlDays' in DEFAULTS, false)
  assert.equal(DEFAULTS.driveFileMaxBytes, 100 * MB)
  assert.equal(DEFAULTS.driveQuotaBytes, 1024 * MB)

  // ① 首次启动：新 relay.json 带上网盘两个默认值
  const fresh = path.join(dir, 'relay.json')
  const cfg = loadConfig(fresh)
  assert.equal(cfg.driveFileMaxBytes, 100 * MB)
  assert.equal(cfg.driveQuotaBytes, 1024 * MB)
  const written = JSON.parse(fs.readFileSync(fresh, 'utf8'))
  assert.equal(written.driveFileMaxBytes, 100 * MB)
  assert.equal(written.driveQuotaBytes, 1024 * MB)

  // ② 老 relay.json（没有这两个字段）→ 补默认值写回，已写的字段不动
  const old = path.join(dir, 'old.json')
  fs.writeFileSync(old, JSON.stringify({ port: 8801, adminKey: 'k', serverPassword: 'p' }))
  assert.equal(loadConfig(old).port, 8801)
  const writtenOld = JSON.parse(fs.readFileSync(old, 'utf8'))
  assert.equal(writtenOld.port, 8801)
  assert.equal(writtenOld.driveFileMaxBytes, 100 * MB)
  assert.equal(writtenOld.driveQuotaBytes, 1024 * MB)

  // ③ 单文件上限 > 账号总量：启动失败，并指出是哪个字段
  const tooBig = path.join(dir, 'too-big.json')
  fs.writeFileSync(
    tooBig,
    JSON.stringify({ port: 8802, adminKey: 'k', serverPassword: 'p', driveFileMaxBytes: 2048, driveQuotaBytes: 1024 }),
  )
  assert.throws(() => loadConfig(tooBig), /driveFileMaxBytes/)

  // ④ 类型写错也拦在启动时
  const badType = path.join(dir, 'bad-type.json')
  fs.writeFileSync(
    badType,
    JSON.stringify({ port: 8803, adminKey: 'k', serverPassword: 'p', driveQuotaBytes: '1073741824' }),
  )
  assert.throws(() => loadConfig(badType), /driveQuotaBytes/)

  // ⑤ 手搓 config（测试/嵌入）不带这两项时按默认值兜底
  const bare = createDriveStore({ dir: tmpDir() })
  try {
    assert.equal(bare.limits.maxBytes, 100 * MB)
    assert.equal(bare.limits.quotaBytes, 1024 * MB)
  } finally {
    bare.dispose()
  }

  // ⑥ relay.json 里的值真的绑到了 driveStore 上
  const wired = loadConfig(path.join(dir, 'wired.json'))
  wired.port = 0
  wired.host = '127.0.0.1'
  wired.dataDir = tmpDir()
  wired.serverPassword = null // 新生成的 relay.json 带随机注册密码，这里注册直接放开
  wired.driveFileMaxBytes = 128
  wired.driveQuotaBytes = 4096
  const relay = createRelay({ config: wired })
  try {
    assert.equal(relay.driveStore.limits.maxBytes, 128)
    assert.equal(relay.driveStore.limits.quotaBytes, 4096)
    await relay.listen()
    const owner = await register(`http://127.0.0.1:${relay.server.address().port}`)
    assert.ok(owner.accountId)
  } finally {
    await relay.close()
  }
})

// ── 错误码 / 边界 ──────────────────────────────────────

test('网盘：缺文件名 400、坏 id 404、无效 limit/cursor 400、坏转义 404、旧参数兼容', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await register(base)
    const baseUrl = `/accounts/${owner.accountId}/drive`

    // 缺少 x-file-name / 只有空白
    const noName = await uploadDrive(base, owner.accountId, Buffer.from('x'), { token: owner.token })
    assert.equal(noName.status, 400)
    assert.equal(noName.body.code, 'missing_file_name')
    const blank = await uploadDrive(base, owner.accountId, Buffer.from('x'), { token: owner.token, name: '   ' })
    assert.equal(blank.status, 400)
    assert.equal(blank.body.code, 'missing_file_name')

    // 文件夹不存在
    const badFolder = await uploadDrive(base, owner.accountId, Buffer.from('x'), {
      token: owner.token,
      name: 'x.txt',
      folderId: 'f'.repeat(32),
    })
    assert.equal(badFolder.status, 404)
    assert.equal(badFolder.body.code, 'folder_not_found')
    assert.equal((await getJson(base, `${baseUrl}?folder=${'f'.repeat(32)}`, owner.token)).body.code, 'folder_not_found')

    // 不存在的文件 / 坏 id / 坏转义
    const missing = await downloadDrive(base, { accountId: owner.accountId, fileId: 'f'.repeat(32), token: owner.token })
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'file_not_found')
    const badEscape = await downloadDrive(base, { accountId: owner.accountId, fileId: '%zz', token: owner.token })
    assert.equal(badEscape.status, 404)
    assert.equal(badEscape.body.code, 'file_not_found')
    const badFolderEscape = await patch(base, `${baseUrl}/folders/%zz`, { name: 'x' }, owner.token)
    assert.equal(badFolderEscape.status, 404)
    assert.equal(badFolderEscape.body.code, 'folder_not_found')

    // 改/删不存在的文件
    assert.equal((await patch(base, `${baseUrl}/files/${'f'.repeat(32)}`, { name: 'x' }, owner.token)).body.code, 'file_not_found')
    assert.equal((await del(base, `${baseUrl}/files/${'f'.repeat(32)}`, owner.token)).body.code, 'file_not_found')

    // 文件夹名为空 / 路径文件夹不存在
    assert.equal((await post(base, `${baseUrl}/folders`, { name: '  ' }, owner.token)).body.code, 'invalid_name')
    assert.equal(
      (await post(base, `${baseUrl}/folders`, { name: 'x', parentId: 'f'.repeat(32) }, owner.token)).body.code,
      'folder_not_found',
    )

    // 未声明 limit 的默认值 50：参数缺省/空串都按根目录
    const emptyFolderParam = await getJson(base, `${baseUrl}?folder=`, owner.token)
    assert.equal(emptyFolderParam.status, 200)
    assert.equal(emptyFolderParam.body.folder, null)
  } finally {
    await relay.close()
  }
})
