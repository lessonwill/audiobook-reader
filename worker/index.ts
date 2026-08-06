/**
 * Cloudflare Worker：给前端提供微软神经音色的合成接口。
 *
 * 静态资源由 assets 绑定直接命中，不会进到这里；只有 /api/* 会走 Worker。
 * 出站访问微软由 Cloudflare 边缘发起，不受访问者所在网络的影响。
 */
import { splitLangRuns } from '../src/lib/segment'
import {
  buildWssUrl,
  generateSecMsGec,
  synthesize,
  voiceListUrl,
  WSS_HEADERS,
  type BinaryData,
  type Socket,
  type SynthRun,
} from './edge-tts'

interface Env {
  ASSETS: { fetch: (req: Request) => Promise<Response> }
}

/** 合成后的音频按内容缓存，同一句重听、多人读同一本书都不必再合成 */
const AUDIO_CACHE_SECONDS = 60 * 60 * 24 * 30
const VOICE_CACHE_SECONDS = 60 * 60 * 24

/** 单句上限，防止接口被拿去合成长文本 */
const MAX_TEXT = 400
const ALLOWED_VOICE = /^[a-z]{2}-[A-Za-z-]+Neural$/

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

function bad(message: string, status = 400): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  })
}

/* ----------------------------------------------------- Worker 侧 WebSocket */

async function connect(): Promise<Socket> {
  const url = (await buildWssUrl()).replace(/^wss:/, 'https:')
  const res = await fetch(url, {
    headers: { ...WSS_HEADERS, Upgrade: 'websocket' },
  })
  const ws = res.webSocket
  if (!ws) throw new Error(`建立语音连接失败：HTTP ${res.status}`)
  ws.accept()

  return {
    send: (d) => ws.send(d),
    close: () => {
      try {
        ws.close()
      } catch {
        /* 忽略 */
      }
    },
    onMessage: (cb) =>
      ws.addEventListener('message', (e: MessageEvent) =>
        cb(e.data as string | BinaryData),
      ),
    onClose: (cb) => ws.addEventListener('close', () => cb()),
    onError: (cb) => ws.addEventListener('error', (e) => cb(e)),
  }
}

/* ----------------------------------------------------------------- /api/tts */

async function handleTts(req: Request, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url)
  const text = (url.searchParams.get('text') ?? '').trim()
  const zh = url.searchParams.get('zh') ?? 'zh-CN-XiaoxiaoNeural'
  const en = url.searchParams.get('en') ?? 'en-US-AriaNeural'

  if (!text) return bad('缺少 text 参数')
  if (text.length > MAX_TEXT) return bad(`文本过长（上限 ${MAX_TEXT} 字）`)
  if (!ALLOWED_VOICE.test(zh) || !ALLOWED_VOICE.test(en)) return bad('音色名不合法')

  // 语速在前端用 playbackRate 实现，这里恒定 1.0，
  // 这样同一句无论用什么语速都共用一份缓存
  const cacheKey = new Request(
    `https://tts-cache.internal/v1?${new URLSearchParams({ text, zh, en })}`,
  )
  const cache = caches.default
  const hit = await cache.match(cacheKey)
  if (hit) {
    const res = new Response(hit.body, hit)
    res.headers.set('X-Cache', 'HIT')
    return res
  }

  // 中英混排按语种切段，各用各的音色，共用一条连接
  const runs: SynthRun[] = splitLangRuns(text).map((r) => ({
    text: r.text,
    voice: r.lang === 'zh' ? zh : en,
  }))
  if (!runs.length) return bad('没有可朗读的内容')

  let audio: Uint8Array
  try {
    audio = await synthesize(await connect(), runs, { rate: 1, pitch: 1, volume: 1 })
  } catch (e) {
    return bad(`语音合成失败：${(e as Error).message}`, 502)
  }

  const res = new Response(audio, {
    headers: {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(audio.length),
      'Cache-Control': `public, max-age=${AUDIO_CACHE_SECONDS}, immutable`,
      'X-Cache': 'MISS',
      ...CORS,
    },
  })
  ctx.waitUntil(cache.put(cacheKey, res.clone()))
  return res
}

/* -------------------------------------------------------------- /api/voices */

interface MsVoice {
  ShortName: string
  Locale: string
  Gender: string
  FriendlyName: string
  VoiceTag?: { ContentCategories?: string[]; VoicePersonalities?: string[] }
}

async function handleVoices(ctx: ExecutionContext): Promise<Response> {
  const cacheKey = new Request('https://tts-cache.internal/voices/v1')
  const cache = caches.default
  const hit = await cache.match(cacheKey)
  if (hit) return hit

  const upstream = await fetch(voiceListUrl(), {
    headers: {
      ...WSS_HEADERS,
      'Sec-MS-GEC': await generateSecMsGec(),
      'Sec-MS-GEC-Version': '1-143.0.3650.75',
    },
  })
  if (!upstream.ok) return bad(`拉取音色列表失败：HTTP ${upstream.status}`, 502)

  const all = (await upstream.json()) as MsVoice[]
  const voices = all
    .filter((v) => v.Locale.startsWith('zh-') || v.Locale.startsWith('en-'))
    .map((v) => ({
      name: v.ShortName,
      locale: v.Locale,
      lang: v.Locale.startsWith('zh-') ? 'zh' : 'en',
      gender: v.Gender === 'Female' ? '女' : '男',
      label: v.ShortName.split('-').slice(2).join('-').replace(/Neural$/, ''),
      tags: v.VoiceTag?.VoicePersonalities ?? [],
    }))

  const res = new Response(JSON.stringify({ voices }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${VOICE_CACHE_SECONDS}`,
      ...CORS,
    },
  })
  ctx.waitUntil(cache.put(cacheKey, res.clone()))
  return res
}

/* ------------------------------------------------------------------- 入口 */

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url)

    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: CORS })
    }
    if (url.pathname === '/api/tts') {
      if (req.method !== 'GET') return bad('只支持 GET', 405)
      return handleTts(req, ctx)
    }
    if (url.pathname === '/api/voices') return handleVoices(ctx)
    if (url.pathname.startsWith('/api/')) return bad('接口不存在', 404)

    // 其余交给静态资源（正常情况下 assets 已经先命中，这里是兜底）
    return env.ASSETS.fetch(req)
  },
}
