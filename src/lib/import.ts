import { putBook, listBooks, getBook, replaceBookParsed } from './db'
import { sha256Hex } from './hash'
import { parseEpub } from './epub'
import { MOBI_PARSER_VERSION, parseMobi } from './mobi'
import { parseTxt } from './txt'
import type { BookFormat, BookMeta, BookRecord, Chapter, ParsedBook } from './types'

export const ACCEPTED = '.epub,.txt,.md,.mobi,.azw,.azw3,.amz3'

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
  let parserVersion: number | undefined
  if (ext === 'epub') {
    parsed = await parseEpub(file)
  } else if (ext === 'txt' || ext === 'text' || ext === 'md') {
    parsed = await parseTxt(file, file.name)
  } else if (ext === 'mobi' || ext === 'azw' || ext === 'azw3' || ext === 'amz3') {
    parsed = await parseMobi(file, file.name)
    parserVersion = MOBI_PARSER_VERSION
  } else if (['pdf', 'fb2'].includes(ext)) {
    throw new Error(
      `暂不支持 .${ext}。请先用 Calibre 转成 EPUB、TXT、MOBI、AZW3 或 AMZ3。`,
    )
  } else {
    throw new Error(`无法识别的文件类型：${file.name}`)
  }

  // 内容哈希才是判重的可靠依据：同一本书改了文件名也认得出来
  const hash = await sha256Hex(file)
  const existing = await listBooks()
  const dup = existing.find((b) => b.hash === hash)
  if (dup) {
    if (parserVersion && (dup.parserVersion ?? 0) < parserVersion) {
      const rec = await getBook(dup.id)
      if (rec) {
        const updated = await replaceBookParsed(rec.id, parsed, parserVersion)
        if (updated) return { meta: updated, duplicate: true }
      }
    }
    return { meta: dup, duplicate: true }
  }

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
    hash,
    title: parsed.title,
    author: parsed.author,
    language: parsed.language,
    parserVersion,
    format: (ext === 'text' || ext === 'md' ? 'txt' : ext) as BookFormat,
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
