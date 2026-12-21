// Allocate a mono PCM file with a 44-byte WAV header.
export function monoWav(sampleRate: number, frames: number): ArrayBuffer {
  return wavHeader(sampleRate, frames, new ArrayBuffer(44 + frames * 2))
}

export function wavHeader(sampleRate: number, frames: number, buf = new ArrayBuffer(44)): ArrayBuffer {
  const channels = 1
  const bits = 16
  const dataSize = (frames * channels * bits) / 8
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
  return buf
}
