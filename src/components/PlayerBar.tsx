import { useEffect, useRef, useState } from 'react'
import type { PlayStatus, SleepMode } from '../hooks/usePlayer'
import {
  IconGear,
  IconMenu,
  IconNext,
  IconNextChapter,
  IconPause,
  IconPlay,
  IconPrev,
  IconPrevChapter,
  IconStar,
} from './icons'

const RATES = [0.6, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5]
const SLEEPS: { label: string; value: SleepMode }[] = [
  { label: '不定时', value: 'off' },
  { label: '15 分钟', value: 15 },
  { label: '30 分钟', value: 30 },
  { label: '45 分钟', value: 45 },
  { label: '60 分钟', value: 60 },
  { label: '读完本章', value: 'chapter' },
]

function fmtCountdown(ms: number): string {
  const total = Math.ceil(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function Popover({
  label,
  title,
  children,
  align = 'center',
}: {
  label: string
  title: string
  children: (close: () => void) => React.ReactNode
  align?: 'center' | 'right'
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className="pop" ref={ref}>
      <button
        className={`ctl-chip${open ? ' active' : ''}`}
        title={title}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
      </button>
      {open && (
        <div className={`pop-menu ${align}`}>{children(() => setOpen(false))}</div>
      )}
    </div>
  )
}

interface Props {
  status: PlayStatus
  chapterTitle: string
  sentenceIndex: number
  sentenceTotal: number
  percent: number
  rate: number
  sleepMode: SleepMode
  sleepRemaining: number
  onToggle: () => void
  onPrev: () => void
  onNext: () => void
  onPrevChapter: () => void
  onNextChapter: () => void
  onRate: (r: number) => void
  onSleep: (m: SleepMode) => void
  onBookmark: () => void
  onOpenSettings: () => void
  onToggleSidebar: () => void
}

export default function PlayerBar(p: Props) {
  const chapterProgress = p.sentenceTotal
    ? Math.min(1, (p.sentenceIndex + 1) / p.sentenceTotal)
    : 0

  const sleepLabel =
    p.sleepMode === 'off'
      ? '定时'
      : p.sleepMode === 'chapter'
        ? '本章末'
        : fmtCountdown(p.sleepRemaining)

  return (
    <div className="player">
      <div className="player-progress">
        <div className="player-progress-fill" style={{ width: `${chapterProgress * 100}%` }} />
      </div>

      <div className="player-inner">
        <div className="player-left">
          <button className="icon-btn only-mobile" title="目录" onClick={p.onToggleSidebar}>
            <IconMenu />
          </button>
          <div className="now">
            <div className="now-title" title={p.chapterTitle}>
              {p.chapterTitle || '未选择章节'}
            </div>
            <div className="now-sub">
              第 {p.sentenceTotal ? p.sentenceIndex + 1 : 0} / {p.sentenceTotal} 句 · 全书{' '}
              {(p.percent * 100).toFixed(1)}%
            </div>
          </div>
        </div>

        <div className="player-center">
          <button className="icon-btn" title="上一章" onClick={p.onPrevChapter}>
            <IconPrevChapter />
          </button>
          <button className="icon-btn" title="上一句 (←)" onClick={p.onPrev}>
            <IconPrev />
          </button>
          <button
            className="play-btn"
            data-playing={p.status === 'playing' ? '1' : '0'}
            title={p.status === 'playing' ? '暂停 (空格)' : '播放 (空格)'}
            onClick={p.onToggle}
          >
            {p.status === 'playing' ? <IconPause /> : <IconPlay />}
          </button>
          <button className="icon-btn" title="下一句 (→)" onClick={p.onNext}>
            <IconNext />
          </button>
          <button className="icon-btn" title="下一章" onClick={p.onNextChapter}>
            <IconNextChapter />
          </button>
        </div>

        <div className="player-right">
          <Popover label={`${p.rate.toFixed(2).replace(/0$/, '')}x`} title="语速">
            {(close) => (
              <div className="menu-list">
                {RATES.map((r) => (
                  <button
                    key={r}
                    className={`menu-item${Math.abs(r - p.rate) < 0.01 ? ' on' : ''}`}
                    onClick={() => {
                      p.onRate(r)
                      close()
                    }}
                  >
                    {r}x
                  </button>
                ))}
              </div>
            )}
          </Popover>

          <Popover
            label={sleepLabel}
            title="定时关闭"
            align="right"
          >
            {(close) => (
              <div className="menu-list">
                {SLEEPS.map((s) => (
                  <button
                    key={String(s.value)}
                    className={`menu-item${s.value === p.sleepMode ? ' on' : ''}`}
                    onClick={() => {
                      p.onSleep(s.value)
                      close()
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            )}
          </Popover>

          <button className="ctl-chip icon-chip" title="加书签" onClick={p.onBookmark}>
            <IconStar />
          </button>
          <button
            className="ctl-chip icon-chip"
            title="音色与外观"
            onClick={p.onOpenSettings}
          >
            <IconGear />
          </button>
        </div>
      </div>
    </div>
  )
}
