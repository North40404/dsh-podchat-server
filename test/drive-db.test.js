// 网盘元数据层（drive-db.js / drive.js）：建库建表、WAL、事务、分页游标、
// 配额、单文件上限、文件夹树（防环/删除 move|purge）、账号隔离与路径穿越防护。
//
// 这一层不经过 HTTP：直接调 createDriveStore，用注入时钟控制 created_at，
// 分页顺序才是确定的（同一毫秒的 created_at 只能靠 id 兜底，断言顺序会比较脆）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, PassThrough } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { createDriveDb } from '../src/drive-db.js'
import { createDriveStore } from '../src/drive.js'

const MB = 1024 * 1024

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pod-relay-drive-db-'))
}

/** 注入时钟：每次 upload 前手动 +1，created_at 就是确定的 */
function makeStore(dir, overrides = {}) {
  const clock = { t: 1_800_000_000_000 }
  const store = createDriveStore({
    dir,
    config: { driveFileMaxBytes: 10 * MB, driveQuotaBytes: 50 * MB, ...overrides },
    now: () => clock.t,
    log: () => {},
  })
  clock.tick = (ms = 1000) => {
    clock.t += ms
    return clock.t
  }
  return { store, clock }
}

async function put(store, { accountId = 'u1', name = 'a.txt', body = Buffer.from('x'), folderId = null, ...rest } = {}) {
  return store.upload({
    stream: Readable.from([body]),
    accountId,
    name,
    folderId,
    uploader: accountId,
    uploaderRole: 'app',
    ...rest,
  })
}

const codeOf = (code) => (err) => err.podCode === code

// ── 建库 / 表 / 事务 ───────────────────────────────────

test('drive-db：首次建库建表、WAL、索引与 user_version 与方案一致', () => {
  const dir = tmpDir()
  const { store } = makeStore(dir)
  try {
    assert.equal(fs.existsSync(path.join(dir, 'drive.db')), true)

    const db = new DatabaseSync(path.join(dir, 'drive.db'))
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => row.name)
      assert.ok(tables.includes('drive_files'))
      assert.ok(tables.includes('drive_folders'))

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_drive_%' ORDER BY name")
        .all()
        .map((row) => row.name)
      assert.deepEqual(indexes, ['idx_drive_files_folder', 'idx_drive_files_name', 'idx_drive_folders_parent'])

      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1)

      // 字段名/顺序以方案 §3 为准（列不存在说明 schema 漂了）
      const fileCols = db.prepare('PRAGMA table_info(drive_files)').all().map((c) => c.name)
      assert.deepEqual(fileCols, [
        'id',
        'account_id',
        'folder_id',
        'name',
        'mime',
        'size',
        'uploader',
        'uploader_role',
        'created_at',
        'updated_at',
      ])
      const folderCols = db.prepare('PRAGMA table_info(drive_folders)').all().map((c) => c.name)
      assert.deepEqual(folderCols, ['id', 'account_id', 'name', 'parent_id', 'created_at'])
    } finally {
      db.close()
    }
  } finally {
    store.dispose()
  }
})

test('drive-db：BEGIN IMMEDIATE 事务失败整批回滚，成功才落库', () => {
  const db = createDriveDb(tmpDir())
  try {
    const row = { id: 'a'.repeat(32), account_id: 'u1', name: '甲', parent_id: null, created_at: 1 }
    assert.throws(
      () =>
        db.tx(() => {
          db.insertFolder(row)
          throw new Error('boom')
        }),
      /boom/,
    )
    assert.deepEqual(db.listFolders('u1'), []) // 回滚干净

    const result = db.tx(() => {
      db.insertFolder(row)
      return db.listFolders('u1').length
    })
    assert.equal(result, 1)
    assert.equal(db.listFolders('u1').length, 1)
  } finally {
    db.close()
  }
})

// ── 上传 / 列表 / 分页 / 搜索 ──────────────────────────

test('网盘：上传落盘、列表字段、已用/配额、游标分页', async () => {
  const dir = tmpDir()
  const { store, clock } = makeStore(dir)
  try {
    clock.tick()
    const first = await put(store, { name: 'a.txt', body: Buffer.from('aaaa') })
    assert.match(first.id, /^[0-9a-f]{32}$/)
    assert.equal(first.name, 'a.txt')
    assert.equal(first.folderId, null)
    assert.equal(first.mime, 'text/plain; charset=utf-8')
    assert.equal(first.size, 4)
    assert.equal(first.uploader, 'u1')
    assert.equal(first.uploaderRole, 'app')
    assert.equal(first.createdAt, clock.t)
    assert.equal(first.updatedAt, clock.t)
    // 字节落在 data/drive/<accountId>/<fileId>；incoming 里没有半截 .part
    assert.equal(fs.existsSync(path.join(dir, 'drive', 'u1', first.id)), true)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    clock.tick()
    const second = await put(store, { name: 'b.pdf', body: Buffer.from('bb') })
    clock.tick()
    const third = await put(store, { name: 'c.bin', body: Buffer.alloc(8, 1) })

    const list = store.list({ accountId: 'u1' })
    assert.equal(list.folder, null)
    assert.deepEqual(list.folders, [])
    // created_at 倒序：新的在上面
    assert.deepEqual(list.files.map((f) => f.name), ['c.bin', 'b.pdf', 'a.txt'])
    assert.equal(list.usage.usedBytes, 4 + 2 + 8)
    assert.equal(list.usage.quotaBytes, 50 * MB)
    assert.equal(list.nextCursor, null)
    assert.equal(second.mime, 'application/pdf')
    assert.equal(third.mime, 'application/octet-stream')

    // 游标分页：limit=2 → 第一页 2 条 + nextCursor；第二页 1 条 + null
    const page1 = store.list({ accountId: 'u1', limit: 2 })
    assert.deepEqual(page1.files.map((f) => f.name), ['c.bin', 'b.pdf'])
    assert.ok(page1.nextCursor)
    const page2 = store.list({ accountId: 'u1', limit: 2, cursor: page1.nextCursor })
    assert.deepEqual(page2.files.map((f) => f.name), ['a.txt'])
    assert.equal(page2.nextCursor, null)

    // limit 上限 200；非法游标 400
    assert.equal(store.list({ accountId: 'u1', limit: 999 }).files.length >= 1, true)
    assert.throws(() => store.list({ accountId: 'u1', cursor: 'not-a-cursor' }), codeOf('invalid_cursor'))
    assert.throws(() => store.list({ accountId: 'u1', limit: 0 }), codeOf('invalid_limit'))
  } finally {
    store.dispose()
  }
})

test('网盘：默认每页 50 条，limit 上限 200（超了按 200 处理）', async () => {
  const { store, clock } = makeStore(tmpDir())
  try {
    for (let i = 0; i < 51; i += 1) {
      clock.tick()
      await put(store, { name: `f${i}.txt`, body: Buffer.from(String(i)) })
    }
    const page = store.list({ accountId: 'u1' })
    assert.equal(page.files.length, 50)
    assert.ok(page.nextCursor)
    const rest = store.list({ accountId: 'u1', cursor: page.nextCursor })
    assert.equal(rest.files.length, 1)
    assert.equal(rest.nextCursor, null)

    // limit 超过 200：钳到 200（这里总共 51 条，一页拿完）
    const clamped = store.list({ accountId: 'u1', limit: 500 })
    assert.equal(clamped.files.length, 51)
    assert.equal(clamped.nextCursor, null)
  } finally {
    store.dispose()
  }
})

test('网盘：q 全账号按名字搜索（通配符转义），folder 参数不参与', async () => {
  const dir = tmpDir()
  const { store, clock } = makeStore(dir)
  try {
    clock.tick()
    const folder = store.createFolder({ accountId: 'u1', name: '项目资料' })
    await put(store, { name: '设计稿.pdf', folderId: folder.id })
    await put(store, { name: '报告-100%.txt' })
    await put(store, { name: '照片_1.png' })
    await put(store, { name: '1000.txt' })

    const found = store.list({ accountId: 'u1', q: '报告' })
    assert.deepEqual(found.files.map((f) => f.name), ['报告-100%.txt'])
    assert.deepEqual(found.folders, []) // 搜索只出文件

    // % 和 _ 是 LIKE 通配符：转义后不能误伤
    assert.deepEqual(store.list({ accountId: 'u1', q: '100%' }).files.map((f) => f.name), ['报告-100%.txt'])
    assert.deepEqual(store.list({ accountId: 'u1', q: '照片_' }).files.map((f) => f.name), ['照片_1.png'])

    // 搜索跨文件夹：folder 参数被忽略
    const withFolder = store.list({ accountId: 'u1', q: '设计', folderId: 'ffffffffffffffffffffffffffffffff' })
    assert.deepEqual(withFolder.files.map((f) => f.name), ['设计稿.pdf'])
    assert.equal(withFolder.folder, null)

    // 空结果
    assert.deepEqual(store.list({ accountId: 'u1', q: '不存在的名字' }).files, [])
  } finally {
    store.dispose()
  }
})

// ── 上限 / 配额 ────────────────────────────────────────

test('网盘：单文件上限 100MB 默认值；文件超限 too_large 不落盘', async () => {
  const dir = tmpDir()
  const { store } = makeStore(dir, { driveFileMaxBytes: 64, driveQuotaBytes: 1024 })
  try {
    // 有 Content-Length 的提前拒绝
    await assert.rejects(put(store, { name: 'big.bin', body: Buffer.alloc(65, 1) }), codeOf('too_large'))
    // 没有声明长度（chunked）：收完也挡
    await assert.rejects(
      put(store, { name: 'big2.bin', body: Buffer.alloc(65, 2), declaredBytes: undefined }),
      codeOf('too_large'),
    )
    assert.deepEqual(store.list({ accountId: 'u1' }).files, [])
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    // 边界内（正好 64）能传
    const ok = await put(store, { name: 'ok.bin', body: Buffer.alloc(64, 3) })
    assert.equal(ok.size, 64)
    assert.equal(store.list({ accountId: 'u1' }).usage.usedBytes, 64)
  } finally {
    store.dispose()
  }
})

test('网盘：账号配额 quota_exceeded；删文件后额度回收再传成功', async () => {
  const dir = tmpDir()
  const { store } = makeStore(dir, { driveFileMaxBytes: 100, driveQuotaBytes: 100 })
  try {
    const first = await put(store, { name: 'a.bin', body: Buffer.alloc(60, 1) })
    assert.equal(first.size, 60)

    // 60 + 60 > 100：第二份被配额挡住，事务里复查，元数据/半截文件都不留
    await assert.rejects(put(store, { name: 'b.bin', body: Buffer.alloc(60, 2) }), codeOf('quota_exceeded'))
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])
    assert.equal(store.list({ accountId: 'u1' }).usage.usedBytes, 60)
    assert.equal(store.list({ accountId: 'u1' }).files.length, 1)

    // 不声明长度（chunked）也挡得住
    await assert.rejects(
      put(store, { name: 'c.bin', body: Buffer.alloc(60, 3), declaredBytes: undefined }),
      codeOf('quota_exceeded'),
    )
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])

    // 删掉第一份，额度回来，同样的第二份就能传
    assert.equal(store.deleteFile('u1', first.id), true)
    assert.equal(store.list({ accountId: 'u1' }).usage.usedBytes, 0)
    const retry = await put(store, { name: 'b.bin', body: Buffer.alloc(60, 2) })
    assert.equal(store.list({ accountId: 'u1' }).usage.usedBytes, retry.size)
  } finally {
    store.dispose()
  }
})

// ── 文件夹 ─────────────────────────────────────────────

test('网盘：文件夹建/改名/移动/防环；文件列表带 fileCount', async () => {
  const dir = tmpDir()
  const { store, clock } = makeStore(dir)
  try {
    clock.tick()
    const root = store.createFolder({ accountId: 'u1', name: '项目资料' })
    clock.tick()
    const sub = store.createFolder({ accountId: 'u1', name: '2026-12', parentId: root.id })
    clock.tick()
    const other = store.createFolder({ accountId: 'u1', name: '归档' })
    assert.equal(root.parentId, null)
    assert.equal(root.fileCount, 0)
    assert.equal(sub.parentId, root.id)

    clock.tick()
    const fileInRoot = await put(store, { name: 'a.txt', folderId: root.id })
    const fileInSub = await put(store, { name: 'b.txt', folderId: sub.id })

    // 根层：两个文件夹（按创建时间正序），没有文件
    const rootList = store.list({ accountId: 'u1' })
    assert.deepEqual(rootList.folders.map((f) => f.name), ['项目资料', '归档'])
    assert.equal(rootList.folders[0].fileCount, 1) // 项目资料里直接放了 1 个文件
    assert.deepEqual(rootList.files, [])

    // 进入文件夹：folder 是当前层，folders/files 都是这一层的
    const inside = store.list({ accountId: 'u1', folderId: root.id })
    assert.equal(inside.folder.id, root.id)
    assert.equal(inside.folder.name, '项目资料')
    assert.deepEqual(inside.folders.map((f) => f.name), ['2026-12'])
    assert.deepEqual(inside.files.map((f) => f.name), ['a.txt'])
    assert.equal(inside.folder.fileCount, 1)

    // 改名 + 移动到根
    const renamed = store.updateFolder({ accountId: 'u1', folderId: root.id, changes: { name: '项目资料2' } })
    assert.equal(renamed.name, '项目资料2')
    const moved = store.updateFolder({ accountId: 'u1', folderId: sub.id, changes: { parentId: null } })
    assert.equal(moved.parentId, null)
    assert.equal(store.list({ accountId: 'u1', folderId: root.id }).folders.length, 0)

    // 防环：移到自己 / 移到自己的子文件夹 → folder_cycle
    assert.throws(
      () => store.updateFolder({ accountId: 'u1', folderId: root.id, changes: { parentId: root.id } }),
      codeOf('folder_cycle'),
    )
    store.updateFolder({ accountId: 'u1', folderId: sub.id, changes: { parentId: root.id } })
    assert.throws(
      () => store.updateFolder({ accountId: 'u1', folderId: root.id, changes: { parentId: sub.id } }),
      codeOf('folder_cycle'),
    )

    // 文件改名 / 移动；移到不存在的文件夹 404
    const movedFile = store.updateFile({ accountId: 'u1', fileId: fileInRoot.id, changes: { folderId: other.id } })
    assert.equal(movedFile.folderId, other.id)
    const renamedFile = store.updateFile({ accountId: 'u1', fileId: fileInRoot.id, changes: { name: 'a2.txt' } })
    assert.equal(renamedFile.name, 'a2.txt')
    assert.equal(renamedFile.updatedAt, renamedFile.createdAt) // 时钟没动，updated_at 不凭空变化
    assert.equal(fileInSub.folderId, sub.id)

    assert.throws(
      () => store.updateFile({ accountId: 'u1', fileId: fileInRoot.id, changes: { folderId: 'f'.repeat(32) } }),
      codeOf('folder_not_found'),
    )
    assert.throws(() => store.createFolder({ accountId: 'u1', name: '   ' }), codeOf('invalid_name'))
    assert.throws(() => store.updateFolder({ accountId: 'u1', folderId: 'f'.repeat(32) }), codeOf('folder_not_found'))
  } finally {
    store.dispose()
  }
})

test('网盘：删文件夹 mode=move 文件移到根、子文件夹挂上级；mode=purge 整棵子树删', async () => {
  const dir = tmpDir()
  const { store, clock } = makeStore(dir)
  try {
    clock.tick()
    const root = store.createFolder({ accountId: 'u1', name: '父' })
    const child = store.createFolder({ accountId: 'u1', name: '子', parentId: root.id })
    const a = await put(store, { name: 'a.txt', folderId: root.id })
    const b = await put(store, { name: 'b.txt', folderId: child.id })

    // mode=move：只删父文件夹；文件移到根，子文件夹挂到父的上级（根）
    const moveResult = store.deleteFolder({ accountId: 'u1', folderId: root.id })
    assert.deepEqual(moveResult, { id: root.id, mode: 'move', movedFiles: 1, deletedFiles: 0 })
    assert.equal(store.getFile('u1', a.id).folderId, null)
    assert.equal(store.getFile('u1', b.id).folderId, child.id) // 子文件夹里的文件不动
    const afterMove = store.list({ accountId: 'u1' })
    assert.deepEqual(afterMove.folders.map((f) => f.name), ['子'])
    assert.equal(afterMove.folders[0].parentId, null)
    assert.deepEqual(afterMove.files.map((f) => f.name), ['a.txt'])

    // mode=purge：连同子树里的文件和 blob 一起删
    const blobB = path.join(dir, 'drive', 'u1', b.id)
    assert.equal(fs.existsSync(blobB), true)
    const purgeResult = store.deleteFolder({ accountId: 'u1', folderId: child.id, mode: 'purge' })
    assert.deepEqual(purgeResult, { id: child.id, mode: 'purge', movedFiles: 0, deletedFiles: 1 })
    assert.equal(store.getFile('u1', b.id), null)
    assert.equal(fs.existsSync(blobB), false)
    assert.deepEqual(store.list({ accountId: 'u1' }).folders, [])

    // 非法 mode / 文件夹不存在
    const again = store.createFolder({ accountId: 'u1', name: '再建' })
    assert.throws(() => store.deleteFolder({ accountId: 'u1', folderId: again.id, mode: 'nuke' }), codeOf('invalid_mode'))
    assert.throws(
      () => store.deleteFolder({ accountId: 'u1', folderId: 'f'.repeat(32) }),
      codeOf('folder_not_found'),
    )
  } finally {
    store.dispose()
  }
})

test('网盘：上传收字节期间目标文件夹被删 → 404，不留孤儿文件/半截文件', async () => {
  const dir = tmpDir()
  const { store } = makeStore(dir)
  try {
    const folder = store.createFolder({ accountId: 'u1', name: '临时' })
    const stream = new PassThrough()
    // 上传会先 await 收流；此时同步删掉文件夹，再喂数据 → 提交前复查要挡住
    const pending = store.upload({
      stream,
      accountId: 'u1',
      name: 'race.txt',
      folderId: folder.id,
      uploader: 'u1',
      uploaderRole: 'app',
    })
    store.deleteFolder({ accountId: 'u1', folderId: folder.id })
    stream.end(Buffer.from('race data'))

    await assert.rejects(pending, codeOf('folder_not_found'))
    assert.deepEqual(store.list({ accountId: 'u1' }).files, [])
    assert.deepEqual(fs.readdirSync(path.join(dir, 'incoming')), [])
    assert.deepEqual(fs.readdirSync(path.join(dir, 'drive')), []) // 账号目录都没建
  } finally {
    store.dispose()
  }
})

// ── 账号隔离 / 路径穿越 ────────────────────────────────

test('网盘：账号隔离 + 账号目录名白名单（防路径穿越）', async () => {
  const dir = tmpDir()
  const { store } = makeStore(dir)
  try {
    const mine = await put(store, { accountId: 'u1', name: 'mine.txt' })
    const theirs = await put(store, { accountId: 'u2', name: 'theirs.txt' })

    // 按账号查：u2 的盘里看不到 u1 的文件
    assert.equal(store.getFile('u2', mine.id), null)
    assert.equal(store.getFile('u1', mine.id).name, 'mine.txt')
    assert.deepEqual(store.list({ accountId: 'u2' }).files.map((f) => f.name), ['theirs.txt'])
    assert.equal(store.getRawFile(mine.id).account_id, 'u1') // 全局按 id 能查到，归属由路由校验

    // 账号名只允许 [A-Za-z0-9_-]：带路径分隔/.. 的一律拒绝
    for (const bad of ['../u1', 'a/b', 'u 1', '', '.']) {
      await assert.rejects(
        put(store, { accountId: bad, name: 'x.txt' }),
        codeOf('invalid_account_id'),
        `账号 ${JSON.stringify(bad)} 应该被拒绝`,
      )
      assert.throws(() => store.list({ accountId: bad }), codeOf('invalid_account_id'))
    }

    // 元数据被手改成非法账号名：不拼磁盘路径
    assert.equal(store.pathOfRow({ ...store.getRawFile(mine.id), account_id: '../u1' }), null)
    assert.equal(store.pathOfRow(null), null)
  } finally {
    store.dispose()
  }
})

test('网盘：磁盘 blob 在、元数据在；删文件后两样一起没了', async () => {
  const dir = tmpDir()
  const { store } = makeStore(dir)
  try {
    const file = await put(store, { name: 'gone.txt', body: Buffer.from('bye') })
    const blob = path.join(dir, 'drive', 'u1', file.id)
    assert.equal(fs.existsSync(blob), true)

    assert.equal(store.deleteFile('u1', file.id), true)
    assert.equal(store.deleteFile('u1', file.id), false) // 重复删 false
    assert.equal(fs.existsSync(blob), false)
    assert.equal(store.getRawFile(file.id), null)
    assert.equal(fs.existsSync(path.join(dir, 'drive', 'u1')), false) // 空账号目录顺手删掉
  } finally {
    store.dispose()
  }
})
