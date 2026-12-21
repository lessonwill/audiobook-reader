/* 离线壳：首次访问后即可断网使用。书本身在 IndexedDB，不经过这里。 */
const CACHE = 'audiobook-shell-v1'
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg', './icon-192.png']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (shell) => {
      // Retire legacy audio entries with clear-text URLs, keeping other offline assets.
      for (const key of await shell.keys()) {
        if (new URL(key.url).pathname === '/api/tts') await shell.delete(key)
      }
      await self.clients.claim()
    }),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return

  // Speech uses a separate bounded cache shared by playback and chapter preparation.
  if (url.pathname === '/api/tts') return
  // 账号和同步必须每次回源。
  if (url.pathname.startsWith('/api/auth') || url.pathname === '/api/sync') return

  // 页面导航：优先网络，断网时回落到缓存的壳
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone()
          void caches.open(CACHE).then((c) => c.put('./index.html', copy))
          return res
        })
        .catch(() => caches.match('./index.html').then((r) => r ?? Response.error())),
    )
    return
  }

  // 静态资源：缓存优先，后台顺带更新
  event.respondWith(
    caches.match(req).then((hit) => {
      const network = fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone()
            void caches.open(CACHE).then((c) => c.put(req, copy))
          }
          return res
        })
        .catch(() => hit ?? Response.error())
      return hit ?? network
    }),
  )
})
