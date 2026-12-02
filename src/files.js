// 文件通道：上传落盘、下载鉴权、过期清理。
//
// 布局（dataDir 下）：
//   files.json          文件元数据（数组，原子写）
//   files/<id>          永久文件（≤ fileBufferBytes）
//   buffer/<id>         缓冲文件（> fileBufferBytes，有过期时间）
//   incoming/<id>.part  正在接收的临时文件：写完 rename 走，失败就删
//
// 这里只管「聊天里发的附件」，它们跟消息同寿命（消息被漫游窗口挤掉时一起删）。
// 云端群文件（用户主动传进群的长期文件，固定 30 天）是另一套生命周期，
// 在 cloud-files.js；两边共用本文件的接收/命名/mime 这几个公共函数。
//
// 为什么先写 incoming/ 再 rename：崩溃时不会把半截文件当成完整文件；
// 也不会让清理逻辑误判一个正在写入的 blob（buffer/ 里出现的东西一定是完整的）。
//
// 为什么文件 id 用 32 位 hex 而不是自增号：附件 id 会出现在 URL 里，
// 和 chatId（8 位数字）/ accountId（u1）分开，避免任何「猜一个号」的可能。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { once } from 'node:events'
import { atomicWrite } from './store.js'

const KB = 1024
const MB = 1024 * KB

/**
 * 扩展名白名单。猜不到就 application/octet-stream——
 * 不采信客户端声明的类型（那会让上传方决定别人浏览器怎么解析这个文件）。
 */
const MIME_BY_EXT = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.apk': 'application/vnd.android.package-archive',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function formatBytes(n) {
  const v = Number(n) || 0
  if (v >= MB) return `${Number((v / MB).toFixed(1))} MB`
  if (v >= KB) return `${Number((v / KB).toFixed(1))} KB`
  return `${v} 字节`
}

export function mimeOf(name) {
  return MIME_BY_EXT[path.extname(String(name ?? '')).toLowerCase()] ?? 'application/octet-stream'
}

/** x-file-name 是 URL 编码的；客户端直接发原文也认（浏览器会自动编码，别的地方不一定）。 */
export function decodeFileName(raw) {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** 只留文件名本身：去掉路径和 Windows 不允许出现在文件名里的字符。 */
export function cleanFileName(name) {
  const base = path.basename(String(name).trim())
  const cleaned = base.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim()
  return (cleaned || 'file').slice(0, 200)
}

/** 和 server.js 的 RelayError 同形（status + podCode），只是不想让两个模块互相 import。 */
export class FileError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.podCode = code
  }
}

/**
 * 把一个上传流写进 `.part` 临时文件，返回字节数。
 *
 * 超限时**不**直接掐断 socket：那样客户端只会看到 ECONNRESET，看不到
 * 「too_large」这条信息。这里继续把 body 读完（丢弃），再回 413——
 * 代价是恶意客户端可以空耗带宽，等有了反代限速再说。
 *
 * 出错（含超限）只删自己的 .part，绝不碰任何已经落成的文件。
 *
 * @param {{ stream: AsyncIterable<Buffer>, partFile: string, maxBytes: number }} opts
 * @returns {Promise<number>} 实际收到的字节数
 */
export async function receiveToPart({ stream, partFile, maxBytes }) {
  const ws = fs.createWriteStream(partFile)

  let writeError = null
  ws.on('error', (err) => {
    writeError = err
  })

  let size = 0
  let overflow = false

  try {
    for await (const chunk of stream) {
      size += chunk.length
      if (size > maxBytes) {
        overflow = true
        continue
      }
      if (writeError) throw writeError
      if (!ws.write(chunk)) await once(ws, 'drain')
    }
    if (overflow) throw new FileError(413, 'too_large', `文件超过上限（${formatBytes(maxBytes)}）`)

    await new Promise((resolve, reject) => {
      ws.once('error', reject)
      ws.once('finish', resolve)
      ws.end()
    })
    if (writeError) throw writeError
    return size
  } catch (err) {
    await discard(ws)
    try {
      fs.rmSync(partFile, { force: true })
    } catch {}
    throw err
  }
}

/**
 * `.part` → 最终路径。同一分区，rename 是原子的：崩溃不会留下半截。
 * 失败就删临时文件再抛 500，别把残渣留在 incoming/ 里。
 */
export function commitPart(partFile, finalFile) {
  try {
    fs.renameSync(partFile, finalFile)
  } catch (err) {
    try {
      fs.rmSync(partFile, { force: true })
    } catch {}
    throw new FileError(500, 'file_write_failed', `文件落盘失败：${err.message}`)
  }
}

/**
 * @param {object} opts
 * @param {string} opts.dir                dataDir
 * @param {object} [opts.config]           fileMaxBytes / fileBufferBytes / fileBufferTtlMs
 * @param {() => number} [opts.now]
 * @param {(msg: string) => void} [opts.log]
 * @param {number} [opts.deleteDelayMs]    缓冲文件下载后延迟多久真删（默认 5 分钟）
 * @param {number} [opts.sweepEveryMs]     过期清扫间隔（默认 10 分钟）
 */
export function createFileStore({
  dir,
  config = {},
  now = () => Date.now(),
  log = () => {},
  deleteDelayMs = 5 * 60_000,
  sweepEveryMs = 10 * 60_000,
}) {
  const filesDir = path.join(dir, 'files')
  const bufferDir = path.join(dir, 'buffer')
  const incomingDir = path.join(dir, 'incoming')
  for (const d of [filesDir, bufferDir, incomingDir]) fs.mkdirSync(d, { recursive: true })

  const metaFile = path.join(dir, 'files.json')

  // 手搓 config 的场景（测试、嵌入）不该因为少三个字段就炸，这里给和 DEFAULTS 一致的下限
  const limits = {
    maxBytes: Number.isInteger(config.fileMaxBytes) ? config.fileMaxBytes : 100 * MB,
    bufferBytes: Number.isInteger(config.fileBufferBytes) ? config.fileBufferBytes : 10 * MB,
    ttlMs: Number.isInteger(config.fileBufferTtlMs) ? config.fileBufferTtlMs : 60 * 60_000,
  }

  /** 元数据数组，顺序即写入顺序 */
  let rows = []
  if (fs.existsSync(metaFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      if (Array.isArray(parsed)) rows = parsed
      else if (Array.isArray(parsed?.files)) rows = parsed.files // 以后换成对象也不炸
      else throw new Error('不是数组')
    } catch (err) {
      // 读坏了不静默丢数据：留一句日志，磁盘上的 blob 至少还能人工救
      log(`files.json 解析失败，先按空表启动（${err.message}）`)
      rows = []
    }
  }

  const save = () => atomicWrite(metaFile, rows)

  /** id -> 待删定时器（下载后延迟真删） */
  const deleteTimers = new Map()

  const blobOf = (row) => path.join(row.buffered ? bufferDir : filesDir, row.id)

  function get(id) {
    return rows.find((r) => r.id === id) ?? null
  }

  function pathOf(row) {
    return blobOf(row)
  }

  /** 标记「已被下载」。只写一次，避免同账号多设备重复下载把磁盘写炸。 */
  function markDownloaded(id) {
    const row = get(id)
    if (!row || row.downloadedAt) return false
    row.downloadedAt = now()
    save()
    return true
  }

  /** 延迟真删；同一个 id 只排一次（5 分钟内再下载不重置计时，也不重复删）。 */
  function scheduleDelete(id) {
    if (deleteTimers.has(id)) return false
    const timer = setTimeout(() => {
      deleteTimers.delete(id)
      remove(id)
    }, deleteDelayMs)
    timer.unref?.() // 别拖着进程不让退出
    deleteTimers.set(id, timer)
    return true
  }

  /** 磁盘 blob + 元数据一起删。返回是否真的删到了记录。 */
  function remove(id) {
    const idx = rows.findIndex((r) => r.id === id)
    if (idx < 0) {
      // 没有记录也要清掉可能残留的 blob
      for (const d of [filesDir, bufferDir]) {
        try {
          fs.rmSync(path.join(d, id), { force: true })
        } catch {}
      }
      return false
    }
    const [row] = rows.splice(idx, 1)
    const timer = deleteTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      deleteTimers.delete(id)
    }
    try {
      fs.rmSync(blobOf(row), { force: true })
    } catch (err) {
      log(`删除文件失败（${row.id}）：${err.message}`)
    }
    save()
    return true
  }

  /**
   * 上传归属（scope）。
   *
   * 这一轮只做「记住」：/upload 带 x-file-scope 就原样存下来，供以后按 scope 清理。
   * 云端群文件（P4.3）是另一套存储（cloud-files.js），不走这里；
   * 群聊里聊到的附件仍然跟群消息同寿命（被挤掉时一起删）。
   */
  function setScope(id, scope) {
    const row = get(id)
    if (!row) return false
    const next = String(scope ?? '').trim() || null
    if (row.scope === next) return true
    row.scope = next
    save()
    return true
  }

  /** 收一个上传流：先写 incoming/<id>.part，成功后再 rename 到永久/缓冲目录。 */
  async function receive({ stream, accountId, name, scope = null }) {
    const id = crypto.randomBytes(16).toString('hex')
    const partFile = path.join(incomingDir, `${id}.part`)
    const size = await receiveToPart({ stream, partFile, maxBytes: limits.maxBytes })

    // 小 → 永久；大 → 缓冲（先写临时文件，这里只是一次 rename，不会再读一遍）
    const buffered = size > limits.bufferBytes
    const finalFile = path.join(buffered ? bufferDir : filesDir, id)
    commitPart(partFile, finalFile)

    const createdAt = now()
    const row = {
      id,
      ownerAccountId: accountId,
      name,
      size,
      mime: mimeOf(name),
      buffered,
      // 归属（chat:<chatId> / group:<groupId> …）；不传就是 null，以后按 scope 清理时当孤儿处理
      scope: String(scope ?? '').trim() || null,
      createdAt,
      expiresAt: buffered ? createdAt + limits.ttlMs : null,
    }
    rows.push(row)
    save()
    return row
  }

  /**
   * 清过期缓冲文件 + 残渣。
   *
   * 「过期」以元数据的 expiresAt 为准；buffer/ 里没有元数据的 blob 视为残渣
   * （写到一半崩了、或有人手删了 files.json）——这类文件永远下载不到，留着只是占地方。
   * 永久文件不动：万一 files.json 被误删，它们是唯一的数据来源。
   */
  function sweep() {
    const t = now()
    const expired = new Set()
    for (const row of rows) {
      if (!row.buffered) continue
      if (!Number.isFinite(row.expiresAt)) continue
      if (t <= row.expiresAt) continue
      expired.add(row.id)
    }

    let removed = 0
    for (const id of expired) {
      const row = get(id)
      if (!row) continue
      try {
        fs.rmSync(blobOf(row), { force: true })
      } catch (err) {
        log(`清理缓冲文件失败（${id}）：${err.message}`)
      }
      const timer = deleteTimers.get(id)
      if (timer) {
        clearTimeout(timer)
        deleteTimers.delete(id)
      }
      removed += 1
    }
    if (expired.size) {
      rows = rows.filter((r) => !expired.has(r.id))
      save()
    }

    // buffer/ 里没人认领的 blob
    for (const name of safeReaddir(bufferDir)) {
      if (!/^[0-9a-f]{32}$/.test(name)) continue
      if (rows.some((r) => r.id === name)) continue
      try {
        fs.rmSync(path.join(bufferDir, name), { force: true })
        removed += 1
      } catch {}
    }

    // incoming/ 里中断的上传：超过 1 小时的才动（正在传的不碰）
    for (const name of safeReaddir(incomingDir)) {
      if (!name.endsWith('.part')) continue
      const file = path.join(incomingDir, name)
      try {
        if (t - fs.statSync(file).mtimeMs > 60 * 60_000) {
          fs.rmSync(file, { force: true })
          removed += 1
        }
      } catch {}
    }

    if (removed > 0) log(`清理过期文件：${removed} 个`)
    return removed
  }

  // 启动先扫一遍：上次进程留下的过期缓冲文件不该等 10 分钟
  sweep()
  const sweepTimer = setInterval(sweep, sweepEveryMs)
  sweepTimer.unref?.()

  function dispose() {
    clearInterval(sweepTimer)
    for (const timer of deleteTimers.values()) clearTimeout(timer)
    deleteTimers.clear()
  }

  return { receive, get, pathOf, markDownloaded, scheduleDelete, remove, sweep, dispose, setScope, limits }
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/** 销毁写流并等 fd 真正关掉：Windows 上文件还被打开时删不掉。 */
async function discard(ws) {
  try {
    if (!ws.closed) ws.destroy()
    if (!ws.closed) await once(ws, 'close')
  } catch {}
}
