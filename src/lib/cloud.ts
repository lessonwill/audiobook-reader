import type { AuthStatus, SyncPayload, SyncResult } from './cloudTypes'

/**
 * 云端接口客户端。
 *
 * 密码永远不出浏览器：这里用 PBKDF2 派生出密钥再发给服务端。
 * 免费版 Worker 每请求只有 10ms CPU，跑不动这个迭代次数，所以必须放在客户端。
 */

/** OWASP 对 PBKDF2-HMAC-SHA256 的建议值 */
const ITERATIONS = 600_000

function api(path: string): string {
  return path // 与页面同源
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(api(path), {
    credentials: 'same-origin',
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok) throw new Error(data?.error ?? `请求失败：HTTP ${res.status}`)
  return data as T
}

/**
 * 盐由用户名确定性推导，省掉一次"取盐"的往返，也不会泄露账号是否存在。
 * 服务端存储时还会再加一层自己的随机盐。
 */
export async function deriveKey(username: string, password: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: enc.encode(`audiobook-reader:${username.toLowerCase()}`),
      iterations: ITERATIONS,
      hash: 'SHA-256',
    },
    key,
    256,
  )
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function authStatus(): Promise<AuthStatus> {
  return request<AuthStatus>('/api/auth/status')
}

async function credential(username: string, password: string) {
  return JSON.stringify({ username, dk: await deriveKey(username, password) })
}

export async function register(username: string, password: string): Promise<string> {
  const r = await request<{ user: string }>('/api/auth/register', {
    method: 'POST',
    body: await credential(username, password),
  })
  return r.user
}

export async function login(username: string, password: string): Promise<string> {
  const r = await request<{ user: string }>('/api/auth/login', {
    method: 'POST',
    body: await credential(username, password),
  })
  return r.user
}

export async function logout(): Promise<void> {
  await request('/api/auth/logout', { method: 'POST' })
}

/** 上传书籍原文件。服务端交给 R2 校验 SHA-256，内容重复会秒传 */
export async function uploadBook(hash: string, file: Blob): Promise<{ deduped: boolean }> {
  const res = await fetch(`/api/books/${hash}`, {
    method: 'PUT',
    credentials: 'same-origin',
    body: file,
  })
  const data = (await res.json().catch(() => null)) as { deduped?: boolean; error?: string } | null
  if (!res.ok) throw new Error(data?.error ?? `上传失败：HTTP ${res.status}`)
  return { deduped: !!data?.deduped }
}

export async function downloadBook(hash: string): Promise<Blob> {
  const res = await fetch(`/api/books/${hash}`, { credentials: 'same-origin' })
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(data?.error ?? `下载失败：HTTP ${res.status}`)
  }
  return res.blob()
}

export function pushPull(payload: SyncPayload): Promise<SyncResult> {
  return request<SyncResult>('/api/sync', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}
