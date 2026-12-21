import { fetchNarration } from './chapterAudio'
import { readOffsets, speechUrl } from './narration'
import { decodeClip, type Clip } from './audioClip'
import { silentWavUrl } from './wake'
import { sanitizeForSpeech } from './segment'
import type { SpeechEngine, SpeakHandlers, VoicePrefs } from './tts'

/**
 * 云端朗读引擎：句子交给自家 Worker 用微软神经音色合成，返回 MP3 播放。
 *
 * 几个刻意的设计：
 * - 全程复用同一个 <audio> 元素。iOS 只在用户手势里解锁"某一个"音频元素，
 *   换元素就得重新解锁，所以只换 src 不换元素。
 * - 语速用 playbackRate 在本地调，不进合成参数。这样同一句无论几倍速
 *   都共用一份服务端缓存，调速也是瞬时生效。
 * - 下一句提前 fetch 进浏览器 HTTP 缓存，换句时几乎无缝。
 */
export class RemoteSpeaker implements SpeechEngine {
  private audio: HTMLAudioElement | null = null
  private token = 0
  private handlers: SpeakHandlers | null = null
  private clips = new Map<string, Promise<Clip | null>>()
  private cueTimer?: number
  private releaseTrack?: () => void
  private activeTrack?: Clip
  private decoder?: OfflineAudioContext
  private rate = 1
  private volume = 1
  private objectUrl: string | null = null

  private _speaking = false
  private _paused = false

  get speaking() {
    return this._speaking
  }
  get paused() {
    return this._paused
  }

  private el(): HTMLAudioElement {
    if (!this.audio) {
      const a = new Audio()
      a.preload = 'auto'
      a.addEventListener('ended', () => this.onEnded())
      a.addEventListener('error', () => this.onError())
      // 加载新资源会把 playbackRate 重置回 defaultPlaybackRate，元数据就绪后补回来
      a.addEventListener('loadedmetadata', () => this.applyRate())
      // 挂进 DOM：游离的 audio 元素在部分移动浏览器上会被回收或行为异常
      a.hidden = true
      a.setAttribute('data-role', 'cloud-tts')
      document.body.appendChild(a)
      this.audio = a
    }
    return this.audio
  }

  private clearCues() {
    this.releaseTrack?.()
    this.releaseTrack = undefined
    this.activeTrack = undefined
    window.clearInterval(this.cueTimer)
    this.cueTimer = undefined
  }

  private onEnded() {
    if (!this._speaking || !this.objectUrl || this.audio?.currentSrc !== this.objectUrl) return
    this.clearCues()
    this._speaking = false
    const h = this.handlers
    this.handlers = null
    h?.onDone()
  }

  private clearObjectUrl() {
    if (!this.objectUrl) return
    URL.revokeObjectURL(this.objectUrl)
    this.objectUrl = null
  }

  private async fetchAudio(url: string, count: number): Promise<Clip | null> {
    const res = await fetchNarration(url)
    // Older endpoints and texts without reliable timing use single clips.
    const offsets = readOffsets(res, count)
    if (!offsets || (count > 1 && !res.ok)) return null
    const type = res.headers.get('content-type') ?? ''
    if (!res.ok || !type.startsWith('audio/')) {
      let detail = `HTTP ${res.status}`
      try {
        const data = (await res.json()) as { error?: string }
        if (data.error) detail = data.error
      } catch {
        const text = await res.text().catch(() => '')
        if (text) detail = text.slice(0, 120)
      }
      throw new Error(detail)
    }
    const source = await res.blob()
    try {
      this.decoder ??= new OfflineAudioContext(1, 1, 24000)
      return await decodeClip(this.decoder, source, offsets)
    } catch {
      // Native playback may support a format that Web Audio cannot decode.
      return count === 1 ? { blob: source, offsets } : null
    }
  }

  private clip(lines: string[], prefs: VoicePrefs): Promise<Clip | null> {
    const url = speechUrl(lines, prefs)
    const existing = this.clips.get(url)
    if (existing) {
      this.clips.delete(url)
      this.clips.set(url, existing)
      return existing
    }
    const pending = this.fetchAudio(url, lines.length)
    this.clips.set(url, pending)
    if (this.clips.size > 3) this.clips.delete(this.clips.keys().next().value!)
    void pending.catch(() => {
      if (this.clips.get(url) === pending) this.clips.delete(url)
    })
    return pending
  }

  private onError() {
    if (!this._speaking || !this.objectUrl || this.audio?.currentSrc !== this.objectUrl) return
    this.clearCues()
    this._speaking = false
    const h = this.handlers
    this.handlers = null
    const code = this.audio?.error?.code
    h?.onError?.(
      code === MediaError.MEDIA_ERR_NETWORK || code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
        ? '云端朗读服务连不上，检查网络或改用浏览器内置音色。'
        : `音频播放失败（错误码 ${code ?? '未知'}）`,
    )
  }

  /** iOS 要求首次播放发生在用户手势里，这里用一段空音频解锁 */
  prime() {
    const a = this.el()
    if (a.src) return
    // Start a valid silent clip inside the tap gesture on the same element as speech.
    const url = silentWavUrl(0.1)
    a.src = url
    void a.play().catch(() => {
      /* 解锁失败不影响后续尝试 */
    }).finally(() => URL.revokeObjectURL(url))
  }

  /** defaultPlaybackRate 一起设，否则换 src 后语速会被重置回 1 */
  private applyRate() {
    const a = this.audio
    if (!a) return
    a.defaultPlaybackRate = this.rate
    a.playbackRate = this.rate
    a.volume = this.volume
  }

  // A single native media resource owns playback. JS only observes position;
  // no timers, network requests or source changes are needed between passages.
  playChapter(track: Clip, first: number, prefs: VoicePrefs, title: string, book: string,
    onIndex: (index: number) => void, onPause: (paused: boolean) => void, handlers: SpeakHandlers) {
    const a = this.el()
    this.rate = Math.min(Math.max(prefs.rate, 0.5), 4)
    this.volume = Math.min(Math.max(prefs.volume, 0), 1)
    if (this.activeTrack === track && this.objectUrl) {
      a.currentTime = track.offsets[first]
      this.applyRate()
      this.resume()
      return
    }

    this.stop()
    const token = this.token
    this.activeTrack = track
    this._speaking = true
    this.handlers = handlers
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
    const prior = session?.type
    try {
      if (session) session.type = 'playback'
      if (navigator.mediaSession && typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({ title, artist: book })
      }
    } catch { /* Native controls remain available without optional APIs. */ }

    const update = () => {
      if (a.currentSrc !== this.objectUrl || a.seeking || a.readyState < 1) return
      // Browsers can round a seek target down to the previous sample.
      const time = a.currentTime + 0.001
      let lo = 0
      let hi = track.offsets.length
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1
        if (track.offsets[mid] <= time) lo = mid
        else hi = mid
      }
      onIndex(lo)
    }
    const sync = () => {
      if (a.currentSrc !== this.objectUrl || a.ended) return
      this._paused = a.paused
      onPause(a.paused)
      update()
    }
    a.addEventListener('play', sync)
    a.addEventListener('playing', sync)
    a.addEventListener('pause', sync)
    a.addEventListener('seeked', update)
    a.addEventListener('timeupdate', update)
    document.addEventListener('visibilitychange', update)
    this.releaseTrack = () => {
      a.removeEventListener('play', sync)
      a.removeEventListener('playing', sync)
      a.removeEventListener('pause', sync)
      a.removeEventListener('seeked', update)
      a.removeEventListener('timeupdate', update)
      document.removeEventListener('visibilitychange', update)
      delete a.dataset.chapterTrack
      try {
        if (session && prior) session.type = prior
        if (navigator.mediaSession) navigator.mediaSession.metadata = null
      } catch { /* Optional media APIs. */ }
    }
    a.dataset.chapterTrack = 'true'
    a.muted = false
    this.objectUrl = URL.createObjectURL(track.blob)
    a.src = this.objectUrl
    if (first) a.currentTime = track.offsets[first]
    this.applyRate()
    void a.play().catch((err: Error) => {
      if (this.token !== token || this._paused || !this.activeTrack) return
      handlers.onError?.(err.message)
    })
  }

  updateChapterRate(rate: number) {
    if (!this.activeTrack) return false
    this.rate = rate
    this.applyRate()
    return true
  }

  speak(text: string, prefs: VoicePrefs, handlers: SpeakHandlers) {
    this.speakPassage([sanitizeForSpeech(text)], 0, prefs, handlers)
  }

  speakPassage(lines: string[], first: number, prefs: VoicePrefs, handlers: SpeakHandlers) {
    if (!lines[first]) {
      handlers.onDone()
      return
    }
    const token = ++this.token
    const a = this.el()
    this.clearCues()
    if (this.objectUrl) a.pause()
    this.handlers = handlers
    this._speaking = true
    this._paused = false
    this.rate = Math.min(Math.max(prefs.rate, 0.5), 4)
    this.volume = Math.min(Math.max(prefs.volume, 0), 1)
    a.muted = false
    this.applyRate()
    this.clearObjectUrl()
    void this.clip(lines, prefs)
      .catch(error => {
        // Retry the current sentence alone if the passage cannot be fetched.
        if (lines.length > 1) return null
        throw error
      })
      .then(async (passage) => {
        if (token !== this.token) return
        const clip = passage ?? await this.clip([lines[first]], prefs)
        if (token !== this.token || !clip) return
        if (!passage && first + 1 < lines.length) this.prefetch([lines[first + 1]], prefs)
        const { blob, offsets } = clip
        if (offsets.length > 1) {
          let cue = first
          this.handlers = { ...handlers, onDone: () => handlers.onDone(lines.length - first) }
          this.cueTimer = window.setInterval(() => {
            if (a.paused || a.seeking || a.currentSrc !== this.objectUrl) return
            while (cue + 1 < offsets.length && a.currentTime >= offsets[cue + 1]) {
              cue++
              handlers.onSentence?.(cue - first)
            }
          }, 50)
        }
        this.objectUrl = URL.createObjectURL(blob)
        a.src = this.objectUrl
        if (passage && first) a.currentTime = offsets[first]
        this.applyRate()
        if (!this._paused) return a.play()
      })
      .catch((err: DOMException | Error) => {
        if (token !== this.token || (this._paused && err.name === 'AbortError')) return
        this.clearCues()
        this._speaking = false
        this.handlers = null
        handlers.onError?.(
          err.name === 'NotAllowedError'
            ? '浏览器拦截了自动播放，请再点一次播放按钮。'
            : `云端朗读失败：${err.message}`,
        )
      })
  }

  /** 提前把下一句拉进浏览器缓存，换句时不卡顿 */
  prefetch(lines: string[], prefs: VoicePrefs) {
    if (lines[0]) void this.clip(lines, prefs)
  }

  pause() {
    if (!this._speaking) return
    this._paused = true
    this.audio?.pause()
  }

  resume() {
    if (!this._speaking) return
    this._paused = false
    if (!this.objectUrl) return
    void this.audio?.play().catch(() => {
      /* 交给 error 事件处理 */
    })
  }

  stop() {
    this.clearCues()
    this.clips.clear()
    this.token++
    this._speaking = false
    this._paused = false
    this.handlers = null
    const a = this.audio
    if (!a) return
    a.pause()
    this.clearObjectUrl()
    // 不清空 src：清空会触发 error 事件，也会丢掉 iOS 的播放解锁
    try {
      a.currentTime = 0
    } catch {
      /* 尚未加载时忽略 */
    }
  }
}

export interface CloudVoice {
  name: string
  locale: string
  lang: 'zh' | 'en'
  gender: string
  label: string
  tags: string[]
}

export async function fetchCloudVoices(apiBase: string): Promise<CloudVoice[]> {
  const base = (apiBase || '').replace(/\/+$/, '')
  const res = await fetch(`${base}/api/voices`)
  if (!res.ok) throw new Error(`获取音色列表失败：HTTP ${res.status}`)
  const data = (await res.json()) as { voices: CloudVoice[] }
  return data.voices ?? []
}
