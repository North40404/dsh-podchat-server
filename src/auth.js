// 密码与凭证。
//
// 密码：scrypt + 随机 salt，只存十六进制。
// token：32 字节随机，存储时只存 sha256（文件泄露也拿不到可用 token）。

import crypto from 'node:crypto'

const KEYLEN = 64

export function makePassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(password, salt, KEYLEN).toString('hex')
  return { salt, hash }
}

export function checkPassword(password, salt, expected) {
  const got = crypto.scryptSync(password, salt, KEYLEN)
  const want = Buffer.from(String(expected), 'hex')
  if (got.length !== want.length) return false
  return crypto.timingSafeEqual(got, want)
}

export function newToken() {
  return crypto.randomBytes(32).toString('base64url')
}

export function tokenKey(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex')
}
