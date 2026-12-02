#!/usr/bin/env node
// 启动中继，或执行管理命令。
//
//   node bin/relay.mjs [--config relay.json] [--port 8800] [--data-dir ./data]
//   node bin/relay.mjs admin list
//   node bin/relay.mjs admin ban u1
//   node bin/relay.mjs admin unban u1
//   node bin/relay.mjs admin revoke <token>

import path from 'node:path'
import { loadConfig } from '../src/config.js'
import { createRelay } from '../src/server.js'

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const configFile = arg('config') ?? path.resolve('relay.json')
const config = loadConfig(configFile, (m) => console.log(m))

if (arg('port')) config.port = Number(arg('port'))
// 公网部署推荐只监听本机，由反向代理对外：--host 127.0.0.1
if (arg('host')) config.host = arg('host')
if (arg('data-dir')) config.dataDir = path.resolve(arg('data-dir'))

// ── 管理子命令 ─────────────────────────────────────────

async function runAdmin(adminIndex) {
  const base = `http://127.0.0.1:${config.port}`
  const auth = { Authorization: `Bearer ${config.adminKey}` }
  const [action, target] = process.argv.slice(adminIndex + 1)

  const call = async (p, init = {}) => {
    let res
    try {
      res = await fetch(base + p, { ...init, headers: { ...auth, ...(init.headers ?? {}) } })
    } catch {
      throw new Error(`连不上中继（${base}），先启动它，或检查 --port`)
    }
    return res.json()
  }

  if (action === 'list') {
    const body = await call('/admin/accounts')
    if (!body.ok) throw new Error(`${body.code}: ${body.message}`)
    if (!body.accounts.length) return console.log('（还没有账号）')
    for (const a of body.accounts) {
      console.log(`${a.accountId}\t${a.nickname}\t${a.banned ? '已封禁' : '正常'}`)
    }
    return
  }

  if (action === 'ban' || action === 'unban') {
    if (!target) throw new Error(`用法：admin ${action} <accountId>`)
    const body = await call(`/admin/accounts/${encodeURIComponent(target)}/${action}`, { method: 'POST' })
    if (!body.ok) throw new Error(`${body.code}: ${body.message}`)
    console.log(`${target} 已${action === 'ban' ? '封禁' : '解封'}`)
    return
  }

  if (action === 'revoke') {
    if (!target) throw new Error('用法：admin revoke <token>')
    const body = await call('/admin/tokens/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: target }),
    })
    if (!body.ok) throw new Error(`${body.code}: ${body.message}`)
    console.log('已吊销该 token')
    return
  }

  throw new Error('用法：admin list | ban <id> | unban <id> | revoke <token>')
}

// admin 子命令可能排在 --config/--port 之后，不能只看 argv[2]
const adminIndex = process.argv.indexOf('admin')
if (adminIndex > 0) {
  try {
    await runAdmin(adminIndex)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
  process.exit(0)
}

// ── 正常启动 ───────────────────────────────────────────

const relay = createRelay({ config, log: (m) => console.log(m) })
const actual = await relay.listen()

console.log(`Config : ${configFile}`)
console.log(`Data   : ${config.dataDir}`)
console.log(`Listen : http://${config.host}:${actual}`)
console.log('Ctrl+C to stop')

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    relay.close().finally(() => process.exit(0))
  })
}
