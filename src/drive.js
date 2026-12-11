// 网盘（协议 3）：账号级文件柜。
//
// 一个 accountId 一个盘：同账号的用户端 app token 与该账号所有 chatId 的 bridge
// token 读写同一个盘；不同账号完全隔离。元数据在 SQLite（drive-db.js），
// 字节落在 dataDir/drive/<accountId>/<fileId>。
//
// 和聊天附件（files.js）是两套存储、两套生命周期：
//   聊天附件  跟消息走：消息被漫游窗口挤掉时一起删，缓冲文件还会 TTL 过期
//   网盘文件  长期保留，直到用户手动删；聊天附件只能通过 /drive/import 主动复制进来
// 两者不建映射表，只共享 cleanFileName / mimeOf / .part→rename 这几段公共逻辑。
//
// 文件字节的目录名只允许 [A-Za-z0-9_-]：accountId 来自中继自己发的号（u1…），
// 但元数据被手改或以后换来源时，绝不能让一个 .. 拼出 dataDir 之外的路径。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createDriveDb } from './drive-db.js'
import { FileError, cleanFileName, commitPart, formatBytes, mimeOf, receiveToPart } from './files.js'

const MB = 1024 * 1024

/** 单文件上限默认 100 MB、账号总量默认 1 GB（方案 §3） */
export const DRIVE_DEFAULT_FILE_MAX_BYTES = 100 * MB
export const DRIVE_DEFAULT_QUOTA_BYTES = 1024 * MB

export const DRIVE_DEFAULT_LIMIT = 50
export const DRIVE_MAX_LIMIT = 200

/** 文件夹名上限：只用于显示，不进路径，宽一点没关系 */
const FOLDER_NAME_MAX = 100

/** 账号目录名白名单（防路径穿越） */
const ACCOUNT_DIR = /^[A-Za-z0-9_-]+$/
/** 文件/文件夹 id 都是 32 位 hex，和聊天附件同一套形状 */
const HEX_ID = /^[0-9a-f]{32}$/

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

/**
 * @param {object} opts
 * @param {string} opts.dir                                   dataDir
 * @param {object} [opts.config]                              driveFileMaxBytes / driveQuotaBytes
 * @param {() => number} [opts.now]
 * @param {(msg: string) => void} [opts.log]
 */
export function createDriveStore({ dir, config = {}, now = () => Date.now(), log = () => {} }) {
  const driveDir = path.join(dir, 'drive')
  const incomingDir = path.join(dir, 'incoming')
  for (const d of [driveDir, incomingDir]) fs.mkdirSync(d, { recursive: true })

  const db = createDriveDb(dir, { log })

  // 手搓 config（测试/嵌入）不该因为少两个字段就炸，给和 DEFAULTS 一致的下限
  const limits = {
    maxBytes:
      Number.isInteger(config.driveFileMaxBytes) && config.driveFileMaxBytes > 0
        ? config.driveFileMaxBytes
        : DRIVE_DEFAULT_FILE_MAX_BYTES,
    quotaBytes:
      Number.isInteger(config.driveQuotaBytes) && config.driveQuotaBytes > 0
        ? config.driveQuotaBytes
        : DRIVE_DEFAULT_QUOTA_BYTES,
  }

  // ── 路径 / 视图 ──────────────────────────────────────

  /** accountId → 磁盘目录名；不在白名单里直接拒绝（绝不让它拼出 dataDir 之外的路径）。 */
  function accountDirName(accountId) {
    const id = String(accountId ?? '')
    if (!ACCOUNT_DIR.test(id)) throw new FileError(400, 'invalid_account_id', '账号 ID 不合法')
    return id
  }

  /** 原始行 → 磁盘路径；元数据里的 account_id / id 被手改成非法值时返回 null。 */
  function pathOfRow(row) {
    if (!row) return null
    const accountId = String(row.account_id ?? '')
    const id = String(row.id ?? '')
    if (!ACCOUNT_DIR.test(accountId) || !HEX_ID.test(id)) return null
    return path.join(driveDir, accountId, id)
  }

  function fileView(row) {
    return {
      id: row.id,
      folderId: row.folder_id ?? null,
      name: row.name,
      mime: row.mime,
      size: Number(row.size),
      uploader: row.uploader,
      uploaderRole: row.uploader_role,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function folderView(row, fileCount) {
    const view = {
      id: row.id,
      name: row.name,
      parentId: row.parent_id ?? null,
      createdAt: row.created_at,
    }
    if (fileCount !== undefined) view.fileCount = fileCount
    return view
  }

  function folderCountOf(accountId, folderId) {
    return db.folderCounts(accountId, [folderId]).get(folderId) ?? 0
  }

  function newId() {
    return crypto.randomBytes(16).toString('hex')
  }

  // ── 校验 ─────────────────────────────────────────────

  function normalizeFileName(raw) {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) throw new FileError(400, 'missing_file_name', '缺少文件名')
    return cleanFileName(trimmed)
  }

  function normalizeFolderName(raw) {
    const name = String(raw ?? '').trim()
    if (!name || name.length > FOLDER_NAME_MAX) {
      throw new FileError(400, 'invalid_name', `文件夹名 1–${FOLDER_NAME_MAX} 字`)
    }
    // 只用于显示：控制字符会把列表排版弄乱，直接拒掉
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      throw new FileError(400, 'invalid_name', '文件夹名不能包含控制字符')
    }
    return name
  }

  function requireFolder(accountId, folderId) {
    const row = HEX_ID.test(String(folderId ?? '')) ? db.getFolder(accountId, String(folderId)) : null
    if (!row) throw new FileError(404, 'folder_not_found', '文件夹不存在')
    return row
  }

  function tooLargeError() {
    return new FileError(413, 'too_large', `文件超过网盘单文件上限（${formatBytes(limits.maxBytes)}）`)
  }

  function quotaError(used) {
    return new FileError(
      413,
      'quota_exceeded',
      `网盘空间不够（已用 ${formatBytes(used)} / ${formatBytes(limits.quotaBytes)}）`,
    )
  }

  function clampLimit(raw) {
    if (raw === undefined || raw === null || raw === '') return DRIVE_DEFAULT_LIMIT
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 1) {
      throw new FileError(400, 'invalid_limit', `limit 必须是 1–${DRIVE_MAX_LIMIT} 的整数`)
    }
    return Math.min(DRIVE_MAX_LIMIT, Math.floor(n))
  }

  /** 游标：created_at:id 的 base64url，不透明；坏游标 400 而不是静默回到第一页。 */
  function encodeCursor(row) {
    return Buffer.from(`${row.created_at}:${row.id}`, 'utf8').toString('base64url')
  }

  function decodeCursor(raw) {
    if (raw === null || raw === undefined || raw === '') return null
    try {
      const text = Buffer.from(String(raw), 'base64url').toString('utf8')
      const idx = text.lastIndexOf(':')
      if (idx <= 0) throw new Error('缺少分隔符')
      const createdAt = Number(text.slice(0, idx))
      const id = text.slice(idx + 1)
      if (!Number.isFinite(createdAt) || !HEX_ID.test(id)) throw new Error('格式不对')
      return { createdAt, id }
    } catch {
      throw new FileError(400, 'invalid_cursor', '分页游标不合法')
    }
  }

  /** targetParentId 是不是 folderId 的子孙（含自己）：是的话移动会成环。 */
  function isSelfOrDescendant(accountId, candidateParentId, folderId) {
    let current = db.getFolder(accountId, candidateParentId)
    const seen = new Set()
    while (current) {
      if (current.id === folderId) return true
      if (seen.has(current.id)) break // 脏数据成环时别死循环
      seen.add(current.id)
      if (!current.parent_id) break
      current = db.getFolder(accountId, current.parent_id)
    }
    return false
  }

  // ── 列表 ─────────────────────────────────────────────

  /**
   * 列表：当前层的文件夹 + 文件 + 已用/配额。
   *
   * q 非空 = 全账号按文件名搜索（只搜文件；folder 参数忽略，folders 返回 []）。
   * 分页只作用于文件；文件夹在同一层一次给全（网盘规模下不会多到需要分页）。
   */
  function list({ accountId, folderId = null, q = '', cursor = null, limit } = {}) {
    const account = accountDirName(accountId)
    const pageLimit = clampLimit(limit)
    const search = String(q ?? '').trim()
    const before = decodeCursor(cursor)
    const rawFolder = folderId === null || folderId === undefined ? '' : String(folderId).trim()

    let folder = null
    if (!search && rawFolder) folder = requireFolder(account, rawFolder)

    const folders = []
    if (!search) {
      const folderRows = db.listFolders(account, folder ? folder.id : null)
      const counts = db.folderCounts(
        account,
        folderRows.map((row) => row.id),
      )
      for (const row of folderRows) folders.push(folderView(row, counts.get(row.id) ?? 0))
    }

    const rows = db.listFiles({
      accountId: account,
      folderId: folder ? folder.id : null,
      q: search,
      before,
      limit: pageLimit + 1,
    })
    let files = rows
    let nextCursor = null
    if (rows.length > pageLimit) {
      files = rows.slice(0, pageLimit)
      nextCursor = encodeCursor(files[files.length - 1])
    }

    return {
      folder: folder ? folderView(folder, folderCountOf(account, folder.id)) : null,
      folders,
      files: files.map(fileView),
      usage: { usedBytes: db.usedBytes(account), quotaBytes: limits.quotaBytes },
      nextCursor,
    }
  }

  // ── 文件夹 ───────────────────────────────────────────

  function createFolder({ accountId, name, parentId = null }) {
    const account = accountDirName(accountId)
    const folderName = normalizeFolderName(name)
    const rawParent = parentId === null || parentId === undefined ? '' : String(parentId).trim()
    const parent = rawParent ? requireFolder(account, rawParent) : null
    const row = {
      id: newId(),
      account_id: account,
      name: folderName,
      parent_id: parent ? parent.id : null,
      created_at: now(),
    }
    db.insertFolder(row)
    return folderView(row, 0)
  }

  /**
   * 改名 / 移动。changes 里没出现的字段不动：
   * name；parentId（null/'' = 移到根）。
   */
  function updateFolder({ accountId, folderId, changes = {} }) {
    const account = accountDirName(accountId)
    const folder = requireFolder(account, folderId)
    const patch = {}

    if (hasOwn(changes, 'name')) patch.name = normalizeFolderName(changes.name)
    if (hasOwn(changes, 'parentId')) {
      const rawParent = changes.parentId === null || changes.parentId === undefined ? '' : String(changes.parentId).trim()
      if (!rawParent) {
        patch.parentId = null
      } else {
        const parent = requireFolder(account, rawParent)
        if (isSelfOrDescendant(account, parent.id, folder.id)) {
          throw new FileError(400, 'folder_cycle', '不能把文件夹移动到它自己或它的子文件夹里')
        }
        patch.parentId = parent.id
      }
    }

    if (Object.keys(patch).length) db.updateFolder(account, folder.id, patch)
    const updated = db.getFolder(account, folder.id)
    return folderView(updated, folderCountOf(account, updated.id))
  }

  /**
   * 删文件夹。
   * - mode=move（默认）：文件夹里直接放的文件移到根，子文件夹挂到它的上级，只删文件夹本身；
   * - mode=purge：整棵子树（含子文件夹）里的文件一起删。
   */
  function deleteFolder({ accountId, folderId, mode = 'move' }) {
    const account = accountDirName(accountId)
    const normalized = String(mode ?? 'move').trim() || 'move'
    if (normalized !== 'move' && normalized !== 'purge') {
      throw new FileError(400, 'invalid_mode', 'mode 只能是 move 或 purge')
    }
    const folder = requireFolder(account, folderId)

    if (normalized === 'purge') {
      const folderIds = db.subtreeFolderIds(account, folder.id)
      const fileRows = db.subtreeFiles(account, folder.id)
      db.tx(() => {
        db.deleteFilesByIds(account, fileRows.map((row) => row.id))
        db.deleteFoldersByIds(account, folderIds)
      })
      for (const row of fileRows) removeBlob(row)
      pruneAccountDir(account)
      return { id: folder.id, mode: normalized, movedFiles: 0, deletedFiles: fileRows.length }
    }

    const movedFiles = db.tx(() => {
      const moved = db.moveFolderFilesToRoot(account, folder.id)
      // 子文件夹挂到被删文件夹的上级：整棵子树不会因为删中间一层而变成孤儿
      db.reparentChildFolders(account, folder.id, folder.parent_id)
      db.deleteFolder(account, folder.id)
      return moved
    })
    return { id: folder.id, mode: normalized, movedFiles, deletedFiles: 0 }
  }

  // ── 文件 ─────────────────────────────────────────────

  /**
   * 收一个上传：先写 incoming/<id>.part，收完再在事务里做配额校验 + 插入元数据，
   * 最后 rename 到 drive/<accountId>/<id>。
   *
   * 两道配额闸：
   *   ① 有 Content-Length 就先判——别把几百 MB 收完再说超了；
   *   ② 收完在 BEGIN IMMEDIATE 里再判一次——chunked 没长度，或者两个上传并发。
   */
  async function upload({
    stream,
    accountId,
    name,
    folderId = null,
    uploader,
    uploaderRole = 'app',
    declaredBytes,
  }) {
    const account = accountDirName(accountId)
    const fileName = normalizeFileName(name)
    const rawFolder = folderId === null || folderId === undefined ? '' : String(folderId).trim()
    const folder = rawFolder ? requireFolder(account, rawFolder) : null

    const declared = Number(declaredBytes)
    if (Number.isFinite(declared) && declared > limits.maxBytes) throw tooLargeError()
    if (Number.isFinite(declared) && db.usedBytes(account) + declared > limits.quotaBytes) {
      throw quotaError(db.usedBytes(account))
    }

    const id = newId()
    const partFile = path.join(incomingDir, `${id}.part`)
    const size = await receiveToPart({ stream, partFile, maxBytes: limits.maxBytes })

    const at = now()
    const row = {
      id,
      account_id: account,
      folder_id: folder ? folder.id : null,
      name: fileName,
      // mime 只看扩展名白名单，猜不到给 octet-stream（不采信上传方声明的类型）
      mime: mimeOf(fileName),
      size,
      uploader: String(uploader ?? account),
      uploader_role: uploaderRole === 'bridge' ? 'bridge' : 'app',
      created_at: at,
      updated_at: at,
    }

    try {
      db.tx(() => {
        // 收字节期间目标文件夹可能被别的请求删掉：提交前再确认一次，
        // 否则会插进一个已不存在的 folder_id（文件永远列不出来，只占配额）。
        if (folder && !db.getFolder(account, folder.id)) {
          throw new FileError(404, 'folder_not_found', '文件夹不存在')
        }
        const used = db.usedBytes(account)
        if (used + size > limits.quotaBytes) throw quotaError(used)
        db.insertFile(row)
      })
    } catch (err) {
      try {
        fs.rmSync(partFile, { force: true })
      } catch {}
      throw err
    }

    try {
      const accountDir = path.join(driveDir, account)
      fs.mkdirSync(accountDir, { recursive: true })
      commitPart(partFile, path.join(accountDir, row.id))
    } catch (err) {
      // 落盘失败：把刚插入的元数据回滚掉，别留一个永远下载不到的幽灵行
      db.deleteFile(account, row.id)
      throw err
    }

    return fileView(row)
  }

  /** 只按 id 查（/files/:id 双 store 查找用）；调用方自己校验归属账号。 */
  function getRawFile(fileId) {
    const id = String(fileId ?? '')
    if (!HEX_ID.test(id)) return null
    return db.getFileById(id)
  }

  /** 本账号的文件；不属于自己的一律当作不存在（/drive 路由已经先挡了账号）。 */
  function getFile(accountId, fileId) {
    const account = accountDirName(accountId)
    const id = String(fileId ?? '')
    if (!HEX_ID.test(id)) return null
    const row = db.getFile(account, id)
    return row ? fileView(row) : null
  }

  /** 改名 / 移动。changes：name；folderId（null/'' = 移到根）。 */
  function updateFile({ accountId, fileId, changes = {} }) {
    const account = accountDirName(accountId)
    const id = String(fileId ?? '')
    const row = HEX_ID.test(id) ? db.getFile(account, id) : null
    if (!row) throw new FileError(404, 'file_not_found', '文件不存在')

    const patch = {}
    if (hasOwn(changes, 'name')) patch.name = normalizeFileName(changes.name)
    if (hasOwn(changes, 'folderId')) {
      const rawFolder = changes.folderId === null || changes.folderId === undefined ? '' : String(changes.folderId).trim()
      patch.folderId = rawFolder ? requireFolder(account, rawFolder).id : null
    }
    if (!Object.keys(patch).length) return fileView(row)

    patch.updatedAt = now()
    db.updateFile(account, row.id, patch)
    return fileView(db.getFile(account, row.id))
  }

  /** 删文件（元数据 + 磁盘 blob）。返回是否删到了行。 */
  function deleteFile(accountId, fileId) {
    const account = accountDirName(accountId)
    const id = String(fileId ?? '')
    const row = HEX_ID.test(id) ? db.getFile(account, id) : null
    if (!row) return false
    db.tx(() => db.deleteFile(account, row.id))
    removeBlob(row)
    pruneAccountDir(account)
    return true
  }

  /** 元数据在、blob 没了：删掉幽灵行（下载时自愈用）。 */
  function forgetFile(fileId) {
    return db.deleteFileById(String(fileId ?? ''))
  }

  /** 账号注销：盘里的元数据和磁盘文件一起清。返回删掉的文件数。 */
  function removeAccount(accountId) {
    const account = accountDirName(accountId)
    const fileRows = db.listAllFiles(account)
    db.tx(() => {
      db.deleteAllFiles(account)
      db.deleteAllFolders(account)
    })
    for (const row of fileRows) removeBlob(row)
    // blob 已按行删过；整目录兜底（防止有孤儿文件），账号名在白名单里，删不到外面
    try {
      fs.rmSync(path.join(driveDir, account), { recursive: true, force: true })
    } catch (err) {
      log(`清理网盘账号目录失败（${account}）：${err.message}`)
    }
    return fileRows.length
  }

  // ── 磁盘 ─────────────────────────────────────────────

  /** 删 blob；失败只记日志（元数据已删，blob 不会再有入口）。 */
  function removeBlob(row) {
    const blob = pathOfRow(row)
    if (!blob) return false
    try {
      fs.rmSync(blob, { force: true })
      return true
    } catch (err) {
      log(`删除网盘文件失败（${row.id}）：${err.message}`)
      return false
    }
  }

  /** 账号目录空了就顺手删掉，不在 data/drive/ 下留空壳（非空会抛，忽略）。 */
  function pruneAccountDir(accountId) {
    try {
      fs.rmdirSync(path.join(driveDir, accountId))
    } catch {}
  }

  function dispose() {
    db.close()
  }

  return {
    limits,
    list,
    createFolder,
    updateFolder,
    deleteFolder,
    upload,
    getFile,
    getRawFile,
    updateFile,
    deleteFile,
    forgetFile,
    removeAccount,
    pathOfRow,
    dispose,
  }
}
