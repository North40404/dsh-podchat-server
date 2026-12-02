// 云端群文件（P4.3）：上传 / 列表 / 下载 / 删除 / 配额 / 过期 / 群解散 / 配置。
//
// 全走 HTTP（只有「过期清扫」直接调 relay.cloudStore.sweep()：靠注入时钟推进 30 天，
// 不想真等 10 分钟）。群成员/账号用和 groups.test.js 同一套 fixture。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'
import { createCloudFileStore } from '../src/cloud-files.js'
import { loadConfig } from '../src/config.js'

const MB = 1024 * 1024
const DAY = 86_400_000

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-cloud-'))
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
    roaming: { days: 7, messages: 500 },
    groupRoaming: { days: 7, messages: 500 },
    groupCloudFileMaxBytes: 10 * MB,
    groupCloudQuotaBytes: 50 * MB,
    groupCloudFileTtlDays: 30,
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

async function del(base, p, token) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + p, { method: 'DELETE', headers })
  return { status: res.status, body: await res.json() }
}

/** 上传云端群文件：body 裸字节，文件名走 x-file-name（URL 编码）。上传响应永远是 JSON。 */
async function cloudUpload(base, accountId, groupId, body, { token, name, contentType } = {}) {
  const headers = { 'Content-Type': contentType ?? 'application/octet-stream' }
  if (token) headers.Authorization = `Bearer ${token}`
  if (name !== undefined) headers['x-file-name'] = encodeURIComponent(name)
  const res = await fetch(`${base}/accounts/${accountId}/groups/${groupId}/files`, {
    method: 'POST',
    headers,
    body,
  })
  return { status: res.status, body: await res.json() }
}

function cloudPath(accountId, groupId, fileId) {
  return `/accounts/${accountId}/groups/${groupId}/files/${fileId}`
}

/** 下载：byQuery=true 走 ?token=（浏览器 <a download> 的方式），否则走 Authorization 头。 */
async function cloudDownload(base, { accountId, groupId, fileId, token, byQuery = false }) {
  const headers = {}
  let url = base + cloudPath(accountId, groupId, fileId)
  if (byQuery) url += `?token=${encodeURIComponent(token)}`
  else headers.Authorization = `Bearer ${token}`
  const res = await fetch(url, { headers })
  if (res.status !== 200) return { status: res.status, body: await res.json() }
  return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) }
}

/** 不带 token 的裸请求：只用来断言 401。 */
async function rawGet(url) {
  const res = await fetch(url)
  return { status: res.status, body: await res.json() }
}

/**
 * chunked 上传（不带 Content-Length）：用来测「收完再判配额」那道闸——
 * fetch 发 Buffer 会自带长度，走不到这条路径。
 */
function cloudUploadChunked(base, accountId, groupId, body, { token, name }) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${base}/accounts/${accountId}/groups/${groupId}/files`)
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

/** 一个账号 + 若干联系人 + 一个群（群主是唯一 account 成员）。 */
async function makeGroup(base, { nickname = '北方', chats = 2 } = {}) {
  const reg = await post(base, '/register', { nickname, password: '12345678' })
  assert.equal(reg.status, 200)
  const { accountId, token } = reg.body

  const chatIds = []
  for (let i = 0; i < chats; i += 1) {
    const made = await post(base, `/accounts/${accountId}/contacts`, { label: `助手${i + 1}` }, token)
    assert.equal(made.status, 200)
    chatIds.push(made.body.chatId)
  }

  const group = await post(base, `/accounts/${accountId}/groups`, { name: '云文件群', members: chatIds }, token)
  assert.equal(group.status, 200)
  return { accountId, token, chatIds, groupId: group.body.groupId, nickname }
}

function cloudMeta(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'cloud-files.json'), 'utf8'))
}

// ── 上传 / 列表 / 下载 / 删除 ────────────────────────────

test('云端群文件：上传、列表（倒序 + 额度）、下载、删除（含 ?token=）', async () => {
  const dir = tmpDir()
  // 注入时钟：让两份文件的 uploadedAt 分得开，倒序判断才可靠
  let clock = 1_800_000_000_000
  const { relay, base } = await startRelay(dir, {}, { now: () => clock })
  try {
    const owner = await makeGroup(base)
    const filesUrl = `/accounts/${owner.accountId}/groups/${owner.groupId}/files`

    clock += 1000
    const first = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('第一份报告'), {
      token: owner.token,
      name: '报告 一.txt',
    })
    assert.equal(first.status, 200)
    assert.equal(first.body.ok, true)
    assert.match(first.body.id, /^[0-9a-f]{32}$/) // 和聊天附件同一套 id 形状
    assert.equal(first.body.name, '报告 一.txt')
    assert.equal(first.body.size, Buffer.from('第一份报告').length)
    assert.equal(first.body.mime, 'text/plain; charset=utf-8')
    assert.equal(first.body.uploadedAt, clock)
    assert.equal(first.body.expiresAt, clock + 30 * DAY) // 固定 30 天
    assert.equal('buffered' in first.body, false) // 云端文件没有「缓冲」概念

    // 落盘位置 + 独立元数据（不混进聊天附件的 files.json）
    const blob = path.join(dir, 'cloud', owner.groupId, first.body.id)
    assert.equal(fs.existsSync(blob), true)
    assert.equal(fs.existsSync(path.join(dir, 'files.json')), false)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), []) // 没有半截 .part
    const meta = cloudMeta(dir)
    assert.equal(meta.files[first.body.id].groupId, owner.groupId)
    assert.equal(meta.files[first.body.id].accountId, owner.accountId)
    assert.equal(meta.files[first.body.id].expiresAt, clock + 30 * DAY)

    // 第二份
    clock += 1000
    const second = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('第二份'), {
      token: owner.token,
      name: '第二份.pdf',
    })
    assert.equal(second.status, 200)
    assert.equal(second.body.mime, 'application/pdf')

    // 列表：按 uploadedAt 倒序；额度只算这个群
    const list = await getJson(base, filesUrl, owner.token)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.files.map((f) => f.name), ['第二份.pdf', '报告 一.txt'])
    assert.equal(list.body.usedBytes, first.body.size + second.body.size)
    assert.equal(list.body.quotaBytes, 50 * MB)

    // 下载：头 + query 两种方式拿到同一份字节
    const target = { accountId: owner.accountId, groupId: owner.groupId, fileId: first.body.id, token: owner.token }
    const byHeader = await cloudDownload(base, target)
    assert.equal(byHeader.status, 200)
    assert.ok(byHeader.buf.equals(Buffer.from('第一份报告')))
    assert.equal(byHeader.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(byHeader.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''/)
    assert.ok(byHeader.headers.get('content-disposition').includes(encodeURIComponent('报告 一.txt')))

    const byQuery = await cloudDownload(base, { ...target, byQuery: true })
    assert.equal(byQuery.status, 200)
    assert.ok(byQuery.buf.equals(Buffer.from('第一份报告')))

    // 删除（上传者本人）：文件、元数据、额度一起回收
    const removed = await del(base, cloudPath(owner.accountId, owner.groupId, first.body.id), owner.token)
    assert.equal(removed.status, 200)
    assert.equal(fs.existsSync(blob), false)
    assert.equal(first.body.id in cloudMeta(dir).files, false)
    const gone = await cloudDownload(base, target)
    assert.equal(gone.status, 404)
    assert.equal(gone.body.code, 'file_not_found')
    // 重复删是 404，不做幂等 200
    assert.equal((await del(base, cloudPath(owner.accountId, owner.groupId, first.body.id), owner.token)).status, 404)

    // 删光后群目录也清掉，别留空壳
    await del(base, cloudPath(owner.accountId, owner.groupId, second.body.id), owner.token)
    assert.equal(fs.existsSync(path.join(dir, 'cloud', owner.groupId)), false)
    assert.deepEqual(cloudMeta(dir).files, {})
  } finally {
    await relay.close()
  }
})

test('云端群文件：缺 x-file-name → 400；坏 fileId → 404', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeGroup(base)
    const noName = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('x'), { token: owner.token })
    assert.equal(noName.status, 400)
    assert.equal(noName.body.code, 'missing_file_name')

    const bad = await getJson(base, cloudPath(owner.accountId, owner.groupId, '%zz'), owner.token)
    assert.equal(bad.status, 404)
    assert.equal(bad.body.code, 'file_not_found')
  } finally {
    await relay.close()
  }
})

// ── 上限与配额 ─────────────────────────────────────────

test('云端群文件：超过单文件上限 413 too_large，不落盘也不占额度', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir, { groupCloudFileMaxBytes: 64, groupCloudQuotaBytes: 1024 })
  try {
    const owner = await makeGroup(base)
    const up = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.alloc(256, 1), {
      token: owner.token,
      name: 'too-big.bin',
    })
    assert.equal(up.status, 413)
    assert.equal(up.body.code, 'too_large')
    assert.match(up.body.message, /上限/)

    // 一个字都没落盘：没有元数据、没有 blob、没有 .part
    assert.equal(fs.existsSync(path.join(dir, 'cloud-files.json')), false)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'cloud')), [])
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    // 边界内（正好 64 字节）能传，且额度还是干净的
    const ok = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.alloc(64, 2), {
      token: owner.token,
      name: 'ok.bin',
    })
    assert.equal(ok.status, 200)
    const list = await getJson(base, `/accounts/${owner.accountId}/groups/${owner.groupId}/files`, owner.token)
    assert.equal(list.body.usedBytes, 64)
  } finally {
    await relay.close()
  }
})

test('云端群文件：超单群配额 413 quota_exceeded；删掉旧文件后又放得下', async () => {
  const { relay, base } = await startRelay(tmpDir(), {
    groupCloudFileMaxBytes: 100,
    groupCloudQuotaBytes: 100,
  })
  try {
    const owner = await makeGroup(base)
    const filesUrl = `/accounts/${owner.accountId}/groups/${owner.groupId}/files`
    const upload = (name) =>
      cloudUpload(base, owner.accountId, owner.groupId, Buffer.alloc(60, 3), { token: owner.token, name })

    const first = await upload('a.bin')
    assert.equal(first.status, 200)

    // 60 + 60 > 100：第二份被配额挡住
    const second = await upload('b.bin')
    assert.equal(second.status, 413)
    assert.equal(second.body.code, 'quota_exceeded')
    assert.match(second.body.message, /空间/)
    // 被拒的那份不该留下任何残渣
    assert.deepEqual(fs.readdirSync(path.join(relay.config.dataDir, 'incoming')), [])
    const listed = await getJson(base, filesUrl, owner.token)
    assert.equal(listed.body.files.length, 1)
    assert.equal(listed.body.usedBytes, 60)

    // chunked（没有 Content-Length）：提前那道闸走不到，收完再判也必须挡住
    const chunked = await cloudUploadChunked(base, owner.accountId, owner.groupId, Buffer.alloc(60, 4), {
      token: owner.token,
      name: 'chunked.bin',
    })
    assert.equal(chunked.status, 413)
    assert.equal(chunked.body.code, 'quota_exceeded')
    assert.deepEqual(fs.readdirSync(path.join(relay.config.dataDir, 'incoming')), []) // .part 也清了
    assert.equal((await getJson(base, filesUrl, owner.token)).body.files.length, 1)

    // 删掉第一份，额度空出来，同样的第二份就能传了
    assert.equal((await del(base, cloudPath(owner.accountId, owner.groupId, first.body.id), owner.token)).status, 200)
    const retry = await upload('b.bin')
    assert.equal(retry.status, 200)
    assert.equal((await getJson(base, filesUrl, owner.token)).body.usedBytes, 60)
  } finally {
    await relay.close()
  }
})

// ── 权限 ───────────────────────────────────────────────

test('云端群文件：非成员 403、桥接 token 403、账号路径不符 403、群不存在 404、没 token 401', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeGroup(base)
    const stranger = await makeGroup(base, { nickname: '南方' })
    const filesUrl = `/accounts/${owner.accountId}/groups/${owner.groupId}/files`

    // 用自己的账号路径访问别人的群 → 不是成员
    const byStranger = await cloudUpload(base, stranger.accountId, owner.groupId, Buffer.from('x'), {
      token: stranger.token,
      name: 'x.txt',
    })
    assert.equal(byStranger.status, 403)
    assert.equal(byStranger.body.code, 'not_member')
    assert.equal((await getJson(base, `/accounts/${stranger.accountId}/groups/${owner.groupId}/files`, stranger.token)).status, 403)

    // 路径上的账号和 token 对不上 → 先被账号这关挡掉
    const wrongPath = await getJson(base, filesUrl, stranger.token)
    assert.equal(wrongPath.status, 403)
    assert.equal(wrongPath.body.code, 'forbidden_owner')

    // 群不存在 / 已解散 → 404
    const missing = await getJson(base, `/accounts/${owner.accountId}/groups/g99999999/files`, owner.token)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'group_not_found')

    // 云端群文件只给 app：桥接/agent 一票否决
    const br = await post(base, '/bridge/register', { name: '家里' }, owner.token)
    assert.equal(br.status, 200)
    const byBridge = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('x'), {
      token: br.body.token,
      name: 'x.txt',
    })
    assert.equal(byBridge.status, 403)
    assert.equal(byBridge.body.code, 'forbidden_role')

    // 没 token / 坏 token
    assert.equal((await getJson(base, filesUrl, undefined)).status, 401)
    assert.equal((await getJson(base, filesUrl, 'nope-token')).status, 401)
  } finally {
    await relay.close()
  }
})

test('云端群文件：?token= 能下载；别人的 token（不属于该账号/不是成员）403', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeGroup(base)
    const stranger = await makeGroup(base, { nickname: '南方' })
    const content = Buffer.from('只给群里的人')
    const up = await cloudUpload(base, owner.accountId, owner.groupId, content, {
      token: owner.token,
      name: '群文件.txt',
    })
    assert.equal(up.status, 200)
    const target = { groupId: owner.groupId, fileId: up.body.id }

    // 自己的 token：query 与头都行
    assert.equal((await cloudDownload(base, { ...target, accountId: owner.accountId, token: owner.token })).status, 200)
    const viaQuery = await cloudDownload(base, {
      ...target,
      accountId: owner.accountId,
      token: owner.token,
      byQuery: true,
    })
    assert.equal(viaQuery.status, 200)
    assert.ok(viaQuery.buf.equals(content))

    // 别人的 token + 别人的路径 → 不是成员
    const foreignMember = await cloudDownload(base, {
      ...target,
      accountId: stranger.accountId,
      token: stranger.token,
      byQuery: true,
    })
    assert.equal(foreignMember.status, 403)
    assert.equal(foreignMember.body.code, 'not_member')

    // 别人的 token + 群主的路径 → 账号对不上
    const foreignOwner = await cloudDownload(base, {
      ...target,
      accountId: owner.accountId,
      token: stranger.token,
      byQuery: true,
    })
    assert.equal(foreignOwner.status, 403)
    assert.equal(foreignOwner.body.code, 'forbidden_owner')

    // 无 token / 坏 token → 401，且不泄露文件是否存在
    const anon = await rawGet(`${base}${cloudPath(owner.accountId, owner.groupId, up.body.id)}`)
    assert.equal(anon.status, 401)
    const bad = await cloudDownload(base, { ...target, accountId: owner.accountId, token: 'nope', byQuery: true })
    assert.equal(bad.status, 401)
    assert.equal(bad.body.code, 'invalid_token')
  } finally {
    await relay.close()
  }
})

test('云端群文件：非上传者且非群主不能删；群主能删群里的任何文件', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const a = await makeGroup(base, { nickname: '北方' }) // 群主
    const b = await makeGroup(base, { nickname: '南方' })
    // v1 没有跨账号邀请接口；用 store 底座把 B 变成 account 成员
    relay.store.addGroupAccountMember(a.groupId, { accountId: b.accountId, name: '南方' })

    // B 传一份
    const byB = await cloudUpload(base, b.accountId, a.groupId, Buffer.from('B 的文件'), {
      token: b.token,
      name: 'b.txt',
    })
    assert.equal(byB.status, 200)

    // A 传一份，B 删 → 403（既不是上传者也不是群主）
    const byA = await cloudUpload(base, a.accountId, a.groupId, Buffer.from('A 的文件'), {
      token: a.token,
      name: 'a.txt',
    })
    assert.equal(byA.status, 200)
    const denied = await del(base, cloudPath(a.accountId, a.groupId, byA.body.id), b.token)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'forbidden_owner')

    // B 能删自己传的那份
    assert.equal((await del(base, cloudPath(b.accountId, a.groupId, byB.body.id), b.token)).status, 200)
    // 群主能删别人传的
    assert.equal((await del(base, cloudPath(a.accountId, a.groupId, byA.body.id), a.token)).status, 200)
    assert.deepEqual(cloudMeta(relay.config.dataDir).files, {})
  } finally {
    await relay.close()
  }
})

// ── 过期 ───────────────────────────────────────────────

test('云端群文件：过期后下载 404 file_expired，并顺手清掉', async () => {
  const dir = tmpDir()
  let clock = 1_800_000_000_000
  const { relay, base } = await startRelay(dir, {}, { now: () => clock })
  try {
    const owner = await makeGroup(base)
    const up = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('会过期'), {
      token: owner.token,
      name: 'old.txt',
    })
    assert.equal(up.status, 200)
    assert.equal(up.body.expiresAt, clock + 30 * DAY)
    const target = { accountId: owner.accountId, groupId: owner.groupId, fileId: up.body.id, token: owner.token }
    const blob = path.join(dir, 'cloud', owner.groupId, up.body.id)

    // 差一小时到期：还能下
    clock += 30 * DAY - 3_600_000
    assert.equal((await cloudDownload(base, target)).status, 200)

    // 正好到期：下载给 file_expired，不是 file_not_found
    clock += 3_600_000
    const expired = await cloudDownload(base, target)
    assert.equal(expired.status, 404)
    assert.equal(expired.body.code, 'file_expired')
    // 顺手清掉：blob 与元数据都不留
    assert.equal(fs.existsSync(blob), false)
    assert.deepEqual(cloudMeta(dir).files, {})

    // 再访问就是普通的「不存在」
    assert.equal((await cloudDownload(base, target)).body.code, 'file_not_found')
  } finally {
    await relay.close()
  }
})

test('云端群文件：sweep 按 expiresAt 清文件 + 元数据，没到期的不动', async () => {
  const dir = tmpDir()
  const t0 = 1_800_000_000_000
  let clock = t0
  const { relay, base } = await startRelay(dir, {}, { now: () => clock })
  try {
    const owner = await makeGroup(base)
    const first = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('先传的'), {
      token: owner.token,
      name: 'first.txt',
    })
    clock += 1000
    const second = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('后传的'), {
      token: owner.token,
      name: 'second.txt',
    })
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    const firstBlob = path.join(dir, 'cloud', owner.groupId, first.body.id)
    const secondBlob = path.join(dir, 'cloud', owner.groupId, second.body.id)

    // 走到 first 的到期点：它该走，second（晚 1 秒）还差一点
    clock = t0 + 30 * DAY
    assert.equal(relay.cloudStore.sweep(), 1)
    assert.equal(fs.existsSync(firstBlob), false)
    assert.equal(fs.existsSync(secondBlob), true)
    assert.deepEqual(Object.keys(cloudMeta(dir).files), [second.body.id])

    // second 也到期后清掉；清完再扫是空操作
    clock += 1000
    assert.equal(relay.cloudStore.sweep(), 1)
    assert.deepEqual(cloudMeta(dir).files, {})
    assert.equal(relay.cloudStore.sweep(), 0)
    assert.equal(fs.existsSync(path.join(dir, 'cloud', owner.groupId)), false)
  } finally {
    await relay.close()
  }
})

test('云端群文件：重启后元数据与文件都在，启动时清掉已过期的', async () => {
  const dir = tmpDir()
  let clock = 1_800_000_000_000
  const first = await startRelay(dir, {}, { now: () => clock })
  let owner
  let keep
  let doomed
  try {
    owner = await makeGroup(first.base)
    keep = await cloudUpload(first.base, owner.accountId, owner.groupId, Buffer.from('留着'), {
      token: owner.token,
      name: 'keep.txt',
    })
    clock += 1000
    doomed = await cloudUpload(first.base, owner.accountId, owner.groupId, Buffer.from('要过期'), {
      token: owner.token,
      name: 'doomed.txt',
    })
    assert.equal(keep.status, 200)
    assert.equal(doomed.status, 200)
  } finally {
    await first.relay.close()
  }

  // 直接改元数据把 doomed 判死：验证「启动扫一次」而不是靠下载时才清
  const metaFile = path.join(dir, 'cloud-files.json')
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  meta.files[doomed.body.id].expiresAt = clock - 1
  fs.writeFileSync(metaFile, JSON.stringify(meta))

  const second = await startRelay(dir, {}, { now: () => clock })
  try {
    const login = await post(second.base, '/login', { accountId: owner.accountId, password: '12345678' })
    assert.equal(login.status, 200)
    const token = login.body.token

    const list = await getJson(second.base, `/accounts/${owner.accountId}/groups/${owner.groupId}/files`, token)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.files.map((f) => f.name), ['keep.txt'])

    // 启动就清掉了：文件与元数据都不在
    assert.equal(fs.existsSync(path.join(dir, 'cloud', owner.groupId, doomed.body.id)), false)
    assert.deepEqual(Object.keys(cloudMeta(dir).files), [keep.body.id])

    // 没过期的还能正常下载（元数据 + blob 都持久化了）
    const down = await cloudDownload(second.base, {
      accountId: owner.accountId,
      groupId: owner.groupId,
      fileId: keep.body.id,
      token,
    })
    assert.equal(down.status, 200)
    assert.ok(down.buf.equals(Buffer.from('留着')))
  } finally {
    await second.relay.close()
  }
})

test('云端群文件：群解散（软删）后文件仍可读，到期后自然清理', async () => {
  const dir = tmpDir()
  let clock = 1_800_000_000_000
  const { relay, base } = await startRelay(dir, {}, { now: () => clock })
  try {
    const owner = await makeGroup(base)
    const up = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('解散了也还能取'), {
      token: owner.token,
      name: 'archive.txt',
    })
    assert.equal(up.status, 200)
    const blob = path.join(dir, 'cloud', owner.groupId, up.body.id)
    const fileUrl = cloudPath(owner.accountId, owner.groupId, up.body.id)

    // 解散（软删）
    assert.equal((await del(base, `/accounts/${owner.accountId}/groups/${owner.groupId}`, owner.token)).status, 200)

    // 不立刻删：磁盘上的文件还在
    assert.equal(fs.existsSync(blob), true)

    // 读接口放行（文件要能取走），写接口关掉
    const list = await getJson(base, `/accounts/${owner.accountId}/groups/${owner.groupId}/files`, owner.token)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.files.map((f) => f.name), ['archive.txt'])
    const down = await cloudDownload(base, {
      accountId: owner.accountId,
      groupId: owner.groupId,
      fileId: up.body.id,
      token: owner.token,
    })
    assert.equal(down.status, 200)
    assert.ok(down.buf.equals(Buffer.from('解散了也还能取')))

    const uploadAfter = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('新文件'), {
      token: owner.token,
      name: 'new.txt',
    })
    assert.equal(uploadAfter.status, 404)
    assert.equal(uploadAfter.body.code, 'group_not_found')
    const deleteAfter = await del(base, fileUrl, owner.token)
    assert.equal(deleteAfter.status, 404)
    assert.equal(deleteAfter.body.code, 'group_not_found')

    // 到期后由清扫自然收走（数据只多活一段时间，不是永久）
    clock += 30 * DAY
    assert.equal(relay.cloudStore.sweep(), 1)
    assert.equal(fs.existsSync(blob), false)
    assert.deepEqual(cloudMeta(dir).files, {})
  } finally {
    await relay.close()
  }
})

// ── mime / 配置 ────────────────────────────────────────

test('云端群文件：mime 只看扩展名白名单，猜不到落 octet-stream', async () => {
  const { relay, base } = await startRelay(tmpDir())
  try {
    const owner = await makeGroup(base)

    // 上传方声称 image/png 也不算数：名字是 .zzz 就 octet-stream
    const unknown = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('zzz'), {
      token: owner.token,
      name: 'payload.zzz',
      contentType: 'image/png',
    })
    assert.equal(unknown.status, 200)
    assert.equal(unknown.body.mime, 'application/octet-stream')

    // 白名单内的按扩展名给
    const pdf = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('pdf'), {
      token: owner.token,
      name: '说明.pdf',
      contentType: 'text/plain', // 声明与扩展名冲突时信扩展名
    })
    assert.equal(pdf.status, 200)
    assert.equal(pdf.body.mime, 'application/pdf')

    // 下载时的 Content-Type 就是存下来的那个
    const down = await cloudDownload(base, {
      accountId: owner.accountId,
      groupId: owner.groupId,
      fileId: unknown.body.id,
      token: owner.token,
    })
    assert.equal(down.status, 200)
    assert.equal(down.headers.get('content-type'), 'application/octet-stream')
  } finally {
    await relay.close()
  }
})

test('配置：群文件默认值首次启动写进 relay.json，max > quota 启动就报错', async () => {
  const dir = tmpDir()

  // ① 首次启动：文件不存在 → 生成默认值
  const fresh = path.join(dir, 'relay.json')
  const cfg = loadConfig(fresh)
  assert.equal(cfg.groupCloudFileMaxBytes, 100 * MB)
  assert.equal(cfg.groupCloudQuotaBytes, 500 * MB)
  assert.equal(cfg.groupCloudFileTtlDays, 30)
  const written = JSON.parse(fs.readFileSync(fresh, 'utf8'))
  assert.equal(written.groupCloudFileMaxBytes, 100 * MB)
  assert.equal(written.groupCloudQuotaBytes, 500 * MB)
  assert.equal(written.groupCloudFileTtlDays, 30)

  // ② 老 relay.json（没有这三项）→ 补默认值写回去，已经写了的字段不动
  const old = path.join(dir, 'old.json')
  fs.writeFileSync(old, JSON.stringify({ port: 8801, adminKey: 'k', serverPassword: 'p' }))
  assert.equal(loadConfig(old).port, 8801)
  const writtenOld = JSON.parse(fs.readFileSync(old, 'utf8'))
  assert.equal(writtenOld.port, 8801)
  assert.equal(writtenOld.groupCloudQuotaBytes, 500 * MB)

  // ③ 单文件上限 > 单群总量：启动失败，并指出是哪个字段
  const tooBig = path.join(dir, 'too-big.json')
  fs.writeFileSync(
    tooBig,
    JSON.stringify({
      port: 8802,
      adminKey: 'k',
      serverPassword: 'p',
      groupCloudFileMaxBytes: 600 * MB,
      groupCloudQuotaBytes: 500 * MB,
    }),
  )
  assert.throws(() => loadConfig(tooBig), /groupCloudFileMaxBytes/)

  // ④ 类型写错也拦在启动时
  const badType = path.join(dir, 'bad-type.json')
  fs.writeFileSync(
    badType,
    JSON.stringify({ port: 8803, adminKey: 'k', serverPassword: 'p', groupCloudFileTtlDays: '30' }),
  )
  assert.throws(() => loadConfig(badType), /groupCloudFileTtlDays/)

  // ⑤ 手搓 config（测试/嵌入）不带这三项时按默认值兜底
  const store = createCloudFileStore({ dir: tmpDir() })
  try {
    assert.equal(store.limits.maxBytes, 100 * MB)
    assert.equal(store.limits.quotaBytes, 500 * MB)
    assert.equal(store.limits.ttlDays, 30)
  } finally {
    store.dispose()
  }

  // ⑥ relay.json 里的值真的绑到了 cloudStore 上（TTL 也是从配置来的，不是写死 30）
  const wired = loadConfig(path.join(dir, 'wired.json'))
  wired.port = 0
  wired.host = '127.0.0.1'
  wired.dataDir = tmpDir()
  wired.serverPassword = null // 新生成的 relay.json 带随机注册密码，这里注册直接放开
  wired.groupCloudFileTtlDays = 5
  const relay = createRelay({ config: wired })
  const port = await relay.listen()
  const base = `http://127.0.0.1:${port}`
  try {
    assert.equal(relay.cloudStore.limits.ttlDays, 5)
    assert.equal(relay.cloudStore.limits.quotaBytes, 500 * MB)
    const owner = await makeGroup(base)
    const up = await cloudUpload(base, owner.accountId, owner.groupId, Buffer.from('五天'), {
      token: owner.token,
      name: 'five-days.txt',
    })
    assert.equal(up.status, 200)
    assert.equal(up.body.expiresAt - up.body.uploadedAt, 5 * DAY)
  } finally {
    await relay.close()
  }
})
