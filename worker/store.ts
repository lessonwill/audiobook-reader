/** R2 存储访问层。原账号使用根目录，新账号使用独立前缀。 */
import { mergeBookState, mergeSettings, stateChanged } from '../src/lib/cloudMerge'
import type {
  CloudBookState,
  CloudSettings,
  SyncPayload,
  SyncResult,
} from '../src/lib/cloudTypes'

export const KEY = {
  user: 'auth/user.json',
  settings: 'settings.json',
  state: (hash: string) => `state/${hash}.json`,
  book: (hash: string) => `books/${hash}`,
}

export const STATE_PREFIX = 'state/'

export interface StoredUser {
  username: string
  salt: string
  digest: string
  createdAt: number
}

export async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const obj = await bucket.get(key)
  if (!obj) return null
  try {
    return (await obj.json()) as T
  } catch {
    return null
  }
}

export async function writeJson(
  bucket: R2Bucket,
  key: string,
  value: unknown,
): Promise<void> {
  await bucket.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  })
}

/** 只允许十六进制哈希做 key，挡住路径穿越 */
export function validHash(h: string): boolean {
  return /^[0-9a-f]{64}$/.test(h)
}

/** 单本书上限。Workers 免费版请求体上限 100MB，这里留足余量 */
export const MAX_BOOK_BYTES = 50 * 1024 * 1024

/** 文件传上来后，把该书状态标记为已上云，好让别的设备知道能下载了 */
export async function markUploaded(bucket: R2Bucket, hash: string, prefix = ''): Promise<void> {
  const key = prefix + KEY.state(hash)
  const state = await readJson<CloudBookState>(bucket, key)
  if (!state) return // 状态会在下次同步时补齐
  if (state.meta.uploaded) return
  await writeJson(bucket, key, {
    ...state,
    meta: { ...state.meta, uploaded: true },
    metaUpdatedAt: Date.now(),
  })
}

async function listStateKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix: prefix + STATE_PREFIX, cursor })
    for (const o of page.objects) keys.push(o.key)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return keys
}

/**
 * 一次往返完成同步：把客户端推上来的状态与云端合并写回，
 * 再把合并后的全量状态返回，两边随之收敛。
 */
export async function sync(bucket: R2Bucket, payload: SyncPayload, prefix = ''): Promise<SyncResult> {
  /* 设置 */
  let settings = await readJson<CloudSettings>(bucket, prefix + KEY.settings)
  if (payload.settings) {
    const merged = mergeSettings(settings, payload.settings)
    if (merged && JSON.stringify(merged) !== JSON.stringify(settings)) {
      await writeJson(bucket, prefix + KEY.settings, merged)
    }
    settings = merged
  }

  /* 逐本合并客户端推上来的书 */
  const touched = new Set<string>()
  for (const incoming of payload.books ?? []) {
    if (!validHash(incoming.hash)) continue
    const key = prefix + KEY.state(incoming.hash)
    const existing = await readJson<CloudBookState>(bucket, key)
    const merged = mergeBookState(existing, incoming)
    if (merged && stateChanged(existing, merged)) await writeJson(bucket, key, merged)
    touched.add(incoming.hash)
  }

  /* 返回全量，客户端据此补齐本地缺的部分 */
  const books: CloudBookState[] = []
  for (const key of await listStateKeys(bucket, prefix)) {
    const s = await readJson<CloudBookState>(bucket, key)
    if (s) books.push(s)
  }

  return { settings, books, serverTime: Date.now() }
}
