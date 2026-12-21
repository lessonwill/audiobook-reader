import type {
  BookMeta,
  BookRecord,
  ParsedBook,
  Bookmark,
  Chapter,
  Progress,
  Settings,
} from './types'
import { DEFAULT_SETTINGS } from './types'

const DB_NAME = 'audiobook-reader'
const DB_VERSION = 1

const STORE_BOOKS = 'books'
const STORE_CHAPTERS = 'chapters'
const STORE_PROGRESS = 'progress'
const STORE_BOOKMARKS = 'bookmarks'
const STORE_KV = 'kv'

let dbPromise: Promise<IDBDatabase> | null = null

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_BOOKS)) {
        db.createObjectStore(STORE_BOOKS, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(STORE_CHAPTERS)) {
        db.createObjectStore(STORE_CHAPTERS, { keyPath: ['bookId', 'index'] })
      }
      if (!db.objectStoreNames.contains(STORE_PROGRESS)) {
        db.createObjectStore(STORE_PROGRESS, { keyPath: 'bookId' })
      }
      if (!db.objectStoreNames.contains(STORE_BOOKMARKS)) {
        const s = db.createObjectStore(STORE_BOOKMARKS, { keyPath: 'id' })
        s.createIndex('bookId', 'bookId')
      }
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return dbPromise
}

function tx<T>(
  store: string | string[],
  mode: IDBTransactionMode,
  fn: (t: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode)
        let result: T
        t.oncomplete = () => resolve(result)
        t.onerror = () => reject(t.error)
        t.onabort = () => reject(t.error ?? new Error('transaction aborted'))
        Promise.resolve(fn(t)).then(
          (r) => {
            result = r
          },
          (err) => {
            reject(err)
            try {
              t.abort()
            } catch {
              /* 已结束 */
            }
          },
        )
      }),
  )
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** 去掉 cover / file 两个大字段，供书架列表使用 */
function toMeta(rec: BookRecord): BookMeta {
  const { cover: _cover, file: _file, ...meta } = rec
  return meta
}

export async function putBook(rec: BookRecord, chapters: Chapter[]): Promise<void> {
  await tx([STORE_BOOKS, STORE_CHAPTERS], 'readwrite', (t) => {
    t.objectStore(STORE_BOOKS).put(rec)
    const cs = t.objectStore(STORE_CHAPTERS)
    for (const c of chapters) cs.put(c)
  })
}


export async function replaceBookParsed(
  id: string,
  parsed: ParsedBook,
  parserVersion: number,
): Promise<BookMeta | undefined> {
  return tx([STORE_BOOKS, STORE_CHAPTERS], 'readwrite', async (t) => {
    const books = t.objectStore(STORE_BOOKS)
    const rec = await wrap(books.get(id) as IDBRequest<BookRecord | undefined>)
    if (!rec) return undefined

    const chapters: Chapter[] = parsed.chapters.map((c, index) => ({
      bookId: id,
      index,
      title: c.title || `第 ${index + 1} 章`,
      blocks: c.blocks,
      sentenceCount: c.blocks.reduce((n, b) => n + b.sentences.length, 0),
    }))
    const counts = chapters.map((c) => c.sentenceCount)
    const next: BookRecord = {
      ...rec,
      title: parsed.title || rec.title,
      author: parsed.author || rec.author,
      language: parsed.language || rec.language,
      parserVersion,
      chapterCount: chapters.length,
      chapterTitles: chapters.map((c) => c.title),
      chapterSentenceCounts: counts,
      totalSentences: counts.reduce((a, b) => a + b, 0),
      cover: parsed.cover ?? rec.cover,
    }

    const cs = t.objectStore(STORE_CHAPTERS)
    const oldKeys = await wrap(cs.getAllKeys(IDBKeyRange.bound([id, -Infinity], [id, Infinity])))
    for (const k of oldKeys) cs.delete(k)
    for (const c of chapters) cs.put(c)
    books.put(next)
    return toMeta(next)
  })
}

export async function listBooks(): Promise<BookMeta[]> {
  const recs = await tx(STORE_BOOKS, 'readonly', (t) =>
    wrap(t.objectStore(STORE_BOOKS).getAll() as IDBRequest<BookRecord[]>),
  )
  return recs.map(toMeta).sort((a, b) => b.lastReadAt - a.lastReadAt)
}

export async function getBook(id: string): Promise<BookRecord | undefined> {
  return tx(STORE_BOOKS, 'readonly', (t) =>
    wrap(t.objectStore(STORE_BOOKS).get(id) as IDBRequest<BookRecord | undefined>),
  )
}

export async function getCover(id: string): Promise<Blob | undefined> {
  const rec = await getBook(id)
  return rec?.cover
}

export async function touchBook(id: string): Promise<void> {
  await tx(STORE_BOOKS, 'readwrite', async (t) => {
    const s = t.objectStore(STORE_BOOKS)
    const rec = await wrap(s.get(id) as IDBRequest<BookRecord | undefined>)
    if (rec) {
      rec.lastReadAt = Date.now()
      s.put(rec)
    }
  })
}

export async function deleteBook(id: string): Promise<void> {
  await tx(
    [STORE_BOOKS, STORE_CHAPTERS, STORE_PROGRESS, STORE_BOOKMARKS],
    'readwrite',
    async (t) => {
      t.objectStore(STORE_BOOKS).delete(id)
      t.objectStore(STORE_PROGRESS).delete(id)
      t.objectStore(STORE_CHAPTERS).delete(
        IDBKeyRange.bound([id, -Infinity], [id, Infinity]),
      )
      const idx = t.objectStore(STORE_BOOKMARKS).index('bookId')
      const keys = await wrap(idx.getAllKeys(IDBKeyRange.only(id)))
      const bs = t.objectStore(STORE_BOOKMARKS)
      for (const k of keys) bs.delete(k)
    },
  )
}

export async function getChapter(
  bookId: string,
  index: number,
): Promise<Chapter | undefined> {
  return tx(STORE_CHAPTERS, 'readonly', (t) =>
    wrap(
      t.objectStore(STORE_CHAPTERS).get([bookId, index]) as IDBRequest<
        Chapter | undefined
      >,
    ),
  )
}

export async function getProgress(bookId: string): Promise<Progress | undefined> {
  return tx(STORE_PROGRESS, 'readonly', (t) =>
    wrap(t.objectStore(STORE_PROGRESS).get(bookId) as IDBRequest<Progress | undefined>),
  )
}

export async function getAllProgress(): Promise<Record<string, Progress>> {
  const all = await tx(STORE_PROGRESS, 'readonly', (t) =>
    wrap(t.objectStore(STORE_PROGRESS).getAll() as IDBRequest<Progress[]>),
  )
  return Object.fromEntries(all.map((p) => [p.bookId, p]))
}

export async function putProgress(p: Progress): Promise<void> {
  await tx(STORE_PROGRESS, 'readwrite', (t) => {
    t.objectStore(STORE_PROGRESS).put(p)
  })
}

/** 含墓碑的全部书签，只给同步用 */
export async function listAllBookmarks(bookId: string): Promise<Bookmark[]> {
  const all = await tx(STORE_BOOKMARKS, 'readonly', (t) =>
    wrap(
      t.objectStore(STORE_BOOKMARKS).index('bookId').getAll(IDBKeyRange.only(bookId)),
    ),
  )
  return (all as Bookmark[]).sort((a, b) => b.createdAt - a.createdAt)
}

/** 界面用：过滤掉已删除的 */
export async function listBookmarks(bookId: string): Promise<Bookmark[]> {
  return (await listAllBookmarks(bookId)).filter((m) => !m.deletedAt)
}

export async function addBookmark(b: Bookmark): Promise<void> {
  await tx(STORE_BOOKMARKS, 'readwrite', (t) => {
    t.objectStore(STORE_BOOKMARKS).put(b)
  })
}

/** 软删除：留下墓碑，否则别的设备会把它同步回来 */
export async function deleteBookmark(id: string): Promise<void> {
  await tx(STORE_BOOKMARKS, 'readwrite', async (t) => {
    const s = t.objectStore(STORE_BOOKMARKS)
    const rec = await wrap(s.get(id) as IDBRequest<Bookmark | undefined>)
    if (rec) s.put({ ...rec, deletedAt: Date.now() })
  })
}

export async function loadSettings(): Promise<Settings> {
  const raw = await tx(STORE_KV, 'readonly', (t) =>
    wrap(t.objectStore(STORE_KV).get('settings') as IDBRequest<Partial<Settings>>),
  )
  const settings = { ...DEFAULT_SETTINGS, ...(raw ?? {}) }
  // Local or synced preferences may reference a provider from an earlier build.
  if (settings.engine !== 'browser' && settings.engine !== 'cloud') {
    settings.engine = DEFAULT_SETTINGS.engine
  }
  return settings
}

export async function saveSettings(s: Settings, stampTime = true): Promise<void> {
  const value = stampTime ? { ...s, updatedAt: Date.now() } : s
  await tx(STORE_KV, 'readwrite', (t) => {
    t.objectStore(STORE_KV).put(value, 'settings')
  })
}

/** 给同步用：更新书目上的字段（如补写 hash） */
export async function patchBook(id: string, patch: Partial<BookRecord>): Promise<void> {
  await tx(STORE_BOOKS, 'readwrite', async (t) => {
    const s = t.objectStore(STORE_BOOKS)
    const rec = await wrap(s.get(id) as IDBRequest<BookRecord | undefined>)
    if (rec) s.put({ ...rec, ...patch })
  })
}

export async function estimateUsage(): Promise<{ usage: number; quota: number } | null> {
  if (!navigator.storage?.estimate) return null
  const e = await navigator.storage.estimate()
  return { usage: e.usage ?? 0, quota: e.quota ?? 0 }
}
