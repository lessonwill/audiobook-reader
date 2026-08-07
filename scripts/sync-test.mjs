/* 账号与同步接口的集成测试：跑在真实 Worker + 本地 R2 上 */
const B = process.env.API_BASE ?? 'http://127.0.0.1:8796'
const USER = 'nathan'
const PASS = 'test-password-123'

/** 与浏览器端同一套派生方式，两个测试才能共用同一个账号 */
async function deriveKey(username, password) {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: enc.encode(`audiobook-reader:${username.toLowerCase()}`),
      iterations: 600_000,
      hash: 'SHA-256',
    },
    key,
    256,
  )
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 每轮用新 hash，否则上一轮残留的状态会顶掉本轮断言 */
const randomHash = () =>
  [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

// 这个测试会注册账号并写入数据，只允许打本地 wrangler dev
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(B) && !process.env.ALLOW_REMOTE) {
  console.error(`拒绝对非本地地址运行：${B}\n它会注册账号并写入真实数据。确实要跑请设 ALLOW_REMOTE=1。`)
  process.exit(1)
}

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

/** 每台"设备"各持一份 Cookie，模拟多端 */
function device() {
  let cookie = ''
  return async (path, init = {}) => {
    const res = await fetch(`${B}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(init.headers ?? {}),
      },
    })
    const setCookie = res.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    let body = null
    try {
      body = await res.json()
    } catch {
      /* 非 JSON */
    }
    return { status: res.status, body }
  }
}

const A = device()
const C = device()

const bookState = (hash, over = {}) => ({
  hash,
  meta: {
    title: '测试书',
    author: '张三',
    format: 'epub',
    fileName: 't.epub',
    fileSize: 1234,
    chapterCount: 3,
    addedAt: 1000,
  },
  metaUpdatedAt: 1000,
  progress: { chapterIndex: 0, sentenceIndex: 0, anchor: '第一句', percent: 0, updatedAt: 1000 },
  bookmarks: [],
  bookmarksUpdatedAt: 1000,
  ...over,
})

try {
  /* ------------------------------------------------ 账号 */
  console.log('\n[账号]')
  const DK_OK = await deriveKey(USER, PASS)
  const DK_BAD = await deriveKey(USER, 'wrong-password')

  let r = await A('/api/auth/status')
  const alreadyRegistered = r.body.registered
  if (!alreadyRegistered) {
    r = await A('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username: USER, dk: DK_OK }),
    })
    check('注册成功', r.status === 200 && r.body.user === 'nathan', JSON.stringify(r.body))
  } else {
    r = await A('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: USER, dk: DK_OK }),
    })
    check('登录成功', r.status === 200, JSON.stringify(r.body))
  }

  r = await A('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'squatter', dk: DK_BAD }),
  })
  check('注册已关闭（防抢注）', r.status === 409, String(r.status))

  r = await C('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: USER, dk: DK_BAD }),
  })
  check('错误密码被拒', r.status === 401, String(r.status))

  r = await C('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: USER, dk: 'not-hex' }),
  })
  check('非法凭据格式被拒', r.status === 400, String(r.status))

  r = await C('/api/sync', { method: 'POST', body: '{}' })
  check('未登录不能同步', r.status === 401, String(r.status))

  r = await C('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: USER, dk: DK_OK }),
  })
  check('第二台设备登录成功', r.status === 200, JSON.stringify(r.body))

  /* ------------------------------------------------ 推送与拉取 */
  console.log('\n[同步]')
  const h1 = randomHash()
  r = await A('/api/sync', {
    method: 'POST',
    body: JSON.stringify({ books: [bookState(h1)] }),
  })
  check('设备A 推送书籍状态', r.status === 200 && r.body.books.length >= 1)

  r = await C('/api/sync', { method: 'POST', body: '{}' })
  const seen = r.body.books.find((b) => b.hash === h1)
  check('设备C 拉到了这本书', !!seen, seen?.meta.title)
  check('进度一并同步', seen?.progress?.anchor === '第一句')

  /* ------------------------------------------------ 进度后写胜出 */
  console.log('\n[冲突合并]')
  await C('/api/sync', {
    method: 'POST',
    body: JSON.stringify({
      books: [
        bookState(h1, {
          progress: { chapterIndex: 2, sentenceIndex: 9, anchor: '更晚', percent: 0.5, updatedAt: 2000 },
        }),
      ],
    }),
  })
  r = await A('/api/sync', { method: 'POST', body: '{}' })
  let s = r.body.books.find((b) => b.hash === h1)
  check('较新的进度胜出', s.progress.updatedAt === 2000 && s.progress.anchor === '更晚')

  // 再推一个更旧的，不应该覆盖
  await A('/api/sync', {
    method: 'POST',
    body: JSON.stringify({
      books: [
        bookState(h1, {
          progress: { chapterIndex: 0, sentenceIndex: 1, anchor: '更旧', percent: 0.01, updatedAt: 1500 },
        }),
      ],
    }),
  })
  r = await C('/api/sync', { method: 'POST', body: '{}' })
  s = r.body.books.find((b) => b.hash === h1)
  check('较旧的进度不会覆盖', s.progress.updatedAt === 2000, `updatedAt=${s.progress.updatedAt}`)

  /* ------------------------------------------------ 书签并集与墓碑 */
  await A('/api/sync', {
    method: 'POST',
    body: JSON.stringify({
      books: [bookState(h1, { bookmarks: [{ id: 'm1', chapterIndex: 0, chapterTitle: '一', sentenceIndex: 3, text: 'A的书签', createdAt: 1100 }] })],
    }),
  })
  await C('/api/sync', {
    method: 'POST',
    body: JSON.stringify({
      books: [bookState(h1, { bookmarks: [{ id: 'm2', chapterIndex: 1, chapterTitle: '二', sentenceIndex: 5, text: 'C的书签', createdAt: 1200 }] })],
    }),
  })
  r = await A('/api/sync', { method: 'POST', body: '{}' })
  s = r.body.books.find((b) => b.hash === h1)
  check('两端书签取并集', s.bookmarks.length === 2, s.bookmarks.map((m) => m.id).join(','))

  // A 删除 m1，C 不该把它同步回来
  await A('/api/sync', {
    method: 'POST',
    body: JSON.stringify({
      books: [bookState(h1, { bookmarks: [{ id: 'm1', chapterIndex: 0, chapterTitle: '一', sentenceIndex: 3, text: 'A的书签', createdAt: 1100, deletedAt: 1300 }] })],
    }),
  })
  await C('/api/sync', {
    method: 'POST',
    body: JSON.stringify({
      books: [bookState(h1, { bookmarks: [{ id: 'm1', chapterIndex: 0, chapterTitle: '一', sentenceIndex: 3, text: 'A的书签', createdAt: 1100 }] })],
    }),
  })
  r = await A('/api/sync', { method: 'POST', body: '{}' })
  s = r.body.books.find((b) => b.hash === h1)
  const m1 = s.bookmarks.find((m) => m.id === 'm1')
  check('删除的书签不会被同步回来（墓碑生效）', !!m1?.deletedAt, JSON.stringify(m1))

  /* ------------------------------------------------ 设置 */
  await A('/api/sync', {
    method: 'POST',
    body: JSON.stringify({ settings: { data: { rate: 1.5, theme: 'dark' }, updatedAt: 3000 } }),
  })
  await C('/api/sync', {
    method: 'POST',
    body: JSON.stringify({ settings: { data: { rate: 0.9, theme: 'light' }, updatedAt: 2000 } }),
  })
  r = await C('/api/sync', { method: 'POST', body: '{}' })
  check('设置后写胜出', r.body.settings.data.rate === 1.5, JSON.stringify(r.body.settings?.data))

  /* ------------------------------------------------ 输入校验 */
  console.log('\n[校验]')
  r = await A('/api/sync', {
    method: 'POST',
    body: JSON.stringify({ books: [bookState('../../etc/passwd')] }),
  })
  const bad = r.body.books.find((b) => b.hash === '../../etc/passwd')
  check('非法 hash 被忽略（防路径穿越）', !bad)

  r = await A('/api/sync', { method: 'POST', body: 'not json' })
  check('非法 JSON 返回 400', r.status === 400, String(r.status))

  /* ------------------------------------------------ 登出 */
  r = await A('/api/auth/logout', { method: 'POST' })
  check('登出返回 200', r.status === 200)
} catch (e) {
  check(`执行中断：${e.message}`, false)
}

console.log(failures === 0 ? '\n账号与同步接口测试通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
