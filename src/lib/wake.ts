/**
 * 朗读期间的“保活”：
 * 1. Wake Lock 防止手机息屏打断 speechSynthesis；
 * 2. 循环播放一段静音音轨，让浏览器认为页面正在出声，
 *    切到后台时不至于立刻冻结定时器（Chrome/Safari 都吃这一套）。
 * 两者都是尽力而为，失败不影响朗读本身。
 */

function silentWavUrl(seconds = 1): string {
  const sampleRate = 8000
  const channels = 1
  const bits = 16
  const frames = sampleRate * seconds
  const dataSize = (frames * channels * bits) / 8
  const buf = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buf)
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  str(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, (sampleRate * channels * bits) / 8, true)
  view.setUint16(32, (channels * bits) / 8, true)
  view.setUint16(34, bits, true)
  str(36, 'data')
  view.setUint32(40, dataSize, true)
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }))
}

export class WakeKeeper {
  private audio: HTMLAudioElement | null = null
  private url: string | null = null
  private lock: WakeLockSentinel | null = null
  private active = false

  async start() {
    if (this.active) return
    this.active = true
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
    try {
      this.lock = (await navigator.wakeLock?.request('screen')) ?? null
      this.lock?.addEventListener('release', () => {
        this.lock = null
      })
    } catch {
      /* 不支持或被拒绝 */
    }
  }

  async stop() {
    this.active = false
    try {
      this.audio?.pause()
    } catch {
      /* 忽略 */
    }
    try {
      await this.lock?.release()
    } catch {
      /* 忽略 */
    }
    this.lock = null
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
