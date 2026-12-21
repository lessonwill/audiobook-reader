import { monoWav } from './wav'

export interface Clip {
  blob: Blob
  offsets: number[] // Seconds on the trimmed audio timeline.
}

export async function decodeClip(decoder: OfflineAudioContext, source: Blob, offsets: number[], forceWav = false): Promise<Clip | null> {
  const audio = await decoder.decodeAudioData(await source.arrayBuffer())
  const fallback = !forceWav && offsets.length === 1 ? { blob: source, offsets } : null
  if (audio.numberOfChannels !== 1) return fallback
  const samples = audio.getChannelData(0)
  const rate = audio.sampleRate
  const threshold = 0.001
  let start = 0
  let end = samples.length
  while (start < end && Math.abs(samples[start]) < threshold) start++
  while (end > start && Math.abs(samples[end - 1]) < threshold) end--
  if (end === start) return fallback
  start = Math.max(0, start - Math.round(rate * 0.05))
  end = Math.min(samples.length, end + Math.round(rate * 0.10))

  // Only trim quiet samples immediately before a known sentence boundary.
  // Leave 130 ms of trailing room plus the next word's own lead-in.
  const times = [0]
  let removed = 0
  let previous = start
  for (const offset of offsets.slice(1)) {
    const cue = Math.round(offset * rate / 1000)
    if (cue <= previous || cue >= end) return null
    let quiet = cue
    while (quiet > previous && Math.abs(samples[quiet - 1]) < threshold) quiet--
    if (quiet === previous) return null
    const cut = Math.min(cue, quiet + Math.round(rate * 0.13))
    samples.copyWithin(previous - removed, previous, cut)
    removed += cue - cut
    times.push((cue - removed - start) / rate)
    previous = cue
  }
  samples.copyWithin(previous - removed, previous, end)
  end -= removed
  if (!forceWav && start === 0 && end === samples.length) return { blob: source, offsets: times }
  const wav = monoWav(rate, end - start)
  const view = new DataView(wav, 44)
  for (let i = start; i < end; i++) {
    const value = Math.round(samples[i] * 32768)
    view.setInt16((i - start) * 2, Math.max(-32768, Math.min(32767, value)), true)
  }
  return { blob: new Blob([wav], { type: 'audio/wav' }), offsets: times }
}
