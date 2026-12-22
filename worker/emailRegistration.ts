import { credentialDigest, randomHex, timingSafeEqual } from './auth'
import { KEY, readJson, type StoredUser } from './store'

export interface RegistrationEnv {
  BUCKET: R2Bucket
  AUTH_SECRET: string
  // Private service binding. With no binding, both registration routes are disabled.
  REGISTRATION_MAILER?: Fetcher
}

interface Challenge {
  issued: number
  nonce: string
  digest: string
  attempts: number
}

const minute = 60_000
const error = (status: number, message: string) => Response.json({ error: message }, { status })

export function emailAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= 64 && /^[a-z0-9._+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email) ? email : null
}

export function accountId(email: string) {
  return credentialDigest(email, 'reader-email-account')
}

export const userKey = (id: string) => `auth/accounts/${id}.json`

async function reserve(bucket: R2Bucket, key: string, now: number, interval: number, limit: number) {
  const previous = await bucket.get(key)
  const window = previous ? await previous.json<{ start: number; count: number }>() : null
  const next = window && now < window.start + interval ? window : { start: now, count: 0 }
  if (++next.count > limit) return false
  return !!await bucket.put(key, JSON.stringify(next), {
    onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: '*' },
  })
}

export async function emailRegistration(
  req: Request, env: RegistrationEnv, path: string,
  signedIn: (user: string, scope: string) => Promise<Response>,
) {
  if (req.method !== 'POST') return error(405, 'POST required.')
  const mailer = env.REGISTRATION_MAILER
  if (!mailer) return error(503, 'Email registration is not enabled yet.')
  if (!req.headers.get('content-type')?.startsWith('application/json') ||
      Number(req.headers.get('content-length')) > 4096) return error(400, 'Invalid request.')
  const body = await req.json<{ email?: string; dk?: string; code?: string }>().catch(() => null)
  const email = emailAddress(body?.email)
  if (!email) return error(400, 'Enter a valid email address.')
  const now = Date.now()
  const id = await accountId(email)
  const key = `auth/challenges/${id}.json`
  const bucket = env.BUCKET
  const owner = await readJson<StoredUser>(bucket, KEY.user)
  if (!owner) return error(503, 'Email registration is not enabled yet.')
  const exists = owner.username.toLowerCase() === email || !!await bucket.head(userKey(id))

  if (path === '/api/auth/email/code') {
    const ip = await credentialDigest(req.headers.get('CF-Connecting-IP') ?? 'unknown', env.AUTH_SECRET)
    if (!await reserve(bucket, 'auth/limits/' + ip, now, 60 * minute, 10)) {
      return error(429, 'Too many requests. Try again later.')
    }
    const current = await bucket.get(key)
    if (current && now < (await current.json<Challenge>()).issued + minute) {
      return error(429, 'Wait a minute before requesting another code.')
    }
    if (exists) return error(409, 'Account already registered. Sign in instead.')
    const code = (crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).toString().padStart(6, '0')
    const nonce = randomHex()
    const challenge: Challenge = {
      issued: now, attempts: 0, nonce,
      digest: await credentialDigest(code + nonce + id, env.AUTH_SECRET),
    }
    const saved = await bucket.put(key, JSON.stringify(challenge), {
      onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: '*' },
    })
    if (!saved) return error(429, 'Please wait before retrying.')
    const delivered = await mailer.fetch('https://mailer.internal/registration', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code, expiresInMinutes: 10 }),
    }).catch(() => null)
    if (!delivered?.ok) {
      await bucket.put(key, JSON.stringify({ ...challenge, attempts: 5 }), { onlyIf: { etagMatches: saved.etag } })
      return error(503, 'Could not send a code. Try again later.')
    }
    return Response.json({ ok: true })
  }

  if (exists) return error(409, 'Account already registered. Sign in instead.')
  const invalid = () => error(400, 'Invalid or expired code. Request a new code if needed.')
  if (typeof body?.code !== 'string' || !/^\d{6}$/.test(body.code) ||
      typeof body.dk !== 'string' || !/^[a-f0-9]{64}$/.test(body.dk)) return invalid()
  const current = await bucket.get(key)
  if (!current) return invalid()
  const challenge = await current.json<Challenge>()
  if (now >= challenge.issued + 10 * minute || challenge.attempts >= 5) return invalid()
  const digest = await credentialDigest(body.code + challenge.nonce + id, env.AUTH_SECRET)
  const valid = timingSafeEqual(digest, challenge.digest)
  // Atomically consume the challenge before creating the account.
  challenge.attempts = valid ? 5 : challenge.attempts + 1
  if (!await bucket.put(key, JSON.stringify(challenge), { onlyIf: { etagMatches: current.etag } }) || !valid) {
    return invalid()
  }
  const salt = randomHex(16)
  const user: StoredUser = { username: email, salt, digest: await credentialDigest(body.dk, salt), createdAt: now }
  if (!await bucket.put(userKey(id), JSON.stringify(user), { onlyIf: { etagDoesNotMatch: '*' } })) {
    return error(409, 'Account already registered. Sign in instead.')
  }
  return signedIn(email, id)
}
