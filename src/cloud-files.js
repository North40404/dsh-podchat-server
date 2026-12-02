// 云端群文件（P4.3）：用户主动上传到群里的长期文件（像 QQ 群文件）。
//
// 和「聊天里发的附件」是两回事，别混：
//   聊天附件   files.js     跟着消息走：消息被漫游窗口挤掉时一起删（7 天 / 500 条）
//   云端群文件 本文件        不跟消息条数/漫游窗口走，固定 groupCloudFileTtlDays 天到期
//
// 布局（dataDir 下）：
//   cloud-files.json          元数据（{ files: { <fileId>: {...} } }，原子写）
//   cloud/<groupId>/<fileId>  文件本体
//   incoming/<fileId>.part    正在接收（与聊天附件共用同一个 incoming/）
//
// 为什么单独一份元数据文件：两者的生命周期完全不同，混在 files.json 里
// 迟早有人按一份规则清掉另一份（那正是 P2.5 之后踩过的坑）。
//
// 过期清理：启动扫一次 + 每 10 分钟一次（`unref()`，不挡进程退出）。
// 群解散（软删）时**不立刻删**：文件留到 expiresAt 自然清理，数据多活一阵。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { atomicWrite } from './store.js'
import { FileError, commitPart, formatBytes, mimeOf, receiveToPart } from './files.js'

const DAY_MS = 86_400_000
const MB = 1024 * 1024
/** 群号形如 g20000001；拼路径前校验一次，避免元数据被手改成 ../ 之类的东西 */
const VALID_GROUP = /^g\d+$/

/**
 * @param {object} opts
 * @param {string} opts.dir                          dataDir
 * @param {object} [opts.config]                     groupCloudFileMaxBytes / groupCloudQuotaBytes / groupCloudFileTtlDays
 * @param {() => number} [opts.now]
 * @param {(msg: string) => void} [opts.log]
 * @param {number} [opts.sweepEveryMs]               过期清扫间隔（默认 10 分钟）
 */
export function createCloudFileStore({
  dir,
  config = {},
  now = () => Date.now(),
  log = () => {},
  sweepEveryMs = 10 * 60_000,
}) {
  const cloudDir = path.join(dir, 'cloud')
  const incomingDir = path.join(dir, 'incoming')
  for (const d of [cloudDir, incomingDir]) fs.mkdirSync(d, { recursive: true })

  const metaFile = path.join(dir, 'cloud-files.json')

  // 手搓 config 的场景（测试、嵌入）不该因为少几个字段就炸，给和 DEFAULTS 一致的下限
  const limits = {
    maxBytes: Number.isInteger(config.groupCloudFileMaxBytes) ? config.groupCloudFileMaxBytes : 100 * MB,
    quotaBytes: Number.isInteger(config.groupCloudQuotaBytes) ? config.groupCloudQuotaBytes : 500 * MB,
    ttlDays: Number.isInteger(config.groupCloudFileTtlDays) ? config.groupCloudFileTtlDays : 30,
  }
  const ttlMs = limits.ttlDays * DAY_MS

  /** fileId -> { id, groupId, accountId, name, size, mime, uploadedAt, expiresAt } */
  let files = {}
  if (fs.existsSync(metaFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      if (parsed && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) files = parsed.files
      else throw new Error('不是 { files: { … } }')
    } catch (err) {
      // 读坏了不静默丢数据：留一句日志，磁盘上的 blob 至少还能人工救
      log(`cloud-files.json 解析失败，先按空表启动（${err.message}）`)
      files = {}
    }
  }

  const save = () => atomicWrite(metaFile, { files })

  const groupDir = (groupId) => path.join(cloudDir, String(groupId))

  /** 本体路径；元数据里的 groupId 被手改成非法值就返回 null（绝不让它拼出路径） */
  function pathOf(row) {
    if (!row || !VALID_GROUP.test(String(row.groupId))) return null
    return path.join(groupDir(row.groupId), String(row.id))
  }

  const expired = (row, t) => Number.isFinite(row.expiresAt) && t >= row.expiresAt

  /**
   * 一个群里「还活着」的文件：过期的立即不算（不用等清扫跑完）。
   * 按 uploadedAt 倒序——列表就是给人看的，新的在上面。
   */
  function liveRows(groupId) {
    const t = now()
    const out = []
    for (const row of Object.values(files)) {
      if (row.groupId !== String(groupId)) continue
      if (expired(row, t)) continue
      out.push(row)
    }
    return out.sort((a, b) => b.uploadedAt - a.uploadedAt)
  }

  function list(groupId) {
    return liveRows(groupId).map((row) => ({ ...row }))
  }

  /** 已用额度：只算没到期的（过期文件不该继续占用户的配额，哪怕清扫还没轮到它） */
  function usedBytes(groupId) {
    return liveRows(groupId).reduce((sum, row) => sum + (Number(row.size) || 0), 0)
  }

  /** 只按 (groupId, fileId) 一起查：光有 id 不能跨群拿到别的群的文件 */
  function get(groupId, fileId) {
    const row = files[String(fileId ?? '')]
    if (!row || row.groupId !== String(groupId)) return null
    return row
  }

  /**
   * 收一个上传：先写 incoming/<id>.part，成功后再 rename 进 cloud/<groupId>/。
   *
   * 两道配额闸：
   *   ① 有 Content-Length 就先判——别把几百 MB 收完再说超了；
   *   ② 收完再判一次——chunked 没长度，或者两个上传并发把额度吃穿。
   */
  async function upload({ stream, groupId, accountId, name, declaredBytes }) {
    if (!VALID_GROUP.test(String(groupId))) {
      throw new FileError(400, 'invalid_group_id', '群号格式不对')
    }

    const declared = Number(declaredBytes)
    if (Number.isFinite(declared) && declared > limits.maxBytes) {
      throw new FileError(413, 'too_large', `文件超过单文件上限（${formatBytes(limits.maxBytes)}）`)
    }
    const usedBefore = usedBytes(groupId)
    if (Number.isFinite(declared) && usedBefore + declared > limits.quotaBytes) {
      throw quotaError(usedBefore)
    }

    const id = crypto.randomBytes(16).toString('hex')
    const partFile = path.join(incomingDir, `${id}.part`)
    const size = await receiveToPart({ stream, partFile, maxBytes: limits.maxBytes })

    const used = usedBytes(groupId)
    if (used + size > limits.quotaBytes) {
      try {
        fs.rmSync(partFile, { force: true })
      } catch {}
      throw quotaError(used)
    }

    // mkdir 和 rename 挨着写、中间不 await：清扫删空目录不会插进这两句之间
    const finalDir = groupDir(groupId)
    fs.mkdirSync(finalDir, { recursive: true })
    commitPart(partFile, path.join(finalDir, id))

    const uploadedAt = now()
    const row = {
      id,
      groupId: String(groupId),
      accountId,
      name,
      size,
      // mime 只看扩展名白名单，猜不到给 octet-stream（不采信上传方声明的类型）
      mime: mimeOf(name),
      uploadedAt,
      // 固定 30 天：不跟消息条数/漫游窗口走，这是「云端群文件」的定义
      expiresAt: uploadedAt + ttlMs,
    }
    files[id] = row
    save()
    return row
  }

  function quotaError(used) {
    return new FileError(
      413,
      'quota_exceeded',
      `群文件空间不够（已用 ${formatBytes(used)} / ${formatBytes(limits.quotaBytes)}）`,
    )
  }

  /** 磁盘 blob + 元数据一起删。返回是否真的删到了记录。 */
  function remove(groupId, fileId) {
    const id = String(fileId ?? '')
    const row = files[id]
    if (!row || row.groupId !== String(groupId)) return false

    const blob = pathOf(row)
    if (blob) {
      try {
        fs.rmSync(blob, { force: true })
      } catch (err) {
        log(`删除群文件失败（${id}）：${err.message}`)
      }
    }
    delete files[id]
    save()
    pruneGroupDir(row.groupId)
    return true
  }

  /** 群目录空了就顺手删掉，别在 data/cloud/ 下留一堆空壳（非空会抛，忽略即可）。 */
  function pruneGroupDir(groupId) {
    if (!VALID_GROUP.test(String(groupId))) return
    try {
      fs.rmdirSync(groupDir(groupId))
    } catch {}
  }

  /** 清过期文件。启动扫一次 + 每 10 分钟一次；返回删掉的个数。 */
  function sweep() {
    const t = now()
    let removed = 0
    for (const [id, row] of Object.entries(files)) {
      if (!expired(row, t)) continue
      const blob = pathOf(row)
      if (blob) {
        try {
          fs.rmSync(blob, { force: true })
        } catch (err) {
          log(`清理过期群文件失败（${id}）：${err.message}`)
        }
      }
      delete files[id]
      pruneGroupDir(row.groupId)
      removed += 1
    }
    if (removed > 0) {
      save()
      log(`清理过期群文件：${removed} 个`)
    }
    return removed
  }

  // 启动先扫一遍：上次进程留下的过期文件不该等 10 分钟
  sweep()
  const sweepTimer = setInterval(sweep, sweepEveryMs)
  sweepTimer.unref?.()

  function dispose() {
    clearInterval(sweepTimer)
  }

  return { upload, list, get, pathOf, usedBytes, remove, sweep, dispose, limits }
}
