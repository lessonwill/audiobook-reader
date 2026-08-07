import type { CloudBookState, CloudBookmark, CloudSettings } from './cloudTypes'

/**
 * 合并规则。放在共享文件里是为了能在 Node 里直接单测——
 * 同步的正确性全靠这几十行，值得单独验。
 */

/** 后写胜出 */
export function mergeSettings(
  a: CloudSettings | null,
  b: CloudSettings | null,
): CloudSettings | null {
  if (!a) return b
  if (!b) return a
  return b.updatedAt > a.updatedAt ? b : a
}

/**
 * 书签按 id 取并集；同 id 时留"更晚发生"的那条。
 * 删除靠墓碑：带 deletedAt 的记录必须保留，否则别的设备会把它同步回来。
 */
export function mergeBookmarks(
  a: CloudBookmark[],
  b: CloudBookmark[],
): CloudBookmark[] {
  const out = new Map<string, CloudBookmark>()
  for (const m of [...a, ...b]) {
    const cur = out.get(m.id)
    if (!cur) {
      out.set(m.id, m)
      continue
    }
    const stamp = (x: CloudBookmark) => Math.max(x.createdAt, x.deletedAt ?? 0)
    if (stamp(m) > stamp(cur)) out.set(m.id, m)
  }
  return [...out.values()].sort((x, y) => y.createdAt - x.createdAt)
}

export function mergeBookState(
  local: CloudBookState | null,
  remote: CloudBookState | null,
): CloudBookState | null {
  if (!local) return remote
  if (!remote) return local

  const meta =
    remote.metaUpdatedAt > local.metaUpdatedAt
      ? { meta: remote.meta, metaUpdatedAt: remote.metaUpdatedAt }
      : { meta: local.meta, metaUpdatedAt: local.metaUpdatedAt }

  // 只要任一侧标记过已上传，就认为文件在云端
  meta.meta = { ...meta.meta, uploaded: local.meta.uploaded || remote.meta.uploaded }

  const progress =
    !local.progress
      ? remote.progress
      : !remote.progress
        ? local.progress
        : remote.progress.updatedAt > local.progress.updatedAt
          ? remote.progress
          : local.progress

  return {
    hash: local.hash,
    ...meta,
    progress,
    bookmarks: mergeBookmarks(local.bookmarks, remote.bookmarks),
    bookmarksUpdatedAt: Math.max(local.bookmarksUpdatedAt, remote.bookmarksUpdatedAt),
  }
}

/** 判断合并结果是否与原来不同，避免无意义的写入 */
export function stateChanged(before: CloudBookState | null, after: CloudBookState): boolean {
  if (!before) return true
  return JSON.stringify(before) !== JSON.stringify(after)
}

/**
 * 分句规则变化后重新定位。先看目标位置是否还是那句话，
 * 不是就在附近搜锚点；再找不到就退回该位置（至少不会读错章）。
 */
export function relocate(
  sentences: string[],
  index: number,
  anchor: string,
  window = 30,
): number {
  if (!anchor || !sentences.length) return Math.min(index, Math.max(sentences.length - 1, 0))
  const match = (i: number) => sentences[i] !== undefined && sentences[i].startsWith(anchor)
  if (match(index)) return index
  for (let d = 1; d <= window; d++) {
    if (match(index - d)) return index - d
    if (match(index + d)) return index + d
  }
  return Math.min(Math.max(index, 0), Math.max(sentences.length - 1, 0))
}
