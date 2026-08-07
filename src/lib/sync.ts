import {
  addBookmark,
  getBook,
  getProgress,
  listAllBookmarks,
  listBooks,
  loadSettings,
  patchBook,
  putProgress,
  saveSettings,
} from './db'
import { pushPull } from './cloud'
import type { CloudBookState, SyncPayload } from './cloudTypes'
import { sha256Hex } from './hash'
import type { BookMeta } from './types'

/**
 * 同步引擎。本地始终是阅读时的数据源，这里只做后台对账：
 * 把本地状态推上去，把云端合并后的结果写回本地。
 */

export interface SyncSummary {
  at: number
  pushed: number
  /** 云端有、本地没有的书（第二步会做成可下载） */
  cloudOnly: CloudBookState[]
  settingsUpdated: boolean
}

let last: SyncSummary | null = null
let running: Promise<SyncSummary> | null = null
let dirtyTimer: number | null = null
const listeners = new Set<(s: SyncSummary) => void>()

export function onSynced(cb: (s: SyncSummary) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function lastSync(): SyncSummary | null {
  return last
}

/** 老数据可能没有 hash，用存着的原文件补算一次 */
async function ensureHash(book: BookMeta): Promise<string | null> {
  if (book.hash) return book.hash
  const rec = await getBook(book.id)
  if (!rec?.file) return null
  const hash = await sha256Hex(rec.file)
  await patchBook(book.id, { hash })
  return hash
}

async function collectLocal(): Promise<{ payload: SyncPayload; byHash: Map<string, string> }> {
  const books = await listBooks()
  const byHash = new Map<string, string>() // hash -> 本地 bookId
  const states: CloudBookState[] = []

  for (const b of books) {
    const hash = await ensureHash(b)
    if (!hash) continue
    byHash.set(hash, b.id)

    const p = await getProgress(b.id)
    const marks = await listAllBookmarks(b.id)
    states.push({
      hash,
      meta: {
        title: b.title,
        author: b.author,
        format: b.format,
        fileName: b.fileName,
        fileSize: b.fileSize,
        chapterCount: b.chapterCount,
        addedAt: b.addedAt,
      },
      metaUpdatedAt: b.addedAt,
      progress: p
        ? {
            chapterIndex: p.chapterIndex,
            sentenceIndex: p.sentenceIndex,
            anchor: p.anchor ?? '',
            percent: p.percent,
            updatedAt: p.updatedAt,
          }
        : null,
      bookmarks: marks.map((m) => ({
        id: m.id,
        chapterIndex: m.chapterIndex,
        chapterTitle: m.chapterTitle,
        sentenceIndex: m.sentenceIndex,
        text: m.text,
        createdAt: m.createdAt,
        ...(m.deletedAt ? { deletedAt: m.deletedAt } : {}),
      })),
      bookmarksUpdatedAt: marks.reduce(
        (n, m) => Math.max(n, m.deletedAt ?? m.createdAt),
        0,
      ),
    })
  }

  const settings = await loadSettings()
  return {
    payload: { settings: { data: { ...settings }, updatedAt: settings.updatedAt }, books: states },
    byHash,
  }
}

async function applyRemote(
  books: CloudBookState[],
  byHash: Map<string, string>,
  remoteSettings: { data: Record<string, unknown>; updatedAt: number } | null,
): Promise<{ cloudOnly: CloudBookState[]; settingsUpdated: boolean }> {
  const cloudOnly: CloudBookState[] = []

  for (const rb of books) {
    const localId = byHash.get(rb.hash)
    if (!localId) {
      cloudOnly.push(rb)
      continue
    }

    if (rb.progress) {
      const local = await getProgress(localId)
      if (!local || rb.progress.updatedAt > local.updatedAt) {
        await putProgress({
          bookId: localId,
          chapterIndex: rb.progress.chapterIndex,
          sentenceIndex: rb.progress.sentenceIndex,
          anchor: rb.progress.anchor,
          percent: rb.progress.percent,
          updatedAt: rb.progress.updatedAt,
        })
      }
    }

    // 书签逐条落库（含墓碑），本地已有同 id 的以更晚的为准
    const localMarks = new Map((await listAllBookmarks(localId)).map((m) => [m.id, m]))
    for (const rm of rb.bookmarks) {
      const lm = localMarks.get(rm.id)
      const stamp = (x?: { createdAt: number; deletedAt?: number }) =>
        x ? Math.max(x.createdAt, x.deletedAt ?? 0) : -1
      if (stamp(rm) > stamp(lm)) {
        await addBookmark({ ...rm, bookId: localId })
      }
    }
  }

  let settingsUpdated = false
  if (remoteSettings) {
    const localSettings = await loadSettings()
    if (remoteSettings.updatedAt > localSettings.updatedAt) {
      // 不重新打时间戳，否则会把云端的时间盖掉，下次又被判定为更新
      await saveSettings(
        { ...localSettings, ...(remoteSettings.data as object) } as never,
        false,
      )
      settingsUpdated = true
    }
  }

  return { cloudOnly, settingsUpdated }
}

export async function syncNow(): Promise<SyncSummary> {
  if (running) return running
  running = (async () => {
    const { payload, byHash } = await collectLocal()
    const result = await pushPull(payload)
    const { cloudOnly, settingsUpdated } = await applyRemote(
      result.books,
      byHash,
      result.settings,
    )
    const summary: SyncSummary = {
      at: Date.now(),
      pushed: payload.books?.length ?? 0,
      cloudOnly,
      settingsUpdated,
    }
    last = summary
    for (const cb of listeners) cb(summary)
    return summary
  })()
  try {
    return await running
  } finally {
    running = null
  }
}

/* --------------------------------------------------- 触发时机 */

/** 攒一会儿再发，避免每翻一句就打一次网络和 D1 写入 */
const DEBOUNCE_MS = 15_000
let enabled = false

export function setSyncEnabled(on: boolean) {
  enabled = on
  if (!on && dirtyTimer !== null) {
    window.clearTimeout(dirtyTimer)
    dirtyTimer = null
  }
}

export function markDirty() {
  if (!enabled || dirtyTimer !== null) return
  dirtyTimer = window.setTimeout(() => {
    dirtyTimer = null
    void syncNow().catch(() => {
      /* 离线或未登录，下次再说 */
    })
  }, DEBOUNCE_MS)
}

/** 切后台/关页面时立刻冲一次，别把最后一段进度丢了 */
export function installFlushHooks(): () => void {
  const flush = () => {
    if (!enabled) return
    if (dirtyTimer !== null) {
      window.clearTimeout(dirtyTimer)
      dirtyTimer = null
    }
    void syncNow().catch(() => {})
  }
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flush()
  }
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', flush)
  return () => {
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('pagehide', flush)
  }
}
