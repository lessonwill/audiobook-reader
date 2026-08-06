import JSZip from 'jszip'
import type { Block, BlockTag, ParsedBook } from './types'
import { splitSentences } from './segment'

/* ------------------------------------------------------------------ 路径工具 */

function dirname(p: string): string {
  const i = p.lastIndexOf('/')
  return i < 0 ? '' : p.slice(0, i)
}

/** 相对路径解析（EPUB 内部一律用 '/' 分隔） */
export function resolvePath(base: string, rel: string): string {
  if (/^[a-z]+:/i.test(rel)) return rel
  const raw = rel.startsWith('/') ? rel.slice(1) : `${base ? base + '/' : ''}${rel}`
  const out: string[] = []
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

/** zip 里不带 MIME，图片得靠扩展名推，否则 objectURL 渲染不出来 */
function mimeOf(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'gif':
      return 'image/gif'
    case 'svg':
      return 'image/svg+xml'
    case 'webp':
      return 'image/webp'
    default:
      return 'image/jpeg'
  }
}

function stripFragment(href: string): string {
  const i = href.indexOf('#')
  return i < 0 ? href : href.slice(0, i)
}

/** 有些电子书 href 做了 URL 编码，或大小写与实际条目不符，这里逐级兜底 */
class ZipIndex {
  private lower = new Map<string, string>()
  constructor(private zip: JSZip) {
    zip.forEach((path) => this.lower.set(path.toLowerCase(), path))
  }
  resolve(path: string): string | null {
    if (this.zip.file(path)) return path
    let decoded = path
    try {
      decoded = decodeURIComponent(path)
    } catch {
      /* 保持原样 */
    }
    if (this.zip.file(decoded)) return decoded
    return (
      this.lower.get(path.toLowerCase()) ?? this.lower.get(decoded.toLowerCase()) ?? null
    )
  }
  file(path: string): JSZip.JSZipObject | null {
    const p = this.resolve(path)
    return p ? this.zip.file(p) : null
  }
}

/* ------------------------------------------------------------------ 文本解码 */

function detectCharset(bytes: Uint8Array): string {
  const head = new TextDecoder('utf-8').decode(bytes.slice(0, 1024))
  const m =
    head.match(/encoding=["']([\w-]+)["']/i) ?? head.match(/charset=["']?([\w-]+)/i)
  const enc = m?.[1]?.toLowerCase()
  if (!enc || enc === 'utf8' || enc === 'utf-8') return 'utf-8'
  return enc
}

async function readText(zi: ZipIndex, path: string): Promise<string> {
  const f = zi.file(path)
  if (!f) throw new Error(`EPUB 缺少文件：${path}`)
  const bytes = await f.async('uint8array')
  const charset = detectCharset(bytes)
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function parseXML(text: string): Document {
  return new DOMParser().parseFromString(text, 'application/xml')
}

function textOf(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function firstByLocalName(root: Element | Document, name: string): Element | null {
  const list = root.getElementsByTagName('*')
  for (let i = 0; i < list.length; i++) {
    if (list[i].localName === name) return list[i]
  }
  return null
}

function allByLocalName(root: Element | Document, name: string): Element[] {
  const out: Element[] = []
  const list = root.getElementsByTagName('*')
  for (let i = 0; i < list.length; i++) {
    if (list[i].localName === name) out.push(list[i])
  }
  return out
}

/* ------------------------------------------------------------------ 正文抽取 */

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'aside', 'blockquote', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'li', 'ul', 'ol', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'pre',
  'figure', 'figcaption', 'header', 'footer', 'main', 'hgroup', 'dl', 'dt', 'dd',
  'center', 'body', 'nav',
])

const SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'rt', 'rp', 'link', 'meta'])

function mapTag(tag: string): BlockTag {
  switch (tag) {
    case 'h1':
      return 'h1'
    case 'h2':
      return 'h2'
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'h3'
    case 'blockquote':
      return 'quote'
    case 'li':
    case 'dd':
    case 'dt':
      return 'li'
    case 'pre':
      return 'pre'
    default:
      return 'p'
  }
}

function isHidden(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true
  const style = el.getAttribute('style') ?? ''
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true
  const epubType = el.getAttribute('epub:type') ?? ''
  return /pagebreak|noteref/.test(epubType)
}

/**
 * 遍历章节 DOM，产出块级片段。
 * 只在“叶子块”处输出文本，图片单独成块，<br> 记为强制断句符。
 */
function extractBlocks(body: Element, chapterDir: string): Block[] {
  const blocks: Block[] = []
  let cursor = 0

  const push = (tag: BlockTag, text: string) => {
    const sentences = splitSentences(text)
    if (!sentences.length) return
    blocks.push({ tag, sentences, start: cursor })
    cursor += sentences.length
  }

  const pushImage = (src: string) => {
    blocks.push({ tag: 'img', sentences: [], start: cursor, src })
  }

  const walk = (el: Element, ownTag: BlockTag) => {
    let pending = ''
    const flush = () => {
      if (pending.trim()) push(ownTag, pending)
      pending = ''
    }
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        pending += (node.nodeValue ?? '').replace(/\s+/g, ' ')
        continue
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue
      const child = node as Element
      const tag = child.localName.toLowerCase()
      if (SKIP_TAGS.has(tag) || isHidden(child)) continue
      if (tag === 'br') {
        pending += '\n'
        continue
      }
      if (tag === 'img') {
        const src = child.getAttribute('src')
        flush()
        if (src) pushImage(resolvePath(chapterDir, stripFragment(src)))
        continue
      }
      if (tag === 'svg') {
        const image = firstByLocalName(child, 'image')
        const src =
          image?.getAttribute('href') ?? image?.getAttribute('xlink:href') ?? null
        flush()
        if (src) pushImage(resolvePath(chapterDir, stripFragment(src)))
        continue
      }
      if (BLOCK_TAGS.has(tag)) {
        flush()
        walk(child, mapTag(tag))
        continue
      }
      // 行内元素：文本并入当前段落
      pending += (child.textContent ?? '').replace(/\s+/g, ' ')
    }
    flush()
  }

  walk(body, 'p')
  return blocks
}

/* ------------------------------------------------------------------ 目录解析 */

interface TocEntry {
  path: string
  title: string
  level: number
}

function parseNav(doc: Document, navDir: string): TocEntry[] {
  const navs = allByLocalName(doc, 'nav')
  const toc =
    navs.find((n) => (n.getAttribute('epub:type') ?? '').includes('toc')) ?? navs[0]
  if (!toc) return []
  const out: TocEntry[] = []
  const walkList = (list: Element, level: number) => {
    for (const li of Array.from(list.children)) {
      if (li.localName !== 'li') continue
      const a = li.querySelector('a, span')
      const href = a?.getAttribute('href')
      const title = textOf(a)
      if (href && title) {
        out.push({ path: resolvePath(navDir, stripFragment(href)), title, level })
      }
      for (const sub of Array.from(li.children)) {
        if (sub.localName === 'ol' || sub.localName === 'ul') walkList(sub, level + 1)
      }
    }
  }
  const root = toc.querySelector('ol, ul')
  if (root) walkList(root, 0)
  return out
}

function parseNcx(doc: Document, ncxDir: string): TocEntry[] {
  const out: TocEntry[] = []
  const walkPoints = (parent: Element | Document, level: number) => {
    for (const child of Array.from(parent.children)) {
      if (child.localName !== 'navPoint') continue
      const label = firstByLocalName(child, 'text')
      const content = firstByLocalName(child, 'content')
      const src = content?.getAttribute('src')
      const title = textOf(label)
      if (src && title) {
        out.push({ path: resolvePath(ncxDir, stripFragment(src)), title, level })
      }
      walkPoints(child, level + 1)
    }
  }
  const navMap = firstByLocalName(doc, 'navMap')
  if (navMap) walkPoints(navMap, 0)
  return out
}

/* ------------------------------------------------------------------ 主流程 */

interface ManifestItem {
  id: string
  href: string
  type: string
  properties: string
}

/** 统一先转 ArrayBuffer 再交给 JSZip：各运行时对 Blob 的支持不一致 */
function loadZip(file: Blob): Promise<JSZip> {
  return file.arrayBuffer().then((buf) => JSZip.loadAsync(buf))
}

export async function parseEpub(file: Blob): Promise<ParsedBook> {
  const zip = await loadZip(file)
  const zi = new ZipIndex(zip)

  const containerText = await readText(zi, 'META-INF/container.xml')
  const rootfile = firstByLocalName(parseXML(containerText), 'rootfile')
  const opfPath = rootfile?.getAttribute('full-path')
  if (!opfPath) throw new Error('EPUB 损坏：找不到 OPF 入口')
  const opfDir = dirname(opfPath)

  const opf = parseXML(await readText(zi, opfPath))

  const title =
    textOf(allByLocalName(opf, 'title')[0]) || '未命名'
  const author = textOf(allByLocalName(opf, 'creator')[0]) || '佚名'
  const language = textOf(allByLocalName(opf, 'language')[0]) || 'zh'

  const items = new Map<string, ManifestItem>()
  for (const el of allByLocalName(opf, 'item')) {
    const id = el.getAttribute('id')
    const href = el.getAttribute('href')
    if (!id || !href) continue
    items.set(id, {
      id,
      href: resolvePath(opfDir, href),
      type: el.getAttribute('media-type') ?? '',
      properties: el.getAttribute('properties') ?? '',
    })
  }

  const spineEl = firstByLocalName(opf, 'spine')
  const spine: ManifestItem[] = []
  if (spineEl) {
    for (const ref of allByLocalName(spineEl, 'itemref')) {
      const item = items.get(ref.getAttribute('idref') ?? '')
      if (item && /html/.test(item.type)) spine.push(item)
    }
  }
  if (!spine.length) {
    for (const item of items.values()) {
      if (/html/.test(item.type)) spine.push(item)
    }
  }

  /* 封面：meta[name=cover] → properties=cover-image → 文件名猜测 */
  let coverItem: ManifestItem | undefined
  for (const meta of allByLocalName(opf, 'meta')) {
    if (meta.getAttribute('name') === 'cover') {
      const c = items.get(meta.getAttribute('content') ?? '')
      if (c && c.type.startsWith('image/')) coverItem = c
    }
  }
  if (!coverItem) {
    for (const item of items.values()) {
      if (item.properties.includes('cover-image')) coverItem = item
    }
  }
  if (!coverItem) {
    for (const item of items.values()) {
      if (item.type.startsWith('image/') && /cover/i.test(item.href)) coverItem = item
    }
  }
  let cover: Blob | undefined
  if (coverItem) {
    const f = zi.file(coverItem.href)
    if (f) {
      const raw = await f.async('blob')
      cover = raw.slice(0, raw.size, coverItem.type || mimeOf(coverItem.href))
    }
  }

  /* 目录：优先 EPUB3 nav，回退 EPUB2 NCX */
  let toc: TocEntry[] = []
  const navItem = [...items.values()].find((i) => i.properties.includes('nav'))
  if (navItem) {
    try {
      const doc = new DOMParser().parseFromString(
        await readText(zi, navItem.href),
        'text/html',
      )
      toc = parseNav(doc, dirname(navItem.href))
    } catch {
      toc = []
    }
  }
  if (!toc.length) {
    const ncxId = spineEl?.getAttribute('toc')
    const ncxItem =
      (ncxId ? items.get(ncxId) : undefined) ??
      [...items.values()].find((i) => i.type.includes('dtbncx'))
    if (ncxItem) {
      try {
        toc = parseNcx(parseXML(await readText(zi, ncxItem.href)), dirname(ncxItem.href))
      } catch {
        toc = []
      }
    }
  }
  const tocByPath = new Map<string, string>()
  for (const e of toc) {
    if (!tocByPath.has(e.path)) tocByPath.set(e.path, e.title)
  }

  /* 逐个 spine 文档抽正文 */
  const chapters: ParsedBook['chapters'] = []
  for (let i = 0; i < spine.length; i++) {
    const item = spine[i]
    let blocks: Block[] = []
    try {
      const doc = new DOMParser().parseFromString(
        await readText(zi, item.href),
        'text/html',
      )
      if (doc.body) blocks = extractBlocks(doc.body, dirname(item.href))
    } catch {
      continue
    }
    const hasText = blocks.some((b) => b.sentences.length)
    if (!hasText) continue // 封面页、版权页等纯图片文档不进目录

    let name = tocByPath.get(item.href)
    if (!name) {
      const heading = blocks.find((b) => b.tag === 'h1' || b.tag === 'h2')
      name = heading?.sentences.join('') ?? `第 ${chapters.length + 1} 节`
    }
    chapters.push({ title: name.slice(0, 80), blocks })
  }

  if (!chapters.length) throw new Error('没能从这本 EPUB 里解析出正文')

  return { title, author, language, cover, chapters }
}

/* ------------------------------------------------- 阅读时按需取插图 */

export class EpubImageLoader {
  private zipPromise: Promise<JSZip> | null = null
  private cache = new Map<string, string>()

  constructor(private file: Blob) {}

  private zip(): Promise<JSZip> {
    if (!this.zipPromise) this.zipPromise = loadZip(this.file)
    return this.zipPromise
  }

  async url(path: string): Promise<string | null> {
    const hit = this.cache.get(path)
    if (hit) return hit
    try {
      const zip = await this.zip()
      const f = new ZipIndex(zip).file(path)
      if (!f) return null
      const raw = await f.async('blob')
      const url = URL.createObjectURL(raw.slice(0, raw.size, mimeOf(path)))
      this.cache.set(path, url)
      return url
    } catch {
      return null
    }
  }

  dispose() {
    for (const url of this.cache.values()) URL.revokeObjectURL(url)
    this.cache.clear()
    this.zipPromise = null
  }
}
