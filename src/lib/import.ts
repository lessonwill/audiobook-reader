import { putBook, listBooks } from './db'
import { parseEpub } from './epub'
import { parseTxt } from './txt'
import type { BookMeta, BookRecord, Chapter, ParsedBook } from './types'

export const ACCEPTED = '.epub,.txt'

export interface ImportResult {
  meta: BookMeta
  duplicate: boolean
}

function newId(): string {
  if (crypto.randomUUID) return crypto.randomUUID()
  return `b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function extname(name: string): string {
  const i = name.lastIndexOf('.')
  return i < 0 ? '' : name.slice(i + 1).toLowerCase()
}

export async function importFile(file: File): Promise<ImportResult> {
  const ext = extname(file.name)

  let parsed: ParsedBook
  if (ext === 'epub') {
    parsed = await parseEpub(file)
  } else if (ext === 'txt' || ext === 'text' || ext === 'md') {
    parsed = await parseTxt(file, file.name)
  } else if (['mobi', 'azw', 'azw3', 'pdf', 'fb2'].includes(ext)) {
    throw new Error(
      `暂不支持 .${ext}。第一版只在浏览器本地解析 EPUB / TXT，请先用 Calibre 转成 EPUB。`,
    )
  } else {
    throw new Error(`无法识别的文件类型：${file.name}`)
  }

  // 同名同大小视为重复导入，直接复用已有书目，避免书架里堆两本一样的
  const existing = await listBooks()
  const dup = existing.find(
    (b) => b.title === parsed.title && b.fileSize === file.size && b.format === (ext === 'epub' ? 'epub' : 'txt'),
  )
  if (dup) return { meta: dup, duplicate: true }

  const id = newId()
  const now = Date.now()
  const chapters: Chapter[] = parsed.chapters.map((c, index) => ({
    bookId: id,
    index,
    title: c.title || `第 ${index + 1} 章`,
    blocks: c.blocks,
    sentenceCount: c.blocks.reduce((n, b) => n + b.sentences.length, 0),
  }))
  const counts = chapters.map((c) => c.sentenceCount)

  const rec: BookRecord = {
    id,
    title: parsed.title,
    author: parsed.author,
    language: parsed.language,
    format: ext === 'epub' ? 'epub' : 'txt',
    fileName: file.name,
    fileSize: file.size,
    addedAt: now,
    lastReadAt: now,
    chapterCount: chapters.length,
    chapterTitles: chapters.map((c) => c.title),
    chapterSentenceCounts: counts,
    totalSentences: counts.reduce((a, b) => a + b, 0),
    cover: parsed.cover,
    file,
  }

  await putBook(rec, chapters)
  const { cover: _c, file: _f, ...meta } = rec
  return { meta, duplicate: false }
}

/** 全书进度：已读句数 / 总句数 */
export function computePercent(
  counts: number[],
  chapterIndex: number,
  sentenceIndex: number,
): number {
  const total = counts.reduce((a, b) => a + b, 0)
  if (!total) return 0
  let done = 0
  for (let i = 0; i < chapterIndex && i < counts.length; i++) done += counts[i]
  done += Math.min(sentenceIndex, counts[chapterIndex] ?? 0)
  return Math.min(1, done / total)
}
