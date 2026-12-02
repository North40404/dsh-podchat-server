// 账号改昵称后：群成员显示名要跟着变（消息 sender.name 取的是成员快照）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelay } from '../src/server.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-member-name-'))
}

async function startRelay(dataDir) {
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
  const res = await fetch(base + p, { headers: { Authorization: `Bearer ${token}` } })
  return { status: res.status, body: await res.json() }
}

test('改昵称 → 群成员显示名同步；群消息 sender.name 用新名', async () => {
  const dir = tmpDir()
  const { relay, base } = await startRelay(dir)
  try {
    const reg = await post(base, '/register', { nickname: '北方', password: '12345678' })
    assert.equal(reg.status, 200)
    const { accountId, token } = reg.body

    const contact = await post(base, `/accounts/${accountId}/contacts`, { label: '聪明鱼' }, token)
    const chatId = contact.body.chatId
    const group = await post(base, `/accounts/${accountId}/groups`, { name: '测试群', members: [chatId] }, token)
    const groupId = group.body.groupId
    assert.ok(groupId)

    // 改昵称
    const upd = await post(base, `/accounts/${accountId}/profile`, { nickname: '鱼场主' }, token)
    assert.equal(upd.status, 200)

    // /sync 里的群成员应该已经是新名字
    const sync = await get(base, '/sync?since_rev=0', token)
    const row = sync.body.doc.groups.find((g) => g.groupId === groupId)
    const member = row.members.find((m) => m.type === 'account')
    assert.equal(member.name, '鱼场主')

    // 发一条群消息，落盘的 sender.name 也应该是新名字
    const sent = await post(base, '/send', { kind: 'group', chatId: groupId, text: '改名后发的' }, token)
    assert.equal(sent.status, 200)

    const roamingFile = path.join(dir, 'roaming', `${groupId}.json`)
    const roaming = JSON.parse(fs.readFileSync(roamingFile, 'utf8'))
    const mine = roaming.messages.filter((m) => m.role === 'user').at(-1)
    assert.equal(mine.sender.name, '鱼场主')
    assert.equal(mine.sender.id, accountId)
  } finally {
    await relay.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
