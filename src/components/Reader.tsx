import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePlayer } from '../hooks/usePlayer'
import { addBookmark, deleteBookmark, listBookmarks } from '../lib/db'
import type { EpubImageLoader } from '../lib/epub'
import type { Block, BookMeta, Bookmark, Settings } from '../lib/types'
import { BookCover } from './Cover'
import PlayerBar from './PlayerBar'
import ChapterCache from './ChapterCache'

interface Props {
  book: BookMeta
  settings: Settings
  onSettingsChange: (patch: Partial<Settings>) => void
  onOpenSettings: () => void
  onExit: () => void
}

function ImgBlock({ loader, src }: { loader: EpubImageLoader | null; src: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void loader?.url(src).then((u) => {
      if (alive) setUrl(u)
    })
    return () => {
      alive = false
    }
  }, [loader, src])
  if (!url) return null
  return <img className="ch-img" src={url} alt="" />
}

/** 英文句子之间要补空格，中文不需要 */
function lead(sentence: string, first: boolean): string {
  if (first) return ''
  return /^[A-Za-z0-9([“"'—]/.test(sentence) ? ' ' : ''
}

function BlockView({
  block,
  current,
  onPick,
  images,
}: {
  block: Block
  current: number
  onPick: (index: number) => void
  images: EpubImageLoader | null
}) {
  if (block.tag === 'img') {
    return block.src ? <ImgBlock loader={images} src={block.src} /> : null
  }
  const inner = block.sentences.map((s, i) => {
    const gi = block.start + i
    return (
      <span
        key={gi}
        data-si={gi}
        className={`sent${gi === current ? ' current' : ''}`}
        onClick={() => onPick(gi)}
      >
        {lead(s, i === 0)}
        {s}
      </span>
    )
  })
  switch (block.tag) {
    case 'h1':
      return <h1 className="ch-h1">{inner}</h1>
    case 'h2':
      return <h2 className="ch-h2">{inner}</h2>
    case 'h3':
      return <h3 className="ch-h3">{inner}</h3>
    case 'quote':
      return <blockquote className="ch-quote">{inner}</blockquote>
    case 'li':
      return <li className="ch-li">{inner}</li>
    case 'pre':
      return <pre className="ch-pre">{inner}</pre>
    default:
      return <p className="ch-p">{inner}</p>
  }
}

export default function Reader({
  book,
  settings,
  onSettingsChange,
  onOpenSettings,
  onExit,
}: Props) {
  const player = usePlayer(book, settings)
  const [sidebar, setSidebar] = useState(false)
  const [tab, setTab] = useState<'toc' | 'marks'>('toc')
  const [marks, setMarks] = useState<Bookmark[]>([])
  const contentRef = useRef<HTMLDivElement>(null)
  const tocRef = useRef<HTMLDivElement>(null)

  const refreshMarks = useCallback(() => {
    void listBookmarks(book.id).then(setMarks)
  }, [book.id])
  useEffect(refreshMarks, [refreshMarks])

  /* 语速 / 音色改变后重念当前句，让调节立刻有反馈 */
  const restart = player.restartSentence
  const audioKey = JSON.stringify([
    settings.apiBase, settings.cloudZhVoice, settings.cloudEnVoice,
    settings.singleVoiceMixed, settings.sentenceGap,
  ])
  const voiceKey = `${settings.rate}|${settings.zhVoiceURI}|${settings.enVoiceURI}|${settings.pitch}|${audioKey}`
  const firstVoiceRun = useRef(true)
  useEffect(() => {
    if (firstVoiceRun.current) {
      firstVoiceRun.current = false
      return
    }
    const t = window.setTimeout(restart, 350)
    return () => window.clearTimeout(t)
  }, [voiceKey, restart])

  /* 当前句滚动到视野中间 */
  useEffect(() => {
    const el = contentRef.current?.querySelector<HTMLElement>(
      `[data-si="${player.sentenceIndex}"]`,
    )
    if (!el) return
    const box = contentRef.current!.getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    const margin = box.height * 0.22
    if (rect.top < box.top + margin || rect.bottom > box.bottom - margin) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }, [player.sentenceIndex, player.chapterIndex])

  /* 换章回到顶部 */
  useEffect(() => {
    if (player.sentenceIndex === 0) contentRef.current?.scrollTo({ top: 0 })
  }, [player.chapterIndex]) // eslint-disable-line react-hooks/exhaustive-deps

  /* 目录里高亮的章节滚进侧栏可视区 */
  useEffect(() => {
    tocRef.current
      ?.querySelector<HTMLElement>('.toc-item.on')
      ?.scrollIntoView({ block: 'nearest' })
  }, [player.chapterIndex, sidebar])

  /* 键盘快捷键 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return
      switch (e.key) {
        case ' ':
          e.preventDefault()
          player.toggle()
          break
        case 'ArrowRight':
          e.preventDefault()
          player.nextSentence()
          break
        case 'ArrowLeft':
          e.preventDefault()
          player.prevSentence()
          break
        case 'PageDown':
          e.preventDefault()
          player.nextChapter()
          break
        case 'PageUp':
          e.preventDefault()
          player.prevChapter()
          break
        case 'Escape':
          setSidebar(false)
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [player])

  const chapterTitle = player.titles[player.chapterIndex] ?? player.chapter?.title ?? ''

  const addMark = async () => {
    const text = player.sentences[player.sentenceIndex] ?? ''
    if (!text) return
    await addBookmark({
      id: `${book.id}_${player.chapterIndex}_${player.sentenceIndex}_${Date.now()}`,
      bookId: book.id,
      chapterIndex: player.chapterIndex,
      chapterTitle,
      sentenceIndex: player.sentenceIndex,
      text: text.slice(0, 120),
      createdAt: Date.now(),
    })
    refreshMarks()
    setTab('marks')
  }

  const blocks = useMemo(() => player.chapter?.blocks ?? [], [player.chapter])

  /* 正文首行标题常和目录标题重复，重复时就不再单独画一遍 */
  const showStandaloneTitle = useMemo(() => {
    const first = blocks.find((b) => b.tag !== 'img')
    if (!first || !['h1', 'h2', 'h3'].includes(first.tag)) return true
    const norm = (s: string) => s.replace(/[\s　·:：.、,，—-]/g, '')
    return norm(first.sentences.join('')) !== norm(chapterTitle)
  }, [blocks, chapterTitle])

  return (
    <div
      className={`reader theme-${settings.theme}`}
      style={
        {
          '--reading-size': `${settings.fontSize}px`,
          '--reading-lh': settings.lineHeight,
        } as React.CSSProperties
      }
    >
      <div className={`sidebar${sidebar ? ' open' : ''}`}>
        <div className="side-book">
          <BookCover book={book} className="side-cover" />
          <div className="side-meta">
            <h2 title={book.title}>{book.title}</h2>
            <p className="muted">{book.author}</p>
            <button className="btn ghost tiny-btn" onClick={onExit}>
              ← 返回书架
            </button>
          </div>
        </div>

        {settings.engine === 'cloud' && player.chapter && !player.loading && (
          <ChapterCache
            key={`${book.id}:${player.chapterIndex}:${audioKey}`}
            setTrack={player.setChapterTrack}
            playTrack={() => { setSidebar(false); player.playChapter() }}
            chapter={player.chapter}
            settings={settings}
          />
        )}

        <div className="side-tabs">
          <button className={tab === 'toc' ? 'on' : ''} onClick={() => setTab('toc')}>
            目录 {player.titles.length}
          </button>
          <button className={tab === 'marks' ? 'on' : ''} onClick={() => setTab('marks')}>
            书签 {marks.length}
          </button>
        </div>

        {tab === 'toc' ? (
          <div className="toc" ref={tocRef}>
            {player.titles.map((t, i) => (
              <button
                key={i}
                className={`toc-item${i === player.chapterIndex ? ' on' : ''}`}
                onClick={() => {
                  player.goToChapter(i)
                  setSidebar(false)
                }}
              >
                <span className="toc-no">{i + 1}</span>
                <span className="toc-text">{t}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="toc">
            {marks.length === 0 && <p className="side-empty">还没有书签，播放时点 ☆ 添加。</p>}
            {marks.map((m) => (
              <div key={m.id} className="mark">
                <button
                  className="mark-main"
                  onClick={() => {
                    player.goToChapter(m.chapterIndex, m.sentenceIndex)
                    setSidebar(false)
                  }}
                >
                  <span className="mark-ch">{m.chapterTitle}</span>
                  <span className="mark-text">{m.text}</span>
                </button>
                <button
                  className="mark-del"
                  title="删除书签"
                  onClick={async () => {
                    await deleteBookmark(m.id)
                    refreshMarks()
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {sidebar && <div className="scrim only-mobile" onClick={() => setSidebar(false)} />}

      <main className="content" ref={contentRef}>
        {player.error && (
          <div className="warn floating" onClick={player.clearError}>
            {player.error}（点击关闭）
          </div>
        )}
        {player.loading && !player.chapter ? (
          <div className="loading">正在打开章节…</div>
        ) : (
          <article className="chapter">
            {showStandaloneTitle && <h1 className="chapter-title">{chapterTitle}</h1>}
            {blocks.map((b, i) => (
              <BlockView
                key={i}
                block={b}
                current={player.sentenceIndex}
                onPick={player.jumpTo}
                images={player.images}
              />
            ))}
            <div className="chapter-end">
              {player.chapterIndex + 1 < book.chapterCount ? (
                <button className="btn ghost" onClick={player.nextChapter}>
                  下一章：{player.titles[player.chapterIndex + 1] ?? ''} →
                </button>
              ) : (
                <span className="muted">全书完</span>
              )}
            </div>
          </article>
        )}
      </main>

      <PlayerBar
        status={player.status}
        chapterTitle={player.fullChapter ? `🔒 ${chapterTitle}` : chapterTitle}
        sentenceIndex={player.sentenceIndex}
        sentenceTotal={player.sentences.length}
        percent={player.percent}
        rate={settings.rate}
        sleepMode={player.sleepMode}
        sleepRemaining={player.sleepRemaining}
        onToggle={player.toggle}
        onPrev={player.prevSentence}
        onNext={player.nextSentence}
        onPrevChapter={player.prevChapter}
        onNextChapter={player.nextChapter}
        onRate={(r) => onSettingsChange({ rate: r })}
        onSleep={player.setSleep}
        onBookmark={() => void addMark()}
        onOpenSettings={onOpenSettings}
        onToggleSidebar={() => setSidebar((v) => !v)}
      />
    </div>
  )
}
