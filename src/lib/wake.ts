import { pcmWav } from './wav'

/**
 * 朗读期间的“保活”：
 * 1. Wake Lock 防止手机息屏打断 speechSynthesis；
 * 2. 循环播放一段静音音轨，让浏览器认为页面正在出声，
 *    切到后台时不至于立刻冻结定时器（Chrome/Safari 都吃这一套）。
 * 两者都是尽力而为，失败不影响朗读本身。
 */

export function silentWavUrl(seconds = 1): string {
  const sampleRate = 8000
  const buf = pcmWav(sampleRate, sampleRate * seconds * 2)
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }))
}

export class WakeKeeper {
  private audio: HTMLAudioElement | null = null
  private url: string | null = null
  private lock: WakeLockSentinel | null = null
  private active = false

  async start(useSilentTrack: boolean) {
    if (this.active) return
    this.active = true
    if (useSilentTrack) await this.startSilentTrack()
    if (!this.active) return
    await this.refresh()
  }

  private async startSilentTrack() {
    try {
      if (!this.audio) {
        this.url = silentWavUrl()
        this.audio = new Audio(this.url)
        this.audio.loop = true
        this.audio.volume = 0.001
      }
      await this.audio.play()
    } catch {
      /* 没有用户手势或被策略拒绝，忽略 */
    }
  }

  async stop() {
    this.active = false
    try {
      this.audio?.pause()
    } catch {
      /* 忽略 */
    }
    const lock = this.lock
    this.lock = null
    try {
      await lock?.release()
    } catch {
      /* 忽略 */
    }
  }

  /** 页面重新可见时补回 Wake Lock（系统会在切后台时自动释放） */
  async refresh() {
    if (this.active && !this.lock && document.visibilityState === 'visible') {
      try {
        this.lock = (await navigator.wakeLock?.request('screen')) ?? null
      } catch {
        /* 忽略 */
      }
    }
  }

  dispose() {
    void this.stop()
    if (this.url) URL.revokeObjectURL(this.url)
    this.url = null
    this.audio = null
  }
}
