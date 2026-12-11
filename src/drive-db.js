// 网盘元数据：SQLite（Node ≥ 24 内置 node:sqlite，零第三方依赖）。
//
// 布局（dataDir 下）：
//   drive.db   drive_files / drive_folders 两张表（WAL）
//
// 文件字节不在这里，落在 dataDir/drive/<accountId>/<fileId>（见 drive.js）；
// 本文件只管「元数据 + 查询 + 分页 + 配额求和」。
//
// 为什么用 SQLite：网盘要按名字搜索、游标分页、配额求和，JSON 文件全量扫描会随
// 文件数线性变慢；node:sqlite 是 Node 内置模块，部署仍然零依赖。
//
// 为什么写操作都用 BEGIN IMMEDIATE：配额校验和插入必须在同一个写事务里，
// 否则两个并发上传都能看到「还有空间」，然后一起写穿配额。BEGIN IMMEDIATE
// 一开始就拿写锁，不需要在提交时才发现冲突再重试。

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** 表结构以 docs/pod-app/网盘功能方案.md §3 为准；改字段要连同 README 的 schema 摘要一起改。 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS drive_files (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL,
  folder_id     TEXT,
  name          TEXT NOT NULL,
  mime          TEXT NOT NULL,
  size          INTEGER NOT NULL,
  uploader      TEXT NOT NULL,
  uploader_role TEXT NOT NULL CHECK (uploader_role IN ('app','bridge')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drive_files_folder ON drive_files(account_id, folder_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_drive_files_name   ON drive_files(account_id, name);

CREATE TABLE IF NOT EXISTS drive_folders (
  id         TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name       TEXT NOT NULL,
  parent_id  TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drive_folders_parent ON drive_folders(account_id, parent_id, created_at);
`

/** SQLite 变量表默认上限足够，但 IN (…) 太长不值得赌；按 500 一段删。 */
const IN_CHUNK = 500

/**
 * @param {string} dir dataDir
 * @param {{ log?: (msg: string) => void }} [opts]
 */
export function createDriveDb(dir, { log = () => {} } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const dbFile = path.join(dir, 'drive.db')
  const db = new DatabaseSync(dbFile)

  // WAL：读写不互相阻塞；synchronous=NORMAL 在 WAL 下足够（崩溃最多丢最后一个事务）。
  // 第一次建库时这两句会顺手创建 drive.db-wal / drive.db-shm，属正常现象。
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA synchronous = NORMAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec(SCHEMA)
  // 版本号留给以后迁移；本轮没有旧网盘数据要迁，先固定 1
  db.exec('PRAGMA user_version = 1;')

  /** 相同 SQL 只 prepare 一次（分页/搜索的 SQL 组合有限） */
  const statements = new Map()
  function stmt(sql) {
    let prepared = statements.get(sql)
    if (!prepared) {
      prepared = db.prepare(sql)
      statements.set(sql, prepared)
    }
    return prepared
  }

  // ── 事务 ─────────────────────────────────────────────

  /** 同步事务：BEGIN IMMEDIATE → fn() → COMMIT；抛错自动 ROLLBACK 后原样抛出。 */
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  // ── 文件 ─────────────────────────────────────────────

  function insertFile(row) {
    stmt(
      `INSERT INTO drive_files
         (id, account_id, folder_id, name, mime, size, uploader, uploader_role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.account_id,
      row.folder_id ?? null,
      row.name,
      row.mime,
      row.size,
      row.uploader,
      row.uploader_role,
      row.created_at,
      row.updated_at,
    )
  }

  function getFile(accountId, id) {
    return stmt('SELECT * FROM drive_files WHERE account_id = ? AND id = ?').get(accountId, id) ?? null
  }

  /** 只按 id 查（/files/:id 双 store 查找用）；调用方自己校验归属账号。 */
  function getFileById(id) {
    return stmt('SELECT * FROM drive_files WHERE id = ?').get(id) ?? null
  }

  /** 返回是否删到了行；磁盘 blob 由上层按 row 删。 */
  function deleteFile(accountId, id) {
    return Number(stmt('DELETE FROM drive_files WHERE account_id = ? AND id = ?').run(accountId, id).changes) > 0
  }

  function deleteFileById(id) {
    return Number(stmt('DELETE FROM drive_files WHERE id = ?').run(id).changes) > 0
  }

  /**
   * 改文件。patch 里没出现的字段不动：
   * name / folderId（undefined = 不动，null = 移到根）/ updatedAt。
   */
  function updateFile(accountId, id, { name, folderId, updatedAt } = {}) {
    const sets = []
    const params = []
    if (name !== undefined) {
      sets.push('name = ?')
      params.push(name)
    }
    if (folderId !== undefined) {
      sets.push('folder_id = ?')
      params.push(folderId)
    }
    if (updatedAt !== undefined) {
      sets.push('updated_at = ?')
      params.push(updatedAt)
    }
    if (!sets.length) return false
    params.push(accountId, id)
    return (
      Number(db.prepare(`UPDATE drive_files SET ${sets.join(', ')} WHERE account_id = ? AND id = ?`).run(...params).changes) > 0
    )
  }

  /** 账号已用字节数（配额求和）。 */
  function usedBytes(accountId) {
    const row = stmt('SELECT COALESCE(SUM(size), 0) AS total FROM drive_files WHERE account_id = ?').get(accountId)
    return Number(row?.total ?? 0)
  }

  function folderCounts(accountId, folderIds) {
    const out = new Map()
    if (!folderIds.length) return out
    const placeholders = folderIds.map(() => '?').join(', ')
    const rows = stmt(
      `SELECT folder_id, COUNT(*) AS n FROM drive_files
        WHERE account_id = ? AND folder_id IN (${placeholders})
        GROUP BY folder_id`,
    ).all(accountId, ...folderIds)
    for (const row of rows) out.set(row.folder_id, Number(row.n))
    return out
  }

  /** 列表名：同一层按 created_at 倒序、id 倒序；before 是游标（不含）。 */
  function listFiles({ accountId, folderId = null, q = '', before = null, limit }) {
    const where = ['account_id = ?']
    const params = [accountId]
    if (q) {
      where.push("name LIKE ? ESCAPE '\\'")
      params.push(`%${escapeLike(q)}%`)
    } else {
      // IS 同时覆盖 NULL 和相等，换掉 `folder_id = ?` 的 NULL 不匹配问题
      where.push('folder_id IS ?')
      params.push(folderId ?? null)
    }
    if (before) {
      where.push('(created_at < ? OR (created_at = ? AND id < ?))')
      params.push(before.createdAt, before.createdAt, before.id)
    }
    params.push(limit)
    return stmt(
      `SELECT * FROM drive_files WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(...params)
  }

  /** 删账号时用：一次取出全部文件行（删除前把 blob 路径捞出来）。 */
  function listAllFiles(accountId) {
    return stmt('SELECT * FROM drive_files WHERE account_id = ? ORDER BY created_at DESC, id DESC').all(accountId)
  }

  // ── 文件夹 ───────────────────────────────────────────

  function insertFolder(row) {
    stmt('INSERT INTO drive_folders (id, account_id, name, parent_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
      row.id,
      row.account_id,
      row.name,
      row.parent_id ?? null,
      row.created_at,
    )
  }

  function getFolder(accountId, id) {
    return stmt('SELECT * FROM drive_folders WHERE account_id = ? AND id = ?').get(accountId, id) ?? null
  }

  /** 当前层文件夹：同层按 created_at 正序（老的在前）。 */
  function listFolders(accountId, parentId = null) {
    return stmt(
      'SELECT * FROM drive_folders WHERE account_id = ? AND parent_id IS ? ORDER BY created_at ASC, id ASC',
    ).all(accountId, parentId ?? null)
  }

  /** 直接子文件夹（改名/移动时判环用）。 */
  function listChildFolders(accountId, parentId) {
    return stmt(
      'SELECT * FROM drive_folders WHERE account_id = ? AND parent_id = ? ORDER BY created_at ASC, id ASC',
    ).all(accountId, parentId)
  }

  /** patch：name / parentId（undefined = 不动，null = 根）。 */
  function updateFolder(accountId, id, { name, parentId } = {}) {
    const sets = []
    const params = []
    if (name !== undefined) {
      sets.push('name = ?')
      params.push(name)
    }
    if (parentId !== undefined) {
      sets.push('parent_id = ?')
      params.push(parentId)
    }
    if (!sets.length) return false
    params.push(accountId, id)
    return (
      Number(
        db.prepare(`UPDATE drive_folders SET ${sets.join(', ')} WHERE account_id = ? AND id = ?`).run(...params).changes,
      ) > 0
    )
  }

  function deleteFolder(accountId, id) {
    return Number(stmt('DELETE FROM drive_folders WHERE account_id = ? AND id = ?').run(accountId, id).changes) > 0
  }

  /** 直接在这个文件夹里的文件（删文件夹 mode=move 时移到根）。 */
  function listDirectFiles(accountId, folderId) {
    return stmt(
      'SELECT * FROM drive_files WHERE account_id = ? AND folder_id = ? ORDER BY created_at DESC, id DESC',
    ).all(accountId, folderId)
  }

  function moveFolderFilesToRoot(accountId, folderId) {
    return Number(
      stmt('UPDATE drive_files SET folder_id = NULL WHERE account_id = ? AND folder_id = ?').run(accountId, folderId)
        .changes,
    )
  }

  function reparentChildFolders(accountId, folderId, parentId) {
    return Number(
      stmt('UPDATE drive_folders SET parent_id = ? WHERE account_id = ? AND parent_id = ?').run(
        parentId ?? null,
        accountId,
        folderId,
      ).changes,
    )
  }

  /** 整棵子树（含自己）的文件夹 id；UNION 去重，万一有脏环也不会死循环。 */
  function subtreeFolderIds(accountId, rootId) {
    const rows = stmt(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM drive_folders WHERE account_id = ? AND id = ?
         UNION
         SELECT f.id FROM drive_folders f JOIN sub s ON f.parent_id = s.id WHERE f.account_id = ?
       )
       SELECT id FROM sub`,
    ).all(accountId, rootId, accountId)
    return rows.map((row) => row.id)
  }

  /** 整棵子树里的文件行（删文件夹 mode=purge 用）。 */
  function subtreeFiles(accountId, rootId) {
    return stmt(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM drive_folders WHERE account_id = ? AND id = ?
         UNION
         SELECT f.id FROM drive_folders f JOIN sub s ON f.parent_id = s.id WHERE f.account_id = ?
       )
       SELECT * FROM drive_files WHERE account_id = ? AND folder_id IN (SELECT id FROM sub)`,
    ).all(accountId, rootId, accountId, accountId)
  }

  function deleteFilesByIds(accountId, ids) {
    let removed = 0
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const chunk = ids.slice(i, i + IN_CHUNK)
      if (!chunk.length) continue
      const placeholders = chunk.map(() => '?').join(', ')
      removed += Number(
        stmt(`DELETE FROM drive_files WHERE account_id = ? AND id IN (${placeholders})`).run(accountId, ...chunk).changes,
      )
    }
    return removed
  }

  function deleteFoldersByIds(accountId, ids) {
    let removed = 0
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const chunk = ids.slice(i, i + IN_CHUNK)
      if (!chunk.length) continue
      const placeholders = chunk.map(() => '?').join(', ')
      removed += Number(
        stmt(`DELETE FROM drive_folders WHERE account_id = ? AND id IN (${placeholders})`).run(accountId, ...chunk)
          .changes,
      )
    }
    return removed
  }

  function deleteAllFiles(accountId) {
    return Number(stmt('DELETE FROM drive_files WHERE account_id = ?').run(accountId).changes)
  }

  function deleteAllFolders(accountId) {
    return Number(stmt('DELETE FROM drive_folders WHERE account_id = ?').run(accountId).changes)
  }

  // ── 生命周期 ─────────────────────────────────────────

  function close() {
    statements.clear()
    try {
      db.close()
    } catch (err) {
      log(`关闭 drive.db 失败：${err.message}`)
    }
  }

  return {
    file: dbFile,
    tx,
    // 文件
    insertFile,
    getFile,
    getFileById,
    updateFile,
    deleteFile,
    deleteFileById,
    usedBytes,
    folderCounts,
    listFiles,
    listAllFiles,
    // 文件夹
    insertFolder,
    getFolder,
    listFolders,
    listChildFolders,
    updateFolder,
    deleteFolder,
    listDirectFiles,
    moveFolderFilesToRoot,
    reparentChildFolders,
    subtreeFolderIds,
    subtreeFiles,
    deleteFilesByIds,
    deleteFoldersByIds,
    deleteAllFiles,
    deleteAllFolders,
    close,
  }
}

/** LIKE 里 % 和 _ 是通配符，_ 和 \ 也要转义（ESCAPE '\'）。 */
function escapeLike(raw) {
  return String(raw).replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

export { SCHEMA as DRIVE_SCHEMA }
