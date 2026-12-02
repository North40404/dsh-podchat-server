// 配置：relay.json
//
// 首次启动若文件不存在，自动生成默认值（adminKey 随机生成）。
// 命令行参数可覆盖：--config、--port、--data-dir。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const DEFAULTS = Object.freeze({
  serverName: 'Pod Relay',
  port: 8800,
  host: '0.0.0.0',
  dataDir: './data',
  /** 管理接口密钥。首次启动随机生成，只有部署者拿 */
  adminKey: '',
  allowRegistration: true,
  /** 注册时校验的入口密码；null = 不需要 */
  serverPassword: null,
  registrationPerIpPerDay: 5,
  /** 同一 IP 每分钟最多登录尝试次数（防暴力猜密码） */
  loginPerIpPerMinute: 5,
  /** 是否信任 X-Forwarded-For（只有放在反代/隧道后面才开；直连时开会被伪造） */
  trustProxy: false,
  /** 单个文件硬上限（字节），超过直接拒绝 */
  fileMaxBytes: 100 * 1024 * 1024,
  /** 超过这个大小的文件进缓冲区（临时），否则永久保存 */
  fileBufferBytes: 10 * 1024 * 1024,
  /** 缓冲区文件多久后清理（毫秒） */
  fileBufferTtlMs: 60 * 60 * 1000,
  /**
   * 云端群文件（P4.3）：用户主动传进群里的长期文件（像 QQ 群文件）。
   * 和「聊天里发的附件」不同，它不跟消息条数/漫游窗口走，固定 groupCloudFileTtlDays 天过期。
   */
  /** 单个云端群文件上限（字节） */
  groupCloudFileMaxBytes: 100 * 1024 * 1024,
  /** 每个群的云端文件总量上限（字节） */
  groupCloudQuotaBytes: 500 * 1024 * 1024,
  /** 云端群文件保留天数（固定过期，不跟消息走） */
  groupCloudFileTtlDays: 30,
  roaming: { days: 7, messages: 500 },
  /** 群聊保留参数：独立配置；没写就与 roaming 相同（只调私聊不会连带改群） */
  groupRoaming: { days: 7, messages: 500 },
})

/**
 * 后加的配置项（老 relay.json 里没有）：加载时发现缺字段就补默认值写回去，
 * 让部署者在文件里看得见这些旋钮。
 */
const ADDED_KEYS = ['groupCloudFileMaxBytes', 'groupCloudQuotaBytes', 'groupCloudFileTtlDays']

/**
 * 配置类型校验：写错就启动失败，并说清楚是哪个字段、该怎么写。
 *
 * 为什么不在运行时容错：`"123" !== 123` 会让用户看到「服务器密码不正确」，
 * 以为是密码错了，其实是配置里少了一对引号——启动时直接报更好查。
 */
function validateConfig(cfg, file) {
  const problems = []
  const check = (name, ok, hint) => {
    if (!ok) problems.push(`  ${name}: ${hint}`)
  }

  check('serverName', typeof cfg.serverName === 'string', '必须是字符串，例如 "Pod Relay"')
  check('host', typeof cfg.host === 'string', '必须是字符串，例如 "0.0.0.0"')
  check('port', Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536, '必须是 1–65535 的整数（不要加引号）')
  check('adminKey', typeof cfg.adminKey === 'string' && cfg.adminKey !== '', '必须是非空字符串')
  check('allowRegistration', typeof cfg.allowRegistration === 'boolean', '必须是 true 或 false（不要加引号）')
  check(
    'serverPassword',
    cfg.serverPassword === null || typeof cfg.serverPassword === 'string',
    '必须是字符串（密码要加引号，例如 "serverPassword": "mypass"）；不需要就写 null',
  )
  check('registrationPerIpPerDay', Number.isInteger(cfg.registrationPerIpPerDay), '必须是整数')
  check('loginPerIpPerMinute', Number.isInteger(cfg.loginPerIpPerMinute), '必须是整数')
  check('trustProxy', typeof cfg.trustProxy === 'boolean', '必须是 true 或 false')
  check('roaming', cfg.roaming && Number.isInteger(cfg.roaming.days) && Number.isInteger(cfg.roaming.messages),
    '必须是 { "days": 7, "messages": 500 } 这样的对象，两个值都是整数')
  check('groupRoaming', cfg.groupRoaming && Number.isInteger(cfg.groupRoaming.days) && Number.isInteger(cfg.groupRoaming.messages),
    '必须是 { "days": 7, "messages": 500 } 这样的对象，两个值都是整数（不写就与 roaming 相同）')
  check('fileMaxBytes', Number.isInteger(cfg.fileMaxBytes) && cfg.fileMaxBytes > 0,
    '必须是正整数（字节，不加引号），例如 104857600')
  check('fileBufferBytes', Number.isInteger(cfg.fileBufferBytes) && cfg.fileBufferBytes > 0,
    '必须是正整数（字节，不加引号），例如 10485760')
  check('fileBufferTtlMs', Number.isInteger(cfg.fileBufferTtlMs) && cfg.fileBufferTtlMs > 0,
    '必须是正整数（毫秒，不加引号），例如 3600000')
  // 缓冲线高于硬上限时永远不会有缓冲文件——八成是写错了单位，启动就说清楚
  check(
    'fileBufferBytes',
    !Number.isInteger(cfg.fileMaxBytes) || cfg.fileBufferBytes <= cfg.fileMaxBytes,
    '不能大于 fileMaxBytes（否则所有文件都会进永久区，缓冲逻辑等于关掉）',
  )

  // ── 云端群文件 ──
  check('groupCloudFileMaxBytes', Number.isInteger(cfg.groupCloudFileMaxBytes) && cfg.groupCloudFileMaxBytes > 0,
    '必须是正整数（字节，不加引号），例如 104857600')
  check('groupCloudQuotaBytes', Number.isInteger(cfg.groupCloudQuotaBytes) && cfg.groupCloudQuotaBytes > 0,
    '必须是正整数（字节，不加引号），例如 524288000')
  check('groupCloudFileTtlDays', Number.isInteger(cfg.groupCloudFileTtlDays) && cfg.groupCloudFileTtlDays > 0,
    '必须是正整数（天，不加引号），例如 30')
  // 单文件上限超过单群总量时，配额永远轮不到生效——八成是单位或数量级写错了
  check(
    'groupCloudFileMaxBytes',
    !Number.isInteger(cfg.groupCloudFileMaxBytes) || !Number.isInteger(cfg.groupCloudQuotaBytes) ||
      cfg.groupCloudFileMaxBytes <= cfg.groupCloudQuotaBytes,
    '不能大于 groupCloudQuotaBytes（否则单文件上限先挡、配额永远不生效）',
  )

  if (problems.length > 0) {
    throw new Error(`配置有问题（${file}）：\n${problems.join('\n')}\n\n改好再启动。`)
  }
}

/**
 * 读取配置；文件不存在或缺少 adminKey 时写入一份。
 *
 * @param {string} file 配置文件路径
 * @param {(msg: string) => void} [log]
 */
export function loadConfig(file, log = () => {}) {
  const abs = path.resolve(file)
  const existed = fs.existsSync(abs)
  const raw = existed ? JSON.parse(fs.readFileSync(abs, 'utf8')) : {}

  const roaming = { ...DEFAULTS.roaming, ...(raw.roaming ?? {}) }
  const cfg = {
    ...DEFAULTS,
    ...raw,
    roaming,
    // 群聊保留参数独立：没配就整份照抄私聊（部分配了就只补缺的字段）
    groupRoaming: raw.groupRoaming ? { ...DEFAULTS.groupRoaming, ...raw.groupRoaming } : { ...roaming },
  }

  const needAdminKey = !cfg.adminKey
  if (needAdminKey) cfg.adminKey = crypto.randomBytes(24).toString('base64url')

  // 首次生成配置时给一个随机注册密码：
  // 不给的话任何能访问端口的人都能注册（默认应当是安全的，开放要显式写 null）
  const needServerPassword = !existed && (cfg.serverPassword === null || cfg.serverPassword === '')
  if (needServerPassword) cfg.serverPassword = crypto.randomBytes(3).toString('hex')

  // dataDir 相对配置文件所在目录
  cfg.dataDir = path.isAbsolute(cfg.dataDir)
    ? cfg.dataDir
    : path.resolve(path.dirname(abs), cfg.dataDir)

  // 后加的配置项：老 relay.json 里没有这几个字段，补一份默认值写回去，
  // 否则部署者根本不知道有这些旋钮（只在缺字段时补，绝不覆盖已经写了的）
  const missingAdded = ADDED_KEYS.filter((key) => raw[key] === undefined)

  if (!existed || needAdminKey || needServerPassword || missingAdded.length) {
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    // 写回时保留相对路径写法，别把解析后的绝对路径固定进去
    const toWrite = { ...cfg, dataDir: raw.dataDir ?? DEFAULTS.dataDir }
    fs.writeFileSync(abs, JSON.stringify(toWrite, null, 2) + '\n')
    log(`${existed ? 'Updated config' : 'Generated config'}: ${abs}`)
    if (missingAdded.length) log(`Added new defaults: ${missingAdded.join(', ')}`)
    if (needServerPassword) log(`Registration code: ${cfg.serverPassword}  (change "serverPassword" in relay.json)`)
  }

  if (!cfg.serverPassword && cfg.allowRegistration) {
    log('WARNING: serverPassword is empty and allowRegistration is true.')
    log('         Anyone who can reach this port can create an account.')
    log('         Set "serverPassword" in relay.json, or set "allowRegistration": false.')
  }

  validateConfig(cfg, abs)
  return cfg
}
