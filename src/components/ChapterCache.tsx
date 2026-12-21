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

export default function ChapterCache({ chapter, settings }: { chapter: Chapter; settings: Settings }) {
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
        () => { if (!signal.aborted) setStatus('ready') },
        () => { if (!signal.aborted) setStatus('failed') },
      )
    }, 300)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [running, chapter])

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
        {status !== 'ready' && (
          <button className="btn ghost tiny-btn" onClick={() => setStatus(running ? 'stopped' : 'running')}>
            {running ? 'Stop' : status === 'failed' ? 'Retry' : 'Cache chapter'}
          </button>
        )}
      </div>
      <small>Sends the open chapter for cloud narration. Keep this page active. Cache limit: 64 MiB.</small>
    </section>
  )
}
