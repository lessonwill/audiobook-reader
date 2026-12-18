export type BookFormat = 'epub' | 'txt' | 'mobi' | 'azw' | 'azw3' | 'amz3'

export interface BookMeta {
  id: string
  /** 文件内容的 SHA-256，云端同步用的稳定 id；老数据可能缺，会懒补 */
  hash?: string
  title: string
  author: string
  language: string
  /** 解析器版本；格式 parser 升级后用于自动重解析旧书 */
  parserVersion?: number
  format: BookFormat
  fileName: string
  fileSize: number
  addedAt: number
  lastReadAt: number
  chapterCount: number
  /** 目录随书目一起存，打开书时不必反序列化全部章节正文 */
  chapterTitles: string[]
  /** 每章的句子数，用于全书进度估算 */
  chapterSentenceCounts: number[]
  totalSentences: number
}

/** 完整书籍记录（含原始文件与封面），只在导入/打开时读取 */
export interface BookRecord extends BookMeta {
  cover?: Blob
  file: Blob
}

export type BlockTag = 'h1' | 'h2' | 'h3' | 'p' | 'quote' | 'li' | 'pre' | 'img'

export interface Block {
  tag: BlockTag
  /** 该块拆出的句子，按顺序 */
  sentences: string[]
  /** sentences[0] 在本章中的全局句序号 */
  start: number
  /** tag === 'img' 时为 EPUB 内部路径 */
  src?: string
}

export interface Chapter {
  bookId: string
  index: number
  title: string
  blocks: Block[]
  sentenceCount: number
}

/** 章节目录项 */
export interface TocItem {
  index: number
  title: string
  level: number
}

export interface Progress {
  bookId: string
  chapterIndex: number
  sentenceIndex: number
  /** 当前句开头若干字，分句规则变化后靠它重新定位 */
  anchor?: string
  /** 0~1，全书进度 */
  percent: number
  updatedAt: number
}

export interface Bookmark {
  id: string
  bookId: string
  chapterIndex: number
  chapterTitle: string
  sentenceIndex: number
  text: string
  createdAt: number
  /** 软删除。硬删的话别的设备会把它同步回来 */
  deletedAt?: number
}

export type Theme = 'light' | 'sepia' | 'dark'

/** browser = 系统自带音色（离线可用）；cloud = 自家 Worker 转发的微软神经音色 */
export type TtsEngine = 'browser' | 'cloud' | 'openai'

export interface Settings {
  engine: TtsEngine
  openaiVoice: 'marin' | 'cedar'
  openaiQuality: 'lossless' | 'saver'
  /** 云端音色（微软 ShortName），空 = 用默认 */
  cloudZhVoice: string
  cloudEnVoice: string
  /** 中英混排时是否统一用主音色，避免一句话内来回换声音 */
  singleVoiceMixed: boolean
  /** 云端接口地址，空 = 与页面同源。本地开发指向已部署的 Worker 时才需要填 */
  apiBase: string
  rate: number
  volume: number
  pitch: number
  /** 中文音色 voiceURI，空 = 自动 */
  zhVoiceURI: string
  /** 英文音色 voiceURI，空 = 自动 */
  enVoiceURI: string
  fontSize: number
  lineHeight: number
  theme: Theme
  /** 读完当前章后是否自动进入下一章 */
  autoNextChapter: boolean
  /** 句间停顿（毫秒） */
  sentenceGap: number
  /** 最后修改时间，云端合并按它取新 */
  updatedAt: number
}

export const DEFAULT_SETTINGS: Settings = {
  engine: 'browser',
  openaiVoice: 'marin',
  openaiQuality: 'lossless',
  cloudZhVoice: 'zh-CN-XiaoxiaoNeural',
  cloudEnVoice: 'en-US-AriaNeural',
  singleVoiceMixed: true,
  apiBase: '',
  rate: 1,
  volume: 1,
  pitch: 1,
  zhVoiceURI: '',
  enVoiceURI: '',
  fontSize: 19,
  lineHeight: 1.9,
  theme: 'light',
  autoNextChapter: true,
  sentenceGap: 0,
  updatedAt: 0,
}

/** 解析结果：导入流程的中间产物 */
export interface ParsedBook {
  title: string
  author: string
  language: string
  cover?: Blob
  chapters: { title: string; blocks: Block[] }[]
}
