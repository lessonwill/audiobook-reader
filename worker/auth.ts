/**
 * 单用户认证。
 *
 * 免费版 Worker 每请求只有 10ms CPU，跑不动正经的密码 KDF，所以
 * PBKDF2 放在浏览器里做（见 src/lib/cloud.ts），服务端只对派生密钥
 * 再做一次 SHA-256 存起来。数据库泄露时攻击者拿到的是 SHA256(dk)，
 * 无法直接重放；要还原密码仍须跑满客户端那 60 万次迭代。
 *
 * 会话用 HMAC 签名的 Cookie，服务端不存任何东西——验证只是一次
 * HMAC，不读存储。
 */

const enc = new TextEncoder()

export const SESSION_COOKIE = 'ab_session'
const SESSION_DAYS = 90

function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url(s: string): Uint8Array {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(pad + '='.repeat((4 - (pad.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 时间恒定比较，避免通过响应时间旁路猜测 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export function randomHex(bytes = 16): string {
  const b = new Uint8Array(bytes)
  crypto.getRandomValues(b)
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

/** 存储用的凭据摘要：SHA-256(派生密钥 + 每用户随机盐) */
export async function credentialDigest(
  derivedKeyHex: string,
  salt: string,
): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(`${derivedKeyHex}:${salt}`)))
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

export interface SessionPayload {
  user: string
  scope?: string
  exp: number
}

export async function signSession(
  payload: SessionPayload,
  secret: string,
): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(payload)))
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body))
  return `${body}.${b64url(new Uint8Array(sig))}`
}

export async function verifySession(
  token: string | null,
  secret: string,
): Promise<SessionPayload | null> {
  if (!token) return null
  const dot = token.lastIndexOf('.')
  if (dot < 0) return null
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expect = b64url(
    new Uint8Array(
      await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body)),
    ),
  )
  if (!timingSafeEqual(sig, expect)) return null
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body))) as SessionPayload
    if (!payload.exp || payload.exp < Date.now()) return null
    return payload
  } catch {
    return null
  }
}

export function sessionCookie(token: string): string {
  const maxAge = SESSION_DAYS * 24 * 3600
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`
}

export function clearCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
}

export function readCookie(req: Request, name: string): string | null {
  const raw = req.headers.get('Cookie')
  if (!raw) return null
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return null
}

export function sessionExpiry(): number {
  return Date.now() + SESSION_DAYS * 24 * 3600 * 1000
}
