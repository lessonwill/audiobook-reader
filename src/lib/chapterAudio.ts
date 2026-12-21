import { decodeClip, type Clip as AudioClip } from './audioClip'
import { wavHeader } from './wav'
import { sha256Hex } from './hash'
import { planChapter, canGroup, readOffsets, speechUrl } from './narration'
import type { Chapter, Settings } from './types'

const CACHE_NAME = 'reader-speech-v1'
const MAX_BYTES = 64 * 1024 * 1024
const MAX_ENTRIES = 1500
const TTL = 30 * 24 * 60 * 60 * 1000

interface Clip {
  response: Response
  stored: boolean
}

interface Transfer {
  result: Promise<Clip>
  controller: AbortController
  foreground: boolean
}

const pending = new Map<string, Transfer>()
let writes = Promise.resolve()

// Keep chapter text out of persistent cache keys. The URL identifies the
// endpoint, voices, normalized text and exact passage boundaries.
async function cacheKey(url: string) {
  const digest = await sha256Hex(new Blob([url]))
  return new URL('/.reader-audio/' + digest, location.origin).href
}

async function store(cache: Cache, key: string, response: Response, size: number) {
  // Cache.keys returns insertion order. Request metadata avoids reading every MP3.
  const keys = await cache.keys()
  let total = size
  let count = 1
  for (const entry of [...keys].reverse()) {
    const bytes = Number(entry.headers.get('X-Clip-Bytes'))
    if (
      total + bytes > MAX_BYTES ||
      count >= MAX_ENTRIES ||
      Number(entry.headers.get('X-Clip-Expiry')) <= Date.now()
    ) {
      await cache.delete(entry)
    } else {
      total += bytes
      count++
    }
  }
  await cache.put(new Request(key, {
    headers: {
      'X-Clip-Bytes': String(size),
      'X-Clip-Expiry': response.headers.get('X-Clip-Expiry')!,
    },
  }), response.clone())
}

async function load(url: string, signal: AbortSignal): Promise<Clip> {
  const key = await cacheKey(url).catch(() => null)
  const cache = await Promise.resolve().then(() => caches.open(CACHE_NAME)).catch(() => null)
  if (key && cache) {
    const hit = await cache.match(key).catch(() => null)
    if (hit && Number(hit.headers.get('X-Clip-Expiry')) > Date.now()) {
      return { response: hit, stored: true }
    }
  }
  const result = await fetch(url, { signal })
  const type = result.headers.get('Content-Type') ?? ''
  if (!result.ok || !type.startsWith('audio/')) {
    return { response: result, stored: false }
  }
  const count = new URL(url).searchParams.get('lengths')?.split(',').length ?? 1
  const offsets = readOffsets(result, count)
  const audio = await result.blob()
  if (!audio.size) throw new Error('Empty speech response')
  // Remember a missing alignment briefly so that playback uses the prepared
  // individual sentences instead of synthesizing the same passage twice.
  const expiry = Date.now() + (offsets ? TTL : 3600000)
  const headers = new Headers({ 'X-Clip-Expiry': String(expiry) })
  if (offsets) {
    headers.set('Content-Type', type)
    headers.set('X-Sentence-Offsets', JSON.stringify(offsets))
  }
  const response = offsets ? new Response(audio, { headers }) : new Response(null, { headers, status: 409 })
  if (key && cache && audio.size <= MAX_BYTES) {
    try {
      const save = writes.then(() => store(cache, key, response, offsets ? audio.size : 0))
      writes = save.catch(() => {})
      await save
      return { response, stored: true }
    } catch {
      // Quota or private browsing restrictions must not interrupt live playback.
    }
  }
  return { response, stored: false }
}

function request(input: string, background?: AbortSignal): Promise<Clip> {
  const url = new URL(input, location.href).href
  const existing = pending.get(url)
  if (existing && !existing.controller.signal.aborted) {
    if (!background) existing.foreground = true
    return existing.result
  }
  const controller = new AbortController()
  const transfer: Transfer = {
    controller,
    foreground: !background,
    result: load(url, controller.signal).finally(() => {
      background?.removeEventListener('abort', cancel)
      if (pending.get(url) === transfer) pending.delete(url)
    }),
  }
  // An in-flight prefetch adopted by the player belongs to playback now.
  function cancel() {
    if (!transfer.foreground) controller.abort()
  }
  background?.addEventListener('abort', cancel, { once: true })
  pending.set(url, transfer)
  return transfer.result
}

export async function fetchNarration(url: string): Promise<Response> {
  return (await request(url)).response.clone()
}

export async function prepareChapter(
  chapter: Chapter,
  settings: Settings,
  signal: AbortSignal,
  progress: (done: number, total: number) => void,
) {
  const groups = planChapter(chapter, canGroup(settings)).filter(p => p.sentences[0])
  const total = groups.reduce((sum, p) => sum + p.sentences.length, 0)
  const track = new ChapterTrack(settings.sentenceGap)
  let done = 0
  progress(done, total)

  async function prepare(lines: string[], start: number): Promise<void> {
    // Only one speculative download at a time. Playback and its immediate
    // lookahead always get the next available network slot.
    while (!signal.aborted && [...pending.values()].some(t => t.foreground)) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    if (signal.aborted) return
    const { response, stored } = await request(speechUrl(lines, settings), signal)
    if (signal.aborted) return
    const missingTiming = response.status === 409 || response.status === 400
    if (!missingTiming && (!response.ok || !stored)) throw new Error('Unable to cache chapter')
    const ready = response.ok && await track.append(response, lines.length, start)
    if (!ready) {
      if (lines.length === 1) throw new Error('Unable to cache sentence')
      for (const [i, line] of lines.entries()) await prepare([line], start + i)
      return
    }
    done += lines.length
    progress(done, total)
  }

  for (const group of groups) {
    if (signal.aborted) return null
    await prepare(group.sentences, group.start)
  }
  return signal.aborted ? null : track.finish()
}

// Decode one passage at a time. Compose Blob slices instead of allocating a
// second chapter-sized buffer. Only the original MP3s enter persistent storage.
class ChapterTrack {
  private decoder?: OfflineAudioContext
  private parts: Blob[] = []
  private offsets: number[] = []
  private frames = 0
  private failed = false
  private gap: Blob

  constructor(gapMs: number) {
    this.gap = new Blob([new ArrayBuffer(Math.round(gapMs * 24) * 2)])
  }

  async append(response: Response, count: number, start: number) {
    if (this.failed) return true
    try {
      this.decoder ??= new OfflineAudioContext(1, 1, 24000)
      const offsets = readOffsets(response, count)
      if (!offsets) throw new Error('Missing sentence timings')
      const clip = await decodeClip(this.decoder, await response.clone().blob(), offsets, true)
      if (!clip) {
        if (count > 1) return false
        throw new Error('Empty clip')
      }
      if (this.frames && this.gap.size) {
        this.parts.push(this.gap)
        this.frames += this.gap.size / 2
      }
      const base = this.frames / 24000
      while (this.offsets.length < start) this.offsets.push(base)
      for (const time of clip.offsets) this.offsets.push(base + time)
      const pcm = clip.blob.slice(44)
      this.parts.push(pcm)
      this.frames += pcm.size / 2
    } catch {
      // A decoder failure must leave the existing passage cache usable.
      this.failed = true
      this.parts = []
    }
    return true
  }

  finish(): AudioClip | null {
    if (this.failed || !this.frames || this.frames * 2 > 0xffffffff - 36) return null
    const blob = new Blob([wavHeader(24000, this.frames), ...this.parts], { type: 'audio/wav' })
    return { blob, offsets: this.offsets }
  }
}
