/* 拾光阅读 Service Worker：离线缓存 */
const VERSION = 'v2'
const STATIC_CACHE = `sg-static-${VERSION}`
const RUNTIME_CACHE = `sg-runtime-${VERSION}`

const PRECACHE = [
  './',
  './index.html',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
]

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(STATIC_CACHE)
    await cache.addAll(PRECACHE)
    self.skipWaiting()
  })())
})

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const key of await caches.keys())
      if (key !== STATIC_CACHE && key !== RUNTIME_CACHE) await caches.delete(key)
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', e => {
  const { request } = e
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== location.origin) return

  // 页面导航：网络优先，离线回退缓存
  if (request.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const res = await fetch(request)
        const cache = await caches.open(STATIC_CACHE)
        cache.put('./index.html', res.clone())
        return res
      } catch (err) {
        const cached = await caches.match('./index.html')
        return cached ?? Response.error()
      }
    })())
    return
  }

  // 静态资源：缓存优先，未命中则取网络并写入缓存
  e.respondWith((async () => {
    const cached = await caches.match(request, { ignoreSearch: true })
    if (cached) return cached
    try {
      const res = await fetch(request)
      if (res.ok && res.type === 'basic') {
        const cache = await caches.open(RUNTIME_CACHE)
        cache.put(request, res.clone())
      }
      return res
    } catch (err) {
      return cached ?? Response.error()
    }
  })())
})
