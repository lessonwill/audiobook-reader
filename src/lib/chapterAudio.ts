import { sha256Hex } from './hash'
import { createChapterRequests, readOffsets, speechUrl } from './narration'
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
  const groups = createChapterRequests(chapter, settings)
  const total = groups.reduce((sum, lines) => sum + lines.length, 0)
  let done = 0
  progress(done, total)

  async function prepare(lines: string[]): Promise<void> {
    // Only one speculative download at a time. Playback and its immediate
    // lookahead always get the next available network slot.
    while (!signal.aborted && [...pending.values()].some(t => t.foreground)) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    if (signal.aborted) return
    const { response, stored } = await request(speechUrl(lines, settings), signal)
    if (signal.aborted) return
    if ((response.status === 409 || response.status === 400) && lines.length > 1) {
      for (const line of lines) await prepare([line])
      return
    }
    if (!response.ok || !stored) throw new Error('Unable to cache chapter')
    done += lines.length
    progress(done, total)
  }

  for (const lines of groups) {
    if (signal.aborted) break
    await prepare(lines)
  }
}
