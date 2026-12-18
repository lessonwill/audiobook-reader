/**
 * 分句 + 中英文语种切分。
 *
 * 朗读引擎必须按句喂，否则暂停/跳转/高亮都会失准（长段落一次性送进
 * SpeechSynthesis 后无法定位），所以正文在导入时就切成句子并固化。
 */

export type Lang = 'zh' | 'en'

/** 句子超过这个长度就强制在次级标点处切开 */
const MAX_SENTENCE = 140
/** 强制切分时可用的软断点 */
const SOFT_BREAKS = '，,、；;：:—–- '

const TERMINATORS = new Set(['。', '！', '？', '…', '；', '!', '?', ';', '.'])
/** 句末可以跟随的收尾符号 */
const TRAILING = new Set([
  '”', '’', '」', '』', '）', '〕', '】', '》', '〉', '"', "'", ')', ']', '』', '＂',
  '。', '！', '？', '…', '.', '!', '?',
])

/** 常见英文缩写，避免在 Mr. / e.g. 处误断句 */
const ABBREV = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'jr', 'sr', 'vs', 'etc', 'inc', 'ltd',
  'co', 'e.g', 'i.e', 'eg', 'ie', 'fig', 'no', 'vol', 'p', 'pp', 'ch', 'al',
])

const RE_CJK = /[㐀-䶿一-鿿豈-﫿぀-ヿ]/
const RE_LETTER = /[A-Za-zÀ-ɏ]/
const RE_SPEAKABLE = /[㐀-䶿一-鿿豈-﫿぀-ヿA-Za-z0-9À-ɏ]/

const RE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const RE_PRIVATE = /[\ue000-\uf8ff]/g
const RE_SYMBOL_RUN = /(?:[*#_=~^`|\\/]{2,}|[·•◆◇■□●○▲△▼▽]{2,})/g
const RE_DECORATED_ALNUM = /[\u2460-\u24ff\u3200-\u32ff\u3300-\u33ff]/g
const RE_UNSUPPORTED_SPEECH_CHAR = /[^\p{L}0-9\s.,!?;:'"()\[\]{}，。！？、；：‘’“”（）【】《》〈〉…—–-]/gu

/**
 * 给 TTS 的最后一道清洗：保留正文和常规标点，过滤会让语音库卡住的装饰符号。
 */
export function sanitizeForSpeech(input: string): string {
  return input
    .replace(RE_DECORATED_ALNUM, ' ')
    .normalize('NFKC')
    .replace(RE_CONTROL, ' ')
    .replace(RE_PRIVATE, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(RE_SYMBOL_RUN, ' ')
    .replace(/[\u{1f000}-\u{1faff}]/gu, ' ')
    .replace(RE_UNSUPPORTED_SPEECH_CHAR, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。！？、；：,.!?;:])/g, '$1')
    .trim()
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9'
}

/** 句号是不是真的句末（排除小数点、缩写、域名） */
function isRealPeriod(text: string, i: number): boolean {
  const prev = text[i - 1] ?? ''
  const next = text[i + 1] ?? ''
  if (isDigit(prev) && isDigit(next)) return false // 3.14
  if (next && !/\s/.test(next) && next !== '"' && next !== "'" && next !== ')') {
    return false // www.example.com
  }
  // 往前取一个词判断是否缩写
  let j = i - 1
  let word = ''
  while (j >= 0 && /[A-Za-z.]/.test(text[j])) {
    word = text[j] + word
    j--
  }
  return !ABBREV.has(word.replace(/\.$/, '').toLowerCase())
}

/** 长句在次级标点处兜底切分，避免一句读几十秒无法跳转 */
function hardSplit(s: string): string[] {
  if (s.length <= MAX_SENTENCE) return [s]
  const out: string[] = []
  let rest = s
  while (rest.length > MAX_SENTENCE) {
    let cut = -1
    for (let i = Math.min(MAX_SENTENCE, rest.length - 1); i > MAX_SENTENCE / 3; i--) {
      if (SOFT_BREAKS.includes(rest[i])) {
        cut = i + 1
        break
      }
    }
    if (cut <= 0) cut = MAX_SENTENCE
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut)
  }
  if (rest.trim()) out.push(rest.trim())
  return out.filter(Boolean)
}

/** 把一段正文切成句子。'\n' 视为强制断句。 */
export function splitSentences(input: string): string[] {
  const text = input
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
  if (!text) return []

  const raw: string[] = []
  let buf = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\n') {
      if (buf.trim()) raw.push(buf.trim())
      buf = ''
      continue
    }
    buf += c
    if (!TERMINATORS.has(c)) continue
    if (c === '.' && !isRealPeriod(text, i)) continue
    // 吸收紧随其后的收尾符号（引号、括号、连续的问号叹号）
    let j = i + 1
    while (j < text.length && TRAILING.has(text[j])) {
      buf += text[j]
      j++
    }
    i = j - 1
    if (buf.trim()) raw.push(buf.trim())
    buf = ''
  }
  if (buf.trim()) raw.push(buf.trim())

  // 合并没有可读内容的碎片（纯标点），再做长句兜底
  const merged: string[] = []
  for (const s of raw) {
    if (!RE_SPEAKABLE.test(s) && merged.length) {
      merged[merged.length - 1] += s
    } else {
      merged.push(s)
    }
  }
  return merged.flatMap(hardSplit).filter((s) => s.length > 0)
}

function charLang(c: string): Lang | null {
  if (RE_CJK.test(c)) return 'zh'
  if (RE_LETTER.test(c)) return 'en'
  return null
}

/** 整句的主要语种（中文字符优先） */
export function detectLang(s: string): Lang {
  let zh = 0
  let en = 0
  for (const c of s) {
    const l = charLang(c)
    if (l === 'zh') zh++
    else if (l === 'en') en++
  }
  // 中文密度低但存在时仍按中文读，中文引擎念英文比反过来自然
  return zh > 0 && zh * 3 >= en ? 'zh' : en > 0 ? 'en' : 'zh'
}

export interface LangRun {
  text: string
  lang: Lang
}

/**
 * 把中英混排的句子拆成语种连续段，让每段用对应音色朗读。
 * 数字、标点、空格归入相邻段；过短的英文段（<2 个字母）并回中文段，
 * 避免 “他说 OK” 这类被切成三次朗读。
 */
export function splitLangRuns(sentence: string): LangRun[] {
  const chars = [...sentence]
  const runs: LangRun[] = []
  let cur: Lang | null = null
  let buf = ''
  for (const c of chars) {
    const l = charLang(c)
    if (l === null) {
      buf += c
      continue
    }
    if (cur === null) {
      cur = l
      buf += c
    } else if (l === cur) {
      buf += c
    } else {
      runs.push({ text: buf, lang: cur })
      cur = l
      buf = c
    }
  }
  if (buf) {
    if (cur === null) {
      if (runs.length) runs[runs.length - 1].text += buf
      else runs.push({ text: buf, lang: detectLang(sentence) })
    } else {
      runs.push({ text: buf, lang: cur })
    }
  }
  if (runs.length <= 1) return runs

  // 合并过短的英文段与同语种相邻段
  const out: LangRun[] = []
  for (const r of runs) {
    const letters = (r.text.match(/[A-Za-z]/g) ?? []).length
    const weak = r.lang === 'en' && letters < 2
    const prev = out[out.length - 1]
    if (prev && (prev.lang === r.lang || weak)) {
      prev.text += r.text
    } else {
      out.push({ ...r })
    }
  }
  return out.filter((r) => r.text.trim().length > 0)
}
