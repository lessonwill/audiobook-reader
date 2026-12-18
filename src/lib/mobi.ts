import type { Block, ParsedBook } from './types'
import { splitSentences } from './segment'

const RE_HTML_TAG = /<[^>]+>/g
export const MOBI_PARSER_VERSION = 4
const FALLBACK_CHARS = 6000

const CP1252_REVERSE = new Map<string, number>([
  ['€', 0x80], ['‚', 0x82], ['ƒ', 0x83], ['„', 0x84], ['…', 0x85], ['†', 0x86],
  ['‡', 0x87], ['ˆ', 0x88], ['‰', 0x89], ['Š', 0x8a], ['‹', 0x8b], ['Œ', 0x8c],
  ['Ž', 0x8e], ['‘', 0x91], ['’', 0x92], ['“', 0x93], ['”', 0x94], ['•', 0x95],
  ['–', 0x96], ['—', 0x97], ['˜', 0x98], ['™', 0x99], ['š', 0x9a], ['›', 0x9b],
  ['œ', 0x9c], ['ž', 0x9e], ['Ÿ', 0x9f],
])

function cjkCount(s: string): number {
  return (s.match(/[一-鿿]/g) ?? []).length
}

function mojibakeScore(s: string): number {
  return (s.match(/[ÃÂÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ]/g) ?? []).length
}

function cp1252Byte(c: string): number | null {
  const mapped = CP1252_REVERSE.get(c)
  if (mapped !== undefined) return mapped
  const code = c.charCodeAt(0)
  return code <= 0xff ? code : null
}

function decodeCp1252AsUtf8(text: string): string | null {
  const bytes: number[] = []
  for (const c of text) {
    const b = cp1252Byte(c)
    if (b === null) return null
    bytes.push(b)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
  } catch {
    return null
  }
}

function worthRepairing(original: string, repaired: string): boolean {
  if (mojibakeScore(original) < 1) return false
  return (
    cjkCount(repaired) > cjkCount(original) ||
    mojibakeScore(repaired) < mojibakeScore(original)
  )
}

function repairUtf8Mojibake(text: string): string {
  if (mojibakeScore(text) < 1) return text

  const whole = decodeCp1252AsUtf8(text)
  if (whole && worthRepairing(text, whole)) return whole

  let changed = false
  const repaired = text.replace(/[^ \t\r\n\f\v]+/g, (part) => {
    if (mojibakeScore(part) < 1) return part
    const one = decodeCp1252AsUtf8(part)
    if (!one || !worthRepairing(part, one)) return part
    changed = true
    return one
  })
  return changed ? repaired : text
}

function u16(b: Uint8Array, off: number): number {
  return (b[off] << 8) | b[off + 1]
}

function u32(b: Uint8Array, off: number): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0
}

function ascii(b: Uint8Array, off: number, len: number): string {
  return String.fromCharCode(...b.subarray(off, off + len))
}

function findAscii(b: Uint8Array, needle: string, start: number, end: number): number {
  const codes = [...needle].map((c) => c.charCodeAt(0))
  for (let i = start; i <= Math.min(end, b.length - codes.length); i++) {
    let ok = true
    for (let j = 0; j < codes.length; j++) {
      if (b[i + j] !== codes[j]) {
        ok = false
        break
      }
    }
    if (ok) return i
  }
  return -1
}

function palmDocInflate(input: Uint8Array, expected = 0): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (c >= 1 && c <= 8) {
      for (let j = 0; j < c && i + 1 < input.length; j++) out.push(input[++i])
    } else if (c <= 0x7f) {
      out.push(c)
    } else if (c <= 0xbf) {
      if (i + 1 >= input.length) break
      const d = input[++i]
      const distance = ((c & 0x3f) << 5) | (d >> 3)
      const length = (d & 0x07) + 3
      for (let j = 0; j < length; j++) {
        const v = out[out.length - distance]
        if (v === undefined) break
        out.push(v)
      }
    } else {
      out.push(0x20, c ^ 0x80)
    }
    if (expected > 0 && out.length >= expected) break
  }
  return new Uint8Array(out)
}

function stripRecordTrailer(record: Uint8Array, flags: number): Uint8Array {
  let end = record.length
  // Each flagged entry ends with a backwards variable-length size, including itself.
  for (let entries = flags >>> 1; entries; entries >>>= 1) {
    if (!(entries & 1)) continue
    let size = 0
    let count = 0
    for (; count < 4 && count < end; count++) {
      const byte = record[end - 1 - count]
      size += (byte & 0x7f) * 2 ** (count * 7)
      if (byte & 0x80) { count++; break }
    }
    if (size < count || size === 0 || size > end) {
      throw new Error('MOBI/AZW 正文记录的附加数据已损坏')
    }
    end -= size
  }
  // Bit zero marks overlapping UTF-8 bytes, not compressed document content.
  if (flags & 1) {
    if (!end) throw new Error('MOBI/AZW 正文记录不完整')
    const size = (record[end - 1] & 3) + 1
    if (size > end) throw new Error('MOBI/AZW 正文记录不完整')
    end -= size
  }
  return record.subarray(0, end)
}

function preferredEncodings(encoding: number): string[] {
  switch (encoding) {
    case 65001:
      return ['utf-8', 'gb18030', 'big5', 'windows-1252']
    case 1252:
      return ['windows-1252', 'utf-8', 'gb18030', 'big5']
    case 936:
    case 54936:
      return ['gb18030', 'utf-8', 'big5', 'windows-1252']
    case 950:
      return ['big5', 'utf-8', 'gb18030', 'windows-1252']
    case 932:
      return ['shift_jis', 'utf-8', 'windows-1252']
    case 949:
      return ['euc-kr', 'utf-8', 'windows-1252']
    default:
      return ['utf-8', 'gb18030', 'big5', 'windows-1252']
  }
}

function decodeMobiText(bytes: Uint8Array, encoding: number): string {
  for (const label of preferredEncodings(encoding)) {
    try {
      return new TextDecoder(label, { fatal: true }).decode(bytes)
    } catch {
      /* try next */
    }
  }
  return new TextDecoder('utf-8').decode(bytes)
}

function htmlToText(input: string): string {
  return input
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/(?:p|div|h[1-6]|li|tr|section|article)\s*>/gi, '\n')
    .replace(RE_HTML_TAG, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function guessMeta(fileName: string, title: string): { title: string; author: string } {
  const base = fileName.replace(/\.[^.]+$/, '').trim()
  const cleanTitle = repairUtf8Mojibake(title).replace(/\0/g, '').trim()
  if (cleanTitle) return { title: cleanTitle, author: '佚名' }
  const m = base.match(/^(.+?)\s*[-—_]\s*(.+)$/)
  if (m) return { title: m[1].trim(), author: m[2].trim() }
  return { title: base || '未命名', author: '佚名' }
}

function pushBlock(blocks: Block[], cursor: { value: number }, tag: Block['tag'], text: string) {
  const sentences = splitSentences(text)
  if (!sentences.length) return
  blocks.push({ tag, sentences, start: cursor.value })
  cursor.value += sentences.length
}

function buildChapters(text: string): ParsedBook['chapters'] {
  const paras = text
    .split(/\n{2,}/)
    .map((p) => p.replace(/\n+/g, ' ').trim())
    .filter(Boolean)
  const chapters: ParsedBook['chapters'] = []
  let bucket: string[] = []
  let chars = 0
  const flush = () => {
    if (!bucket.length) return
    const title = `第 ${chapters.length + 1} 部分`
    const cursor = { value: 0 }
    const blocks: Block[] = []
    pushBlock(blocks, cursor, 'h2', title)
    for (const p of bucket) pushBlock(blocks, cursor, 'p', p)
    if (blocks.length) chapters.push({ title, blocks })
    bucket = []
    chars = 0
  }
  for (const p of paras) {
    bucket.push(p)
    chars += p.length
    if (chars >= FALLBACK_CHARS) flush()
  }
  flush()
  return chapters
}

export async function parseMobi(file: Blob, fileName: string): Promise<ParsedBook> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length < 86) throw new Error('这个 MOBI/AZW 文件太短，无法解析')
  const recordCount = u16(bytes, 76)
  if (recordCount < 2) throw new Error('这个 MOBI/AZW 文件没有正文记录')

  const offsets: number[] = []
  for (let i = 0; i < recordCount; i++) {
    const p = 78 + i * 8
    if (p + 4 > bytes.length) break
    offsets.push(u32(bytes, p))
  }
  offsets.push(bytes.length)
  const rec0 = bytes.subarray(offsets[0], offsets[1])
  const mobiAt = ascii(rec0, 16, 4) === 'MOBI' ? 16 : findAscii(rec0, 'MOBI', 0, 512)
  if (mobiAt < 0) throw new Error('没有找到 MOBI 头，可能不是标准 MOBI/AZW 文件')

  const compression = u16(rec0, 0)
  const textLength = u32(rec0, 4)
  const textRecords = u16(rec0, 8)
  const encryption = u16(rec0, 12)
  if (encryption !== 0) throw new Error('这个 Kindle 文件有 DRM 加密，浏览器本地无法解析')
  if (compression !== 1 && compression !== 2) {
    throw new Error(`暂不支持这种 MOBI 压缩方式（${compression}）`)
  }

  const encoding = u32(rec0, mobiAt + 12)
  const fullNameOffset = u32(rec0, mobiAt + 68)
  const fullNameLength = u32(rec0, mobiAt + 72)
  const headerLength = u32(rec0, mobiAt + 4)
  const extraFlags = headerLength >= 228 && rec0.length >= mobiAt + 228
    ? u16(rec0, mobiAt + 226)
    : 0
  const title =
    fullNameOffset > 0 && fullNameOffset + fullNameLength <= rec0.length
      ? decodeMobiText(rec0.subarray(fullNameOffset, fullNameOffset + fullNameLength), encoding)
      : ''

  const parts: Uint8Array[] = []
  for (let i = 1; i <= textRecords && i < offsets.length - 1; i++) {
    const raw = stripRecordTrailer(bytes.subarray(offsets[i], offsets[i + 1]), extraFlags)
    parts.push(compression === 2 ? palmDocInflate(raw) : raw)
  }
  const total = parts.reduce((n, p) => n + p.length, 0)
  const merged = new Uint8Array(total)
  let pos = 0
  for (const p of parts) {
    merged.set(p, pos)
    pos += p.length
  }

  let documentBytes = merged.subarray(0, textLength || undefined)
  // KF8 stores styles and other resources after the main HTML flow.
  if (u32(rec0, mobiAt + 20) === 8 && headerLength >= 184 && u32(rec0, mobiAt + 180) > 1) {
    const flowIndex = u32(rec0, mobiAt + 176)
    if (flowIndex >= offsets.length - 1) throw new Error('AZW3 正文分流索引无效')
    const flows = bytes.subarray(offsets[flowIndex], offsets[flowIndex + 1])
    if (flows.length < 20 || ascii(flows, 0, 4) !== 'FDST') {
      throw new Error('AZW3 正文分流表不完整')
    }
    const start = u32(flows, 12)
    const end = u32(flows, 16)
    if (start >= end || end > documentBytes.length) throw new Error('AZW3 正文分流范围无效')
    documentBytes = documentBytes.subarray(start, end)
  }
  const decoded = repairUtf8Mojibake(decodeMobiText(documentBytes, encoding))
  const text = htmlToText(decoded)
  if (!text) throw new Error('这个 MOBI/AZW 文件里没有可朗读的正文')
  const meta = guessMeta(fileName, title)
  const chapters = buildChapters(text)
  if (!chapters.length) throw new Error('这个 MOBI/AZW 文件里没有可朗读的正文')
  return { ...meta, language: /[一-鿿]/.test(text) ? 'zh' : 'en', chapters }
}
