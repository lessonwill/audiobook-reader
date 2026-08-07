/**
 * 书籍以文件内容的 SHA-256 作为云端 id：
 * 同一本书在任何设备上算出来都一样，重复导入自动识别，也天然实现秒传。
 */
export async function sha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
