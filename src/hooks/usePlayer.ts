import type { Clip } from '../lib/audioClip'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getBook, getChapter, getProgress, putProgress, replaceBookParsed, touchBook } from '../lib/db'
import { EpubImageLoader } from '../lib/epub'
import { MOBI_PARSER_VERSION, parseMobi } from '../lib/mobi'
import { computePercent } from '../lib/import'
import { relocate } from '../lib/cloudMerge'
import { canGroup, planChapter, type Passage } from '../lib/narration'
import { RemoteSpeaker } from '../lib/remoteTts'
import { markDirty } from '../lib/sync'
import { Speaker, ttsSupported, type SpeechEngine, type SpeakHandlers } from '../lib/tts'
import type { BookMeta, Chapter, Settings } from '../lib/types'
import { WakeKeeper } from '../lib/wake'

export type PlayStatus = 'idle' | 'playing' | 'paused'
/** 'off' 不定时；'chapter' 读完本章停；数字 = 分钟 */
export type SleepMode = 'off' | 'chapter' | number

export interface Player {
  loading: boolean
  error: string | null
  clearError: () => void

  titles: string[]
  chapter: Chapter | null
  chapterIndex: number
  sentences: string[]
  sentenceIndex: number
  status: PlayStatus
  percent: number

  images: EpubImageLoader | null

  fullChapter: boolean
  setChapterTrack: (clip: Clip | null) => void
  playChapter: () => void
  play: () => void
  pause: () => void
  toggle: () => void
  nextSentence: () => void
  prevSentence: () => void
  jumpTo: (index: number) => void
  goToChapter: (index: number, sentenceIndex?: number) => void
  nextChapter: () => void
  prevChapter: () => void
  restartSentence: () => void

  sleepMode: SleepMode
  sleepRemaining: number
  setSleep: (mode: SleepMode) => void
}

export function usePlayer(book: BookMeta, settings: Settings): Player {
  const [localTitles, setLocalTitles] = useState(book.chapterTitles)
  const [localChapterCount, setLocalChapterCount] = useState(book.chapterCount)
  const [localCounts, setLocalCounts] = useState(book.chapterSentenceCounts)
  const titles = localTitles
  const [chapter, setChapter] = useState<Chapter | null>(null)
  const [chapterIndex, setChapterIndex] = useState(0)
  const [sentenceIndex, setSentenceIndex] = useState(0)
  const [status, setStatus] = useState<PlayStatus>('idle')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [images, setImages] = useState<EpubImageLoader | null>(null)

  const [sleepMode, setSleepMode] = useState<SleepMode>('off')
  const [sleepRemaining, setSleepRemaining] = useState(0)

  // 两个引擎都常驻，切换时只换用哪一个，避免来回构造丢掉 iOS 的播放解锁
  const browserSpeaker = useMemo(() => new Speaker(), [])
  const cloudSpeaker = useMemo(() => new RemoteSpeaker(), [])
  const [fullChapter, setFullChapter] = useState(false)
  const trackRef = useRef<Clip | null>(null)
  const setChapterTrack = useCallback((clip: Clip | null) => {
    trackRef.current = clip
    if (!clip) setFullChapter(false)
  }, [])
  const speakerRef = useRef<SpeechEngine>(browserSpeaker)
  const wake = useMemo(() => new WakeKeeper(), [])

  const sentences = useMemo(
    () => (chapter ? chapter.blocks.flatMap((b) => b.sentences) : []),
    [chapter],
  )

  // 朗读回调链路里要拿最新值，全部走 ref，避免闭包读到旧 state
  const sentencesRef = useRef<string[]>([])
  const passagesRef = useRef<Passage[]>([])
  const sentenceIndexRef = useRef(0)
  const chapterIndexRef = useRef(0)
  const statusRef = useRef<PlayStatus>('idle')
  const settingsRef = useRef(settings)
  const sleepModeRef = useRef<SleepMode>('off')
  const gapTimer = useRef<number | null>(null)
  /** 待重定位的锚点，只在打开书时用一次 */
  const anchorRef = useRef('')
  /**
   * 位置是否被用户或播放真正改动过。
   * 打开书时不能写进度——否则"刚打开还没读"会以最新时间戳
   * 盖掉另一台设备上的真实进度。
   */
  const moved = useRef(false)
  const startRef = useRef<(index: number) => void>(() => {})
  const loadRef = useRef<(i: number, s?: number, autoplay?: boolean) => Promise<void>>(
    async () => {},
  )

  sentencesRef.current = sentences
  settingsRef.current = settings
  sleepModeRef.current = sleepMode

  const setStatusBoth = useCallback((s: PlayStatus) => {
    statusRef.current = s
    setStatus(s)
  }, [])

  const clearGap = () => {
    if (gapTimer.current !== null) {
      window.clearTimeout(gapTimer.current)
      gapTimer.current = null
    }
  }

  /* -------------------------------------------------- 章节加载 */

  const loadChapter = useCallback(
    async (index: number, startSentence = 0, autoplay = false) => {
      const clamped = Math.max(0, Math.min(index, localChapterCount - 1))
      setChapterTrack(null)
      setLoading(true)
      const c = await getChapter(book.id, clamped)
      setLoading(false)
      if (!c) {
        setError(`第 ${clamped + 1} 章读取失败`)
        return
      }
      const flat = c.blocks.flatMap((b) => b.sentences)
      sentencesRef.current = flat
      passagesRef.current = planChapter(c, true).flatMap(p => p.sentences.map(() => p))
      chapterIndexRef.current = clamped
      setChapter(c)
      setChapterIndex(clamped)
      let si = Math.max(0, Math.min(startSentence, Math.max(flat.length - 1, 0)))
      // 分句规则变化或换设备重新解析后，句序号可能漂移，用锚点找回
      if (anchorRef.current) {
        si = relocate(flat, si, anchorRef.current)
        anchorRef.current = ''
      }
      sentenceIndexRef.current = si
      setSentenceIndex(si)
      if (autoplay) startRef.current(si)
    },
    [book.id, localChapterCount, setChapterTrack],
  )
  loadRef.current = loadChapter

  /* -------------------------------------------------- 朗读推进 */

  const finishBook = useCallback(() => {
    speakerRef.current.stop()
    clearGap()
    setStatusBoth('idle')
    void wake.stop()
  }, [wake, setStatusBoth])

  const onChapterFinished = useCallback(() => {
    const next = chapterIndexRef.current + 1
    setFullChapter(false)
    if (sleepModeRef.current === 'chapter') {
      setSleepMode('off')
      finishBook()
      return
    }
    if (settingsRef.current.autoNextChapter && next < localChapterCount) {
      void loadRef.current(next, 0, true)
      return
    }
    finishBook()
  }, [localChapterCount, finishBook])

  const startSentence = useCallback(
    (index: number) => {
      moved.current = true
      clearGap()
      const list = sentencesRef.current
      const prefs = settingsRef.current
      if (speakerRef.current === cloudSpeaker) {
        while (index < list.length && !passagesRef.current[index]?.sentences[0]) index++
      }
      if (index >= list.length) {
        onChapterFinished()
        return
      }
      const i = Math.max(0, index)
      sentenceIndexRef.current = i
      setSentenceIndex(i)
      setStatusBoth('playing')
      const track = trackRef.current
      if (track && speakerRef.current === cloudSpeaker) {
        setError(null)
        void wake.stop()
        cloudSpeaker.playChapter(track, i, prefs, titles[chapterIndexRef.current], book.title,
          index => {
            sentenceIndexRef.current = index
            setSentenceIndex(index)
          },
          paused => {
            setFullChapter(true)
            setStatusBoth(paused ? 'paused' : 'playing')
          },
          {
            onDone: () => {
              const last = track.offsets.length - 1
              sentenceIndexRef.current = last
              setSentenceIndex(last)
              onChapterFinished()
            },
            onError: message => {
              setChapterTrack(null)
              setError(message)
              finishBook()
            },
          })
        return
      }
      void wake.start(settingsRef.current.engine === 'browser')

      const handlers: SpeakHandlers = {
        onSentence: offset => {
          sentenceIndexRef.current = i + offset
          setSentenceIndex(i + offset)
        },
        onDone: (advance = 1) => {
          if (statusRef.current !== 'playing') return
          const gap = settingsRef.current.sentenceGap
          if (gap > 0) {
            gapTimer.current = window.setTimeout(() => startRef.current(i + advance), gap)
          } else {
            startRef.current(i + advance)
          }
        },
        onError: (message) => {
          setError(message)
          finishBook()
        },
      }
      if (speakerRef.current !== cloudSpeaker) {
        speakerRef.current.speak(list[i], prefs, handlers)
        return
      }
      const grouped = canGroup(prefs)
      const at = (n: number) => {
        const passage = passagesRef.current[n]
        return grouped ? passage : { start: n, sentences: [passage.sentences[n - passage.start]] }
      }
      const current = at(i)
      cloudSpeaker.speakPassage(current.sentences, i - current.start, prefs, handlers)

      // Warm the immediate playback window even without background chapter downloads.
      let next = current.start + current.sentences.length
      for (let n = 0; n < 2 && next < list.length; n++) {
        const ahead = at(next)
        cloudSpeaker.prefetch(ahead.sentences, prefs)
        next += ahead.sentences.length
      }
    },
    [wake, onChapterFinished, finishBook, setStatusBoth, cloudSpeaker, titles, book.title, setChapterTrack],
  )
  startRef.current = startSentence

  /* -------------------------------------------------- 对外控制 */

  const play = useCallback(() => {
    // 云端引擎放的是普通音频，不依赖 Web Speech
    if (settingsRef.current.engine === 'browser' && !ttsSupported()) {
      setError(
        '这个浏览器不支持 Web Speech 语音合成。可以在设置里切到「云端神经音色」，或换 Chrome / Edge / Safari。',
      )
      return
    }
    if (!trackRef.current) speakerRef.current.prime()
    if (statusRef.current === 'paused' && speakerRef.current.paused) {
      speakerRef.current.resume()
      setStatusBoth('playing')
      if (!trackRef.current) void wake.start(settingsRef.current.engine === 'browser')
      return
    }
    startSentence(sentenceIndexRef.current)
  }, [wake, startSentence, setStatusBoth])

  const pause = useCallback(() => {
    if (statusRef.current !== 'playing') return
    clearGap()
    speakerRef.current.pause()
    setStatusBoth('paused')
    void wake.stop()
  }, [wake, setStatusBoth])

  const toggle = useCallback(() => {
    if (statusRef.current === 'playing') pause()
    else play()
  }, [play, pause])

  /** 停在某一句但不朗读（暂停/未播放时的跳转） */
  const seek = useCallback(
    (index: number) => {
      moved.current = true
      const list = sentencesRef.current
      const i = Math.max(0, Math.min(index, Math.max(list.length - 1, 0)))
      clearGap()
      speakerRef.current.stop()
      setFullChapter(false)
      sentenceIndexRef.current = i
      setSentenceIndex(i)
      if (statusRef.current === 'playing') setStatusBoth('paused')
    },
    [setStatusBoth],
  )

  const jumpTo = useCallback(
    (index: number) => {
      if (statusRef.current === 'playing') startSentence(index)
      else seek(index)
    },
    [startSentence, seek],
  )

  const nextSentence = useCallback(() => {
    moved.current = true
    const i = sentenceIndexRef.current + 1
    if (i >= sentencesRef.current.length) {
      if (chapterIndexRef.current + 1 < localChapterCount) {
        void loadRef.current(chapterIndexRef.current + 1, 0, statusRef.current === 'playing')
      }
      return
    }
    jumpTo(i)
  }, [localChapterCount, jumpTo])

  const prevSentence = useCallback(() => {
    moved.current = true
    const i = sentenceIndexRef.current - 1
    if (i < 0) {
      if (chapterIndexRef.current > 0) {
        void loadRef.current(
          chapterIndexRef.current - 1,
          Number.MAX_SAFE_INTEGER,
          statusRef.current === 'playing',
        )
      }
      return
    }
    jumpTo(i)
  }, [jumpTo])

  const goToChapter = useCallback(
    (index: number, si = 0) => {
      moved.current = true
      const wasPlaying = statusRef.current === 'playing'
      clearGap()
      speakerRef.current.stop()
      if (!wasPlaying) setStatusBoth('idle')
      void loadRef.current(index, si, wasPlaying)
    },
    [setStatusBoth],
  )

  const nextChapter = useCallback(
    () => goToChapter(chapterIndexRef.current + 1),
    [goToChapter],
  )
  const prevChapter = useCallback(
    () => goToChapter(chapterIndexRef.current - 1),
    [goToChapter],
  )

  /** 语速/音色改变后，让当前这句立刻用新设置重念 */
  const restartSentence = useCallback(() => {
    if (trackRef.current && cloudSpeaker.updateChapterRate(settingsRef.current.rate)) return
    if (statusRef.current === 'playing') startSentence(sentenceIndexRef.current)
  }, [startSentence, cloudSpeaker])

  /* 切换朗读引擎：停掉旧引擎，正在播放的话用新引擎接着念这一句 */
  useEffect(() => {
    const next = settings.engine === 'cloud' ? cloudSpeaker : browserSpeaker
    if (speakerRef.current === next) return
    const wasPlaying = statusRef.current === 'playing'
    speakerRef.current.stop()
    speakerRef.current = next
    if (wasPlaying) {
      void wake.stop()
      next.prime()
      startSentence(sentenceIndexRef.current)
    }
  }, [settings.engine, browserSpeaker, cloudSpeaker, startSentence, wake])

  /* -------------------------------------------------- 定时关闭 */

  const setSleep = useCallback(
    (mode: SleepMode) => {
      setSleepMode(mode)
      if (typeof mode === 'number') setSleepRemaining(mode * 60_000)
      else setSleepRemaining(0)
    },
    [],
  )

  useEffect(() => {
    if (typeof sleepMode !== 'number') return
    const deadline = Date.now() + sleepMode * 60_000
    setSleepRemaining(deadline - Date.now())
    const timer = window.setInterval(() => {
      const left = deadline - Date.now()
      setSleepRemaining(Math.max(0, left))
      if (left <= 0) {
        window.clearInterval(timer)
        setSleepMode('off')
        pause()
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [sleepMode, pause])

  /* -------------------------------------------------- 初始化 / 清理 */

  useEffect(() => {
    let alive = true
    void (async () => {
      const [prog, rec] = await Promise.all([
        getProgress(book.id),
        getBook(book.id),
      ])
      if (!alive) return
      if (rec?.file && book.format === 'epub') setImages(new EpubImageLoader(rec.file))
      if (rec?.file && ['mobi', 'azw', 'azw3', 'amz3'].includes(book.format) && (rec.parserVersion ?? 0) < MOBI_PARSER_VERSION) {
        try {
          const parsed = await parseMobi(rec.file, rec.fileName)
          const updated = await replaceBookParsed(book.id, parsed, MOBI_PARSER_VERSION)
          if (updated && alive) {
            setLocalTitles(updated.chapterTitles)
            setLocalChapterCount(updated.chapterCount)
            setLocalCounts(updated.chapterSentenceCounts)
          }
        } catch (e) {
          if (alive) setError(`重新解析 MOBI/AZW3 失败：${(e as Error).message}`)
        }
      }
      anchorRef.current = prog?.anchor ?? ''
      await loadChapter(prog?.chapterIndex ?? 0, prog?.sentenceIndex ?? 0, false)
      void touchBook(book.id)
    })()
    return () => {
      alive = false
    }
  }, [book.id, book.format, loadChapter])

  useEffect(() => {
    const onVisible = () => void wake.refresh()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      clearGap()
      speakerRef.current.stop()
      wake.dispose()
    }
  }, [browserSpeaker, cloudSpeaker, wake])

  useEffect(() => {
    return () => {
      images?.dispose()
    }
  }, [images])

  /* 进度落盘：节流写，避免每句一次 IndexedDB 事务 */
  useEffect(() => {
    if (!moved.current) return
    const timer = window.setTimeout(() => {
      void putProgress({
        bookId: book.id,
        chapterIndex,
        sentenceIndex,
        // 存下当前句开头，供分句规则变化后重新定位
        anchor: (sentencesRef.current[sentenceIndex] ?? '').slice(0, 20),
        percent: computePercent(localCounts, chapterIndex, sentenceIndex),
        updatedAt: Date.now(),
      }).then(markDirty)
    }, 700)
    return () => window.clearTimeout(timer)
  }, [book.id, localCounts, chapterIndex, sentenceIndex])

  const percent = useMemo(
    () => computePercent(localCounts, chapterIndex, sentenceIndex),
    [localCounts, chapterIndex, sentenceIndex],
  )

  return {
    loading,
    error,
    clearError: () => setError(null),
    titles,
    chapter,
    chapterIndex,
    sentences,
    sentenceIndex,
    status,
    percent,
    images,
    fullChapter,
    setChapterTrack,
    playChapter: () => startSentence(sentenceIndexRef.current),
    play,
    pause,
    toggle,
    nextSentence,
    prevSentence,
    jumpTo,
    goToChapter,
    nextChapter,
    prevChapter,
    restartSentence,
    sleepMode,
    sleepRemaining,
    setSleep,
  }
}
