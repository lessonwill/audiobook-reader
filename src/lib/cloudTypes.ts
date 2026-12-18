/** 云端同步的数据形状。Worker 和前端共用这一份定义。 */

export interface CloudProgress {
  chapterIndex: number
  sentenceIndex: number
  /**
   * 当前句开头的若干字符。分句规则一旦变化（改 segment.ts 或换设备重新解析），
   * 句序号会漂移，靠这个锚点在附近重新定位。
   */
  anchor: string
  percent: number
  updatedAt: number
}

export interface CloudBookmark {
  id: string
  chapterIndex: number
  chapterTitle: string
  sentenceIndex: number
  text: string
  createdAt: number
  /** 删除用墓碑标记，否则删掉的书签会被别的设备再同步回来 */
  deletedAt?: number
}

export interface CloudBookMeta {
  title: string
  author: string
  format: 'epub' | 'txt' | 'mobi' | 'azw' | 'azw3' | 'amz3'
  fileName: string
  fileSize: number
  chapterCount: number
  addedAt: number
  /** 原文件是否已上传到 R2 */
  uploaded?: boolean
}

export interface CloudBookState {
  /** 文件内容的 SHA-256，同一本书在任何设备上都是同一个 id */
  hash: string
  meta: CloudBookMeta
  metaUpdatedAt: number
  progress: CloudProgress | null
  bookmarks: CloudBookmark[]
  bookmarksUpdatedAt: number
}

export interface CloudSettings {
  data: Record<string, unknown>
  updatedAt: number
}

/** 客户端推上去的内容，两个字段都可省略（省略即纯拉取） */
export interface SyncPayload {
  settings?: CloudSettings
  books?: CloudBookState[]
}

export interface SyncResult {
  settings: CloudSettings | null
  books: CloudBookState[]
  serverTime: number
}

export interface AuthStatus {
  registered: boolean
  user: string | null
}
