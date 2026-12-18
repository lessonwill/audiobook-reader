import { useEffect, useRef, useState } from 'react'
import { estimateUsage } from '../lib/db'
import { ACCEPTED } from '../lib/import'
import type { CloudBookState } from '../lib/cloudTypes'
import type { BookMeta, Progress } from '../lib/types'
import { BookCover } from './Cover'

interface Props {
  books: BookMeta[]
  progress: Record<string, Progress>
  busy: string | null
  /** 云端有、本机还没下载的书 */
  cloudOnly: CloudBookState[]
  onImport: (files: File[]) => void
  onOpen: (book: BookMeta) => void
  onDelete: (book: BookMeta) => void
  onDownload: (state: CloudBookState) => void
  onOpenSettings: () => void
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function fmtWhen(ts: number): string {
  const diff = Date.now() - ts
  const day = 86400_000
  if (diff < 3600_000) return '刚刚'
  if (diff < day) return `${Math.floor(diff / 3600_000)} 小时前`
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`
  return new Date(ts).toLocaleDateString('zh-CN')
}

export default function Library({
  books,
  progress,
  busy,
  cloudOnly,
  onImport,
  onOpen,
  onDelete,
  onDownload,
  onOpenSettings,
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const [usage, setUsage] = useState<string>('')

  useEffect(() => {
    void estimateUsage().then((e) => {
      if (e) setUsage(`${fmtSize(e.usage)} / ${fmtSize(e.quota)}`)
    })
  }, [books.length])

  const pick = (list: FileList | null) => {
    if (!list?.length) return
    onImport(Array.from(list))
  }

  const recent = books.find((b) => (progress[b.id]?.percent ?? 0) > 0)

  return (
    <div
      className="library"
      onDragEnter={(e) => {
        e.preventDefault()
        dragDepth.current++
        setDragging(true)
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={() => {
        dragDepth.current--
        if (dragDepth.current <= 0) setDragging(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        dragDepth.current = 0
        setDragging(false)
        pick(e.dataTransfer.files)
      }}
    >
      <header className="lib-header">
        <div className="brand">
          <span className="brand-mark">📖</span>
          <div>
            <h1>我的有声书</h1>
            <p className="brand-sub">书籍只存在这台设备的浏览器里，不会上传</p>
          </div>
        </div>
        <div className="lib-actions">
          <button className="btn ghost" onClick={onOpenSettings}>
            朗读设置
          </button>
          <button className="btn primary" onClick={() => inputRef.current?.click()}>
            上传电子书
          </button>
        </div>
      </header>

      <input
        ref={inputRef}
        type="file"
        accept={ACCEPTED}
        multiple
        hidden
        onChange={(e) => {
          pick(e.target.files)
          e.target.value = ''
        }}
      />

      {busy && <div className="banner">{busy}</div>}

      {recent && (
        <section className="continue" onClick={() => onOpen(recent)}>
          <BookCover book={recent} className="continue-cover" />
          <div className="continue-info">
            <span className="tag">继续阅读</span>
            <h2>{recent.title}</h2>
            <p>{recent.author}</p>
            <div className="bar">
              <div
                className="bar-fill"
                style={{ width: `${(progress[recent.id].percent * 100).toFixed(1)}%` }}
              />
            </div>
            <p className="muted">
              已读 {(progress[recent.id].percent * 100).toFixed(1)}% · 第{' '}
              {progress[recent.id].chapterIndex + 1} 章 ·{' '}
              {fmtWhen(progress[recent.id].updatedAt)}
            </p>
          </div>
          <button className="btn primary continue-btn">▶ 接着听</button>
        </section>
      )}

      {books.length === 0 && cloudOnly.length === 0 ? (
        <div className="empty" onClick={() => inputRef.current?.click()}>
          <div className="empty-icon">＋</div>
          <h3>把 EPUB、TXT、MOBI、AZW3 或 AMZ3 拖进来</h3>
          <p>解析、朗读、进度全部在本地完成，离线也能用。</p>
        </div>
      ) : (
        <section className="shelf">
          <h2 className="shelf-title">书架 · {books.length} 本</h2>
          <div className="grid">
            {books.map((b) => {
              const p = progress[b.id]
              return (
                <article className="card" key={b.id}>
                  <div className="card-cover" onClick={() => onOpen(b)}>
                    <BookCover book={b} className="cover-img" />
                    {p && p.percent > 0 && (
                      <span className="badge">{(p.percent * 100).toFixed(0)}%</span>
                    )}
                  </div>
                  <div className="card-body" onClick={() => onOpen(b)}>
                    <h3 title={b.title}>{b.title}</h3>
                    <p className="muted">{b.author}</p>
                    <p className="muted tiny">
                      {b.format.toUpperCase()} · {b.chapterCount} 章 · {fmtSize(b.fileSize)}
                    </p>
                  </div>
                  <button
                    className="card-del"
                    title="从书架删除"
                    onClick={(e) => {
                      e.stopPropagation()
                      onDelete(b)
                    }}
                  >
                    ✕
                  </button>
                </article>
              )
            })}
          </div>
        </section>
      )}

      {cloudOnly.length > 0 && (
        <section className="shelf">
          <h2 className="shelf-title">云端 · {cloudOnly.length} 本（本机未下载）</h2>
          <div className="grid">
            {cloudOnly.map((c) => (
              <article className="card" key={c.hash}>
                <div
                  className="card-cover cloud-cover"
                  onClick={() => onDownload(c)}
                  title="点击下载到本机"
                >
                  <span className="cloud-title">{c.meta.title.slice(0, 14)}</span>
                  <span className="cloud-hint">☁ 点击下载</span>
                  {c.progress && c.progress.percent > 0 && (
                    <span className="badge">{(c.progress.percent * 100).toFixed(0)}%</span>
                  )}
                </div>
                <div className="card-body" onClick={() => onDownload(c)}>
                  <h3 title={c.meta.title}>{c.meta.title}</h3>
                  <p className="muted">{c.meta.author}</p>
                  <p className="muted tiny">
                    {c.meta.format.toUpperCase()} · {c.meta.chapterCount} 章 ·{' '}
                    {fmtSize(c.meta.fileSize)}
                  </p>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {usage && <footer className="lib-footer">本地占用 {usage}</footer>}

      {dragging && (
        <div className="drop-overlay">
          <div className="drop-box">松手即可导入 EPUB / TXT / MOBI / AZW3 / AMZ3</div>
        </div>
      )}
    </div>
  )
}
