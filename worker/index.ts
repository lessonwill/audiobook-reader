/**
 * Cloudflare Worker：给前端提供微软神经音色的合成接口。
 *
 * 静态资源由 assets 绑定直接命中，不会进到这里；只有 /api/* 会走 Worker。
 * 出站访问微软由 Cloudflare 边缘发起，不受访问者所在网络的影响。
 */
import { accountId, emailAddress, emailRegistration, userKey, type RegistrationEnv } from './emailRegistration'
import type { AuthStatus, SyncPayload } from '../src/lib/cloudTypes'
import { sanitizeForSpeech, splitLangRuns } from '../src/lib/segment'
import {
  clearCookie,
  credentialDigest,
  randomHex,
  readCookie,
  sessionCookie,
  sessionExpiry,
  signSession,
  SESSION_COOKIE,
  verifySession,
} from './auth'
import {
  KEY,
  MAX_BOOK_BYTES,
  markUploaded,
  readJson,
  sync,
  validHash,
  writeJson,
  type StoredUser,
} from './store'
import {
  buildWssUrl,
  generateSecMsGec,
  SEC_MS_GEC_VERSION,
  synthesize,
  voiceListUrl,
  WSS_HEADERS,
  type BinaryData,
  type Boundary,
  type Socket,
  type SynthRun,
} from './edge-tts'

interface Env extends RegistrationEnv {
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

// Ignore punctuation that the service may omit, but never guess where a
// sentence starts if a word straddles a split or the spoken text diverges.
const spoken = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

function sentenceOffsets(text: string, sizes: number[], marks: Boundary[]): number[] | null {
  let cursor = 0
  const sentences = sizes.map((size) => {
    const part = text.slice(cursor, cursor + size)
    cursor += size
    return spoken(part)
  })
  if (sentences.some((s) => !s)) return null

  for (const type of ['WordBoundary', 'SentenceBoundary']) {
    const starts = new Map<number, number>()
    let transcript = ''
    for (const mark of marks) {
      if (mark.type !== type) continue
      const word = spoken(mark.text)
      if (!word) continue
      starts.set(transcript.length, mark.startMs)
      transcript += word
    }
    if (transcript !== sentences.join('')) continue

    let pos = 0
    const offsets = sentences.map((sentence) => {
      const start = starts.get(pos)
      pos += sentence.length
      return start ?? -1
    })
    if (offsets.every((n, i) => i ? n > offsets[i - 1] : n >= 0)) return offsets
  }
  return null
}

async function handleTts(req: Request, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url)
  const text = sanitizeForSpeech(url.searchParams.get('text') ?? '')
  const zh = url.searchParams.get('zh') ?? 'zh-CN-XiaoxiaoNeural'
  const en = url.searchParams.get('en') ?? 'en-US-AriaNeural'

  if (!text) return bad('缺少 text 参数')
  if (text.length > MAX_TEXT) return bad(`文本过长（上限 ${MAX_TEXT} 字）`)
  if (!ALLOWED_VOICE.test(zh) || !ALLOWED_VOICE.test(en)) return bad('音色名不合法')

  const lengths = url.searchParams.get('lengths')
  const sizes = lengths?.split(',').map(Number)
  if (lengths !== null && (
    !/^[1-9]\d{0,2}(?:,[1-9]\d{0,2}){1,15}$/.test(lengths) ||
    text.length > 300 || sizes?.reduce((sum, n) => sum + n, 0) !== text.length
  )) return bad('Invalid sentence lengths')

  // 语速在前端用 playbackRate 实现，这里恒定 1.0，
  // 这样同一句无论用什么语速都共用一份缓存
  const params = new URLSearchParams({ text, zh, en })
  if (lengths) params.set('lengths', lengths)
  const cacheKey = new Request(`https://tts-cache.internal/v1?${params}`)
  const cache = caches.default
  const hit = await cache.match(cacheKey)
  if (hit) {
    const res = new Response(hit.body, hit)
    res.headers.set('X-Cache', 'HIT')
    return res
  }

  // 中英混排默认可让前端把 en 也设成中文音色，从而整句用同一个声音。
  const runs: SynthRun[] =
    zh === en
      ? [{ text, voice: zh }]
      : splitLangRuns(text).map((r) => ({
          text: r.text,
          voice: r.lang === 'zh' ? zh : en,
        }))
  if (!runs.length) return bad('没有可朗读的内容')

  // Each voice turn has an independent clock. Only publish single-turn timings.
  const boundaries: Boundary[] | undefined = sizes && runs.length === 1 ? [] : undefined
  let audio: Uint8Array
  try {
    audio = await synthesize(await connect(), runs, {
      rate: 1, pitch: 1, volume: 1, boundaries, timeoutMs: sizes ? 60000 : undefined,
    })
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
  if (sizes) {
    const offsets = boundaries && sentenceOffsets(text, sizes, boundaries)
    // At 48 kbit/s there are six audio bytes per millisecond.
    if (!offsets || offsets[offsets.length - 1] >= audio.length / 6) {
      res.headers.set('Cache-Control', 'no-store')
      return res
    }
    res.headers.set('X-Sentence-Offsets', JSON.stringify(offsets))
    res.headers.set('Access-Control-Expose-Headers', 'X-Sentence-Offsets')
  }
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
      'Sec-MS-GEC-Version': SEC_MS_GEC_VERSION,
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

/* ------------------------------------------------------------ 账号与同步 */

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extra },
  })
}

/** 登录失败时拖一下，给暴力破解加成本（等待不计入 CPU 时间） */
const slowDown = () => new Promise((r) => setTimeout(r, 600))

/**
 * 配置缺失要给出能直接照做的提示。
 * 没有它时空密钥会让 HMAC importKey 抛异常，表现为一个看不出所以然的 500。
 */
function configError(env: Env): Response | null {
  if (!env.AUTH_SECRET) {
    return json(
      {
        error:
          '服务端没有配置 AUTH_SECRET。请在 Cloudflare 控制台 Workers & Pages → ' +
          'audiobook-reader → Settings → Variables and Secrets 添加一个类型为 Secret ' +
          '（加密）的变量 AUTH_SECRET。注意必须是 Secret，明文 Variable 会在下次部署时被覆盖掉。',
      },
      500,
    )
  }
  if (!env.BUCKET) {
    return json({ error: '服务端没有绑定 R2 桶（BUCKET）' }, 500)
  }
  return null
}

/** 意料之外的异常也要带上原因，否则线上只能看到一个 500 */
async function guarded(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn()
  } catch (e) {
    return json({ error: `服务端出错：${(e as Error).message}` }, 500)
  }
}

const VALID_USERNAME = /^[A-Za-z0-9_.@-]{2,64}$/
/** 客户端 PBKDF2 的输出，64 位十六进制 */
const VALID_DK = /^[0-9a-f]{64}$/

async function currentUser(req: Request, env: Env) {
  const payload = await verifySession(readCookie(req, SESSION_COOKIE), env.AUTH_SECRET)
  if (!payload?.user) return null
  if (payload.scope === undefined) return { name: payload.user, prefix: '' }
  if (!validHash(payload.scope)) return null
  return { name: payload.user, prefix: `libraries/${payload.scope}/` }
}

async function handleAuth(req: Request, env: Env, path: string): Promise<Response> {
  async function signedIn(user: string, scope?: string) {
    const token = await signSession({ user, scope, exp: sessionExpiry() }, env.AUTH_SECRET)
    return json({ user }, 200, { 'Set-Cookie': sessionCookie(token) })
  }

  if (path === '/api/auth/email/code' || path === '/api/auth/email/register') {
    return emailRegistration(req, env, path, signedIn)
  }

  if (path === '/api/auth/status') {
    const stored = await readJson<StoredUser>(env.BUCKET, KEY.user)
    const status: AuthStatus = {
      registered: !!stored,
      user: (await currentUser(req, env))?.name ?? null,
    }
    return json({ ...status, emailRegistration: !!env.REGISTRATION_MAILER }, 200, { 'Cache-Control': 'no-store' })
  }

  if (path === '/api/auth/logout') {
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() })
  }

  if (path !== '/api/auth/register' && path !== '/api/auth/login') {
    return json({ error: '接口不存在' }, 404)
  }
  if (req.method !== 'POST') return json({ error: '只支持 POST' }, 405)

  let body: { username?: string; dk?: string }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return json({ error: '请求体不是合法 JSON' }, 400)
  }
  const username = (body.username ?? '').trim()
  const dk = (body.dk ?? '').trim()
  const email = emailAddress(username)
  if (!VALID_USERNAME.test(username) && !email) return json({ error: '用户名格式不合法' }, 400)
  if (!VALID_DK.test(dk)) return json({ error: '凭据格式不合法' }, 400)

  const stored = await readJson<StoredUser>(env.BUCKET, KEY.user)

  if (path === '/api/auth/register') {
    // 只有第一个人能注册，之后关闭——避免被别人抢注
    if (stored) return json({ error: '账号已存在，请直接登录' }, 409)
    const salt = randomHex(16)
    const user: StoredUser = {
      username,
      salt,
      digest: await credentialDigest(dk, salt),
      createdAt: Date.now(),
    }
    await writeJson(env.BUCKET, KEY.user, user)
    const token = await signSession({ user: username, exp: sessionExpiry() }, env.AUTH_SECRET)
    return json({ user: username }, 200, { 'Set-Cookie': sessionCookie(token) })
  }

  if (email && stored?.username.toLowerCase() !== email) {
    const id = await accountId(email)
    const user = await readJson<StoredUser>(env.BUCKET, userKey(id))
    if (!user || user.username !== email || await credentialDigest(dk, user.salt) !== user.digest) {
      await slowDown()
      return json({ error: 'Invalid account or password.' }, 401)
    }
    return signedIn(email, id)
  }

  // 登录
  if (!stored) {
    await slowDown()
    return json({ error: '还没有账号，请先注册' }, 404)
  }
  const digest = await credentialDigest(dk, stored.salt)
  if (stored.username !== username || digest !== stored.digest) {
    await slowDown()
    return json({ error: '用户名或密码不对' }, 401)
  }
  const token = await signSession({ user: username, exp: sessionExpiry() }, env.AUTH_SECRET)
  return json({ user: username }, 200, { 'Set-Cookie': sessionCookie(token) })
}

/* ------------------------------------------------------------ 书籍文件 */

async function handleBook(req: Request, env: Env, hash: string): Promise<Response> {
  const user = await currentUser(req, env)
  if (!user) return json({ error: '未登录' }, 401)
  if (!validHash(hash)) return json({ error: '书籍 id 不合法' }, 400)
  const key = user.prefix + KEY.book(hash)

  if (req.method === 'GET') {
    const obj = await env.BUCKET.get(key)
    if (!obj) return json({ error: '云端没有这本书的文件' }, 404)
    return new Response(obj.body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(obj.size),
        'Cache-Control': 'private, no-store',
      },
    })
  }

  if (req.method === 'PUT') {
    const size = Number(req.headers.get('Content-Length') ?? 0)
    if (size > MAX_BOOK_BYTES) {
      return json({ error: `文件太大（上限 ${MAX_BOOK_BYTES / 1024 / 1024} MB）` }, 413)
    }
    if (await env.BUCKET.head(key)) {
      // 内容寻址：同样的哈希必然是同一份文件，直接秒传
      await markUploaded(env.BUCKET, hash, user.prefix)
      return json({ ok: true, deduped: true })
    }
    if (!req.body) return json({ error: '请求体为空' }, 400)
    // 交给 R2 校验 SHA-256：我们自己算会超出 10ms CPU 限制
    await env.BUCKET.put(key, req.body, { sha256: hash })
    await markUploaded(env.BUCKET, hash, user.prefix)
    return json({ ok: true, deduped: false })
  }

  if (req.method === 'DELETE') {
    await env.BUCKET.delete(key)
    return json({ ok: true })
  }

  return json({ error: '不支持的方法' }, 405)
}

async function handleSync(req: Request, env: Env): Promise<Response> {
  const user = await currentUser(req, env)
  if (!user) return json({ error: '未登录' }, 401)
  if (req.method !== 'POST') return json({ error: '只支持 POST' }, 405)

  let payload: SyncPayload
  try {
    payload = (await req.json()) as SyncPayload
  } catch {
    return json({ error: '请求体不是合法 JSON' }, 400)
  }
  return json(await sync(env.BUCKET, payload, user.prefix))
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
    // 账号与同步是同源专用，不带 CORS 头（带 * 时浏览器不会发 Cookie）
    const bookMatch = url.pathname.match(/^\/api\/books\/([^/]+)$/)
    if (url.pathname.startsWith('/api/auth/') || url.pathname === '/api/sync' || bookMatch) {
      const misconfigured = configError(env)
      if (misconfigured) return misconfigured
      return guarded(() => {
        if (bookMatch) return handleBook(req, env, bookMatch[1])
        if (url.pathname === '/api/sync') return handleSync(req, env)
        return handleAuth(req, env, url.pathname)
      })
    }
    if (url.pathname.startsWith('/api/')) return bad('接口不存在', 404)

    // 其余交给静态资源（正常情况下 assets 已经先命中，这里是兜底）
    return env.ASSETS.fetch(req)
  },
}
