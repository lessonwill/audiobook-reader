import type { Clip } from '../lib/audioClip'
import { useEffect, useState } from 'react'
import { prepareChapter } from '../lib/chapterAudio'
import type { Chapter, Settings } from '../lib/types'

const AUTO_KEY = 'reader-auto-cache'

// Keep consent local: enabling downloads on a laptop must not opt a phone in.
function autoEnabled(endpoint: string) {
  try {
    return localStorage.getItem(AUTO_KEY) === endpoint
  } catch {
    return false
  }
}

type Status = 'idle' | 'running' | 'stopped' | 'ready' | 'failed'

interface Props {
  chapter: Chapter
  settings: Settings
  setTrack: (clip: Clip | null) => void
  playTrack: () => void
}

export default function ChapterCache({ chapter, settings, setTrack, playTrack }: Props) {
  const [continuous, setContinuous] = useState(false)
  useEffect(() => () => setTrack(null), [setTrack, chapter])
  const [auto, setAuto] = useState(() => autoEnabled(settings.apiBase))
  const [status, setStatus] = useState<Status>(auto ? 'running' : 'idle')
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const running = status === 'running'

  // Reader remounts this control on chapter or synthesis changes. Other
  // settings (theme, playback rate, font) do not invalidate a transfer.
  useEffect(() => {
    if (!running) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(() => {
      prepareChapter(chapter, settings, signal, (done, total) => {
        if (!signal.aborted) setProgress({ done, total })
      }).then(
        track => {
          if (signal.aborted) return
          setTrack(track)
          setContinuous(!!track)
          setStatus('ready')
        },
        () => { if (!signal.aborted) setStatus('failed') },
      )
    }, 300)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [running, chapter, setTrack])

  function toggle(next: boolean) {
    setAuto(next)
    if (next) setStatus('running')
    else if (running) setStatus('stopped')
    try {
      if (next) localStorage.setItem(AUTO_KEY, settings.apiBase)
      else localStorage.removeItem(AUTO_KEY)
    } catch {
      // The current chapter can still be prepared without persistent settings.
    }
  }

  return (
    <section className="chapter-cache">
      <label>
        <input type="checkbox" checked={auto} onChange={e => toggle(e.target.checked)} />
        Auto-cache each chapter
      </label>
      <div>
        <span role="status">
          {status === 'idle' && 'Cloud audio'}
          {status === 'failed' && 'Cache incomplete'}
          {status === 'ready' && 'Chapter prepared'}
          {status === 'stopped' && 'Stopped'}
          {(running || status === 'stopped') && ` ${progress.done} / ${progress.total} lines`}
        </span>
        {status === 'ready' && continuous && (
          <button className="btn ghost tiny-btn" onClick={playTrack}>Play full chapter</button>
        )}
        {status !== 'ready' && (
          <button className="btn ghost tiny-btn" onClick={() => setStatus(running ? 'stopped' : 'running')}>
            {running ? 'Stop' : status === 'failed' ? 'Retry' : 'Cache chapter'}
          </button>
        )}
      </div>
      <small>{status === 'ready'
        ? continuous ? 'Start full chapter playback before locking the screen.' : 'Only passage playback is available.'
        : 'Cache this chapter for lock screen playback. Keep the page open while preparing. Cloud audio uses data.'}</small>
    </section>
  )
}
