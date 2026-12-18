import type { Settings } from './types'
import { detectLang, sanitizeForSpeech, splitLangRuns, type Lang, type LangRun } from './segment'

export interface VoicePrefs {
  engine: Settings['engine']
  openaiVoice: Settings['openaiVoice']
  openaiQuality: Settings['openaiQuality']
  rate: number
  volume: number
  pitch: number
  /** 浏览器内置音色 */
  zhVoiceURI: string
  enVoiceURI: string
  /** 云端音色（微软神经音色的 ShortName） */
  cloudZhVoice: string
  cloudEnVoice: string
  /** 中英混排时是否统一用主音色，避免一句话内来回换声音 */
  singleVoiceMixed: boolean
  /** 云端接口地址，空 = 与页面同源 */
  apiBase: string
}

export interface SpeakHandlers {
  onDone: () => void
  onError?: (message: string) => void
}

/** 浏览器内置引擎和云端引擎共用的接口，播放器只认这个 */
export interface SpeechEngine {
  readonly speaking: boolean
  readonly paused: boolean
  prime(): void
  speak(text: string, prefs: VoicePrefs, handlers: SpeakHandlers): void
  pause(): void
  resume(): void
  stop(): void
  /** 可选：提前准备下一句 */
  prefetch?(text: string, prefs: VoicePrefs): void
}

export function ttsSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
}

/* --------------------------------------------------------------- 音色列表 */

let voiceCache: SpeechSynthesisVoice[] = []

export function getVoices(): SpeechSynthesisVoice[] {
  if (!ttsSupported()) return []
  const v = speechSynthesis.getVoices()
  if (v.length) voiceCache = v
  return voiceCache
}

/** 音色是异步加载的，Chrome 首帧一般拿不到，需要监听 voiceschanged */
export function onVoicesReady(cb: (voices: SpeechSynthesisVoice[]) => void): () => void {
  if (!ttsSupported()) return () => {}
  const fire = () => cb(getVoices())
  fire()
  speechSynthesis.addEventListener('voiceschanged', fire)
  // 部分浏览器不触发事件，轮询兜底
  let tries = 0
  const timer = window.setInterval(() => {
    tries++
    if (getVoices().length || tries > 20) {
      window.clearInterval(timer)
      fire()
    }
  }, 250)
  return () => {
    speechSynthesis.removeEventListener('voiceschanged', fire)
    window.clearInterval(timer)
  }
}

export function voicesFor(lang: Lang): SpeechSynthesisVoice[] {
  const prefix = lang === 'zh' ? 'zh' : 'en'
  return getVoices().filter((v) => v.lang.toLowerCase().startsWith(prefix))
}

function pickVoice(lang: Lang, prefs: VoicePrefs): SpeechSynthesisVoice | null {
  const wanted = lang === 'zh' ? prefs.zhVoiceURI : prefs.enVoiceURI
  const voices = getVoices()
  if (wanted) {
    const exact = voices.find((v) => v.voiceURI === wanted)
    if (exact) return exact
  }
  const candidates = voicesFor(lang)
  if (!candidates.length) return null
  // 本地音色延迟低、离线可用，优先
  return candidates.find((v) => v.localService) ?? candidates[0]
}

/* --------------------------------------------------------------- 朗读引擎 */

/**
 * 一次朗读一句。句内如果中英混排，会按语种切成多段依次朗读，
 * 但对外仍是“一句”，保证高亮/进度是句粒度。
 */
export class Speaker implements SpeechEngine {
  private runs: LangRun[] = []
  private runIndex = 0
  private handlers: SpeakHandlers | null = null
  private token = 0
  private watchdog: number | null = null
  private keepAlive: number | null = null
  private primed = false

  private _speaking = false
  private _paused = false

  get speaking() {
    return this._speaking
  }
  get paused() {
    return this._paused
  }

  /** iOS/Safari 要求首次朗读发生在用户手势里，用一个静音短语解锁 */
  prime() {
    if (this.primed || !ttsSupported()) return
    this.primed = true
    try {
      const u = new SpeechSynthesisUtterance(' ')
      u.volume = 0
      speechSynthesis.speak(u)
    } catch {
      /* 解锁失败不影响后续尝试 */
    }
  }

  speak(sentence: string, prefs: VoicePrefs, handlers: SpeakHandlers) {
    if (!ttsSupported()) {
      handlers.onError?.('当前浏览器不支持语音合成')
      return
    }
    this.cancelInternal()
    const clean = sanitizeForSpeech(sentence)
    const runs = prefs.singleVoiceMixed
      ? [{ text: clean, lang: /[㐀-䶿一-鿿豈-﫿぀-ヿ]/.test(clean) ? 'zh' : detectLang(clean) }]
      : splitLangRuns(clean).filter((r) => /\S/.test(r.text))
    this.handlers = handlers
    this.runs = runs.length ? runs : [{ text: clean || sentence, lang: 'zh' }]
    this.runIndex = 0
    this._speaking = true
    this._paused = false
    this.startKeepAlive()
    this.speakRun(prefs, ++this.token)
  }

  private speakRun(prefs: VoicePrefs, token: number) {
    if (token !== this.token) return
    const run = this.runs[this.runIndex]
    if (!run) {
      this.finish(token)
      return
    }
    const u = new SpeechSynthesisUtterance(run.text)
    const voice = pickVoice(run.lang, prefs)
    if (voice) u.voice = voice
    u.lang = voice?.lang ?? (run.lang === 'zh' ? 'zh-CN' : 'en-US')
    u.rate = Math.min(Math.max(prefs.rate, 0.5), 3)
    u.volume = Math.min(Math.max(prefs.volume, 0), 1)
    u.pitch = Math.min(Math.max(prefs.pitch, 0), 2)

    let settled = false
    const next = () => {
      if (settled || token !== this.token) return
      settled = true
      this.clearWatchdog()
      this.runIndex++
      this.speakRun(prefs, token)
    }
    u.onend = next
    u.onerror = (e) => {
      if (settled || token !== this.token) return
      const err = (e as SpeechSynthesisErrorEvent).error
      if (err === 'interrupted' || err === 'canceled') {
        settled = true
        return // 是我们自己 cancel 的，交给新的朗读流程
      }
      settled = true
      this.clearWatchdog()
      this.stop()
      this.handlers?.onError?.(`语音合成失败：${err ?? 'unknown'}`)
    }

    // Chrome 偶发 onend 不触发，按预估时长兜底推进，否则会永久卡住
    const estimate = (run.text.length / (3.2 * u.rate)) * 1000 + 4000
    this.watchdog = window.setTimeout(() => {
      if (this._paused) return
      next()
    }, Math.max(estimate, 5000))

    try {
      speechSynthesis.speak(u)
    } catch {
      next()
    }
  }

  private finish(token: number) {
    if (token !== this.token) return
    this._speaking = false
    this.stopKeepAlive()
    const h = this.handlers
    this.handlers = null
    h?.onDone()
  }

  pause() {
    if (!ttsSupported() || !this._speaking) return
    this._paused = true
    this.clearWatchdog()
    this.stopKeepAlive()
    try {
      speechSynthesis.pause()
    } catch {
      /* 忽略 */
    }
  }

  resume() {
    if (!ttsSupported() || !this._speaking) return
    this._paused = false
    this.startKeepAlive()
    try {
      speechSynthesis.resume()
    } catch {
      /* 忽略 */
    }
  }

  stop() {
    this.cancelInternal()
    this._speaking = false
    this._paused = false
    this.handlers = null
  }

  private cancelInternal() {
    this.token++
    this.clearWatchdog()
    this.stopKeepAlive()
    if (ttsSupported()) {
      try {
        speechSynthesis.cancel()
      } catch {
        /* 忽略 */
      }
    }
  }

  private clearWatchdog() {
    if (this.watchdog !== null) {
      window.clearTimeout(this.watchdog)
      this.watchdog = null
    }
  }

  /** 绕开 Chrome “连续朗读约 15 秒后静默中断”的老问题 */
  private startKeepAlive() {
    this.stopKeepAlive()
    this.keepAlive = window.setInterval(() => {
      if (this._paused || !this._speaking) return
      try {
        speechSynthesis.resume()
      } catch {
        /* 忽略 */
      }
    }, 5000)
  }

  private stopKeepAlive() {
    if (this.keepAlive !== null) {
      window.clearInterval(this.keepAlive)
      this.keepAlive = null
    }
  }
}
