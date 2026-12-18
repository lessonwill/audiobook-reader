import { pcmWav } from './wav'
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
  private narration = new Map<string, Promise<Blob>>()
  private prefetched = new Set<string>()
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

  private url(text: string, prefs: VoicePrefs): string {
    const base = (prefs.apiBase || '').replace(/\/+$/, '')
    const zh = prefs.cloudZhVoice || 'zh-CN-XiaoxiaoNeural'
    const q = new URLSearchParams({
      text: sanitizeForSpeech(text),
      zh,
      en: prefs.singleVoiceMixed ? zh : prefs.cloudEnVoice || 'en-US-AriaNeural',
    })
    return `${base}/api/tts?${q}`
  }

  private onEnded() {
    if (!this._speaking || !this.objectUrl || this.audio?.currentSrc !== this.objectUrl) return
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

  private requestAudio(text: string, prefs: VoicePrefs): Promise<Blob> {
    if (prefs.engine !== 'openai') return this.fetchAudio(this.url(text, prefs))
    const body = JSON.stringify({ text, voice: prefs.openaiVoice, quality: prefs.openaiQuality })
    const pending = this.narration.get(body)
    if (pending) return pending
    const audio = this.fetchAudio('/api/openai/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    this.narration.set(body, audio)
    // Share prefetch and playback, retaining only a few recent clips.
    if (this.narration.size > 3) this.narration.delete(this.narration.keys().next().value!)
    void audio.catch(() => {
      if (this.narration.get(body) === audio) this.narration.delete(body)
    })
    return audio
  }

  private async fetchAudio(url: string, init?: RequestInit): Promise<Blob> {
    const res = await fetch(url, init)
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
    if (type === 'audio/basic') {
      // Decode G.711 mu-law locally so Safari only has to play standard PCM WAV.
      const raw = new Uint8Array(await res.arrayBuffer())
      const wav = pcmWav(8000, raw.length * 2)
      const view = new DataView(wav, 44)
      for (let i = 0; i < raw.length; i++) {
        const value = raw[i] ^ 0xff
        const magnitude = (((value & 15) * 8 + 132) << ((value >> 4) & 7)) - 132
        view.setInt16(i * 2, value & 128 ? -magnitude : magnitude, true)
      }
      return new Blob([wav], { type: 'audio/wav' })
    }
    return res.blob()
  }

  private onError() {
    if (!this._speaking || !this.objectUrl || this.audio?.currentSrc !== this.objectUrl) return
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

  speak(text: string, prefs: VoicePrefs, handlers: SpeakHandlers) {
    text = sanitizeForSpeech(text)
    if (!text) {
      handlers.onDone()
      return
    }
    const token = ++this.token
    const a = this.el()
    this.handlers = handlers
    this._speaking = true
    this._paused = false
    this.rate = Math.min(Math.max(prefs.rate, 0.5), 4)
    this.volume = Math.min(Math.max(prefs.volume, 0), 1)
    a.muted = false
    this.applyRate()
    this.clearObjectUrl()
    void this.requestAudio(text, prefs)
      .then((blob) => {
        if (token !== this.token) return
        this.objectUrl = URL.createObjectURL(blob)
        a.src = this.objectUrl
        this.applyRate()
        if (!this._paused) return a.play()
      })
      .catch((err: DOMException | Error) => {
        if (token !== this.token) return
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
  prefetch(text: string, prefs: VoicePrefs) {
    if (prefs.engine === 'openai') {
      const clean = sanitizeForSpeech(text)
      if (clean) void this.requestAudio(clean, prefs).catch(() => {})
      return
    }
    const url = this.url(text, prefs)
    if (this.prefetched.has(url)) return
    // 只留最近若干条，避免长时间朗读把集合撑大
    if (this.prefetched.size > 40) this.prefetched.clear()
    this.prefetched.add(url)
    void fetch(url).catch(() => {
      this.prefetched.delete(url)
    })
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
    this.narration.clear()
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
