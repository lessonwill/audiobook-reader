import type { Block, ParsedBook } from './types'
import { splitSentences } from './segment'

/** 中文 TXT 大量是 GBK，浏览器只给 TextDecoder，只能靠“严格解码失败”来判定 */
function decodeText(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3))
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  for (const enc of ['utf-8', 'gb18030', 'big5']) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(bytes)
    } catch {
      /* 换下一个编码 */
    }
  }
  return new TextDecoder('utf-8').decode(bytes) // 兜底，允许替换字符
}

const RE_CHAPTER =
  /^\s*(?:(?:第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节節回卷篇部集话話])|序章|序言|楔子|前言|引子|后记|後記|尾声|尾聲|番外|(?:chapter|CHAPTER|Chapter)\s+[0-9IVXLCivxlc]+|[0-9]+\s*[、.．]\s*\S+)(?:\s|$)/

function isChapterLine(line: string): boolean {
  const t = line.trim()
  return t.length > 0 && t.length <= 40 && RE_CHAPTER.test(t)
}

/** 无章节标记的长文按字数切段，避免一整本书塞进一“章” */
const FALLBACK_CHARS = 6000

function buildBlocks(lines: string[], heading?: string): Block[] {
  const blocks: Block[] = []
    let cursor = 0
  const push = (tag: Block['tag'], text: string) => {
    const sentences = splitSentences(text)
    if (!sentences.length) return
    blocks.push({ tag, sentences, start: cursor })
    cursor += sentences.length
  }
  if (heading) push('h2', heading)
  for (const line of lines) {
    if (line.trim()) push('p', line.trim())
  }
  return blocks
}

function guessTitleAuthor(fileName: string): { title: string; author: string } {
  const base = fileName.replace(/\.[^.]+$/, '').trim()
  let m = base.match(/^《(.+?)》\s*(?:作者[:：]?)?\s*(.*)$/)
  if (m) return { title: m[1], author: m[2] || '佚名' }
  m = base.match(/^\[(.+?)\]\s*(.+)$/)
  if (m) return { title: m[2], author: m[1] }
  m = base.match(/^(.+?)\s*[-—_]\s*(.+)$/)
  if (m) return { title: m[1].trim(), author: m[2].trim() }
  return { title: base || '未命名', author: '佚名' }
}

/** 很多 TXT 开头会有 “《书名》作者” 这一行，比文件名可靠 */
function metaFromHead(lines: string[]): { title: string; author: string; line: number } | null {
  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const t = lines[i].trim()
    if (!t) continue
    const m = t.match(/^《(.+?)》\s*(?:作者[:：]?)?\s*(.*)$/)
    if (m) return { title: m[1].trim(), author: m[2].trim() || '佚名', line: i }
    if (t.length > 40) break // 已经是正文了
  }
  return null
}

export async function parseTxt(file: Blob, fileName: string): Promise<ParsedBook> {
  const text = decodeText(await file.arrayBuffer()).replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  let { title, author } = guessTitleAuthor(fileName)
  const head = metaFromHead(lines)
  if (head) {
    title = head.title
    author = head.author
    lines[head.line] = '' // 元信息行不作为正文朗读
  }

  const marks: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (isChapterLine(lines[i])) marks.push(i)
  }

  const chapters: ParsedBook['chapters'] = []

  if (marks.length >= 2) {
    if (marks[0] > 0) {
      const head = lines.slice(0, marks[0])
      if (head.join('').trim()) {
        chapters.push({ title: '开篇', blocks: buildBlocks(head) })
      }
    }
    for (let i = 0; i < marks.length; i++) {
      const start = marks[i]
      const end = i + 1 < marks.length ? marks[i + 1] : lines.length
      const heading = lines[start].trim()
      const body = lines.slice(start + 1, end)
      const blocks = buildBlocks(body, heading)
      if (blocks.length) chapters.push({ title: heading.slice(0, 80), blocks })
    }
  } else {
    let bucket: string[] = []
    let count = 0
    const flush = () => {
      if (!bucket.join('').trim()) {
        bucket = []
        count = 0
        return
      }
      const name = `第 ${chapters.length + 1} 部分`
      chapters.push({ title: name, blocks: buildBlocks(bucket, name) })
      bucket = []
      count = 0
    }
    for (const line of lines) {
      bucket.push(line)
      count += line.length
      if (count >= FALLBACK_CHARS) flush()
    }
    flush()
  }

  if (!chapters.length) throw new Error('这个 TXT 里没有可朗读的正文')
  return { title, author, language: /[一-鿿]/.test(text) ? 'zh' : 'en', chapters }
}
