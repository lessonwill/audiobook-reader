import { useEffect, useState } from 'react'
import { getCover } from '../lib/db'
import type { BookMeta } from '../lib/types'

/** 封面 objectURL 在会话内复用，避免每次渲染都读一次 IndexedDB */
const cache = new Map<string, string | null>()

export function useCoverUrl(bookId: string): string | null {
  const [url, setUrl] = useState<string | null>(() => cache.get(bookId) ?? null)

  useEffect(() => {
    if (cache.has(bookId)) {
      setUrl(cache.get(bookId) ?? null)
      return
    }
    let alive = true
    void getCover(bookId).then((blob) => {
      const u = blob ? URL.createObjectURL(blob) : null
      cache.set(bookId, u)
      if (alive) setUrl(u)
    })
    return () => {
      alive = false
    }
  }, [bookId])

  return url
}

/** 没有封面时按书名生成一张稳定的渐变封面 */
function hue(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360
  return h
}

export function BookCover({ book, className }: { book: BookMeta; className?: string }) {
  const url = useCoverUrl(book.id)
  if (url) {
    return <img className={className} src={url} alt={book.title} loading="lazy" />
  }
  const h = hue(book.title)
  return (
    <div
      className={`${className ?? ''} cover-fallback`}
      style={{
        background: `linear-gradient(150deg, hsl(${h} 45% 62%), hsl(${(h + 40) % 360} 40% 42%))`,
      }}
    >
      <span className="cover-fallback-title">{book.title.slice(0, 14)}</span>
      <span className="cover-fallback-author">{book.author}</span>
    </div>
  )
}
