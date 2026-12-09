// BTC Window service worker. pwa.js registers it as /sw.js?v=<deploy run number>, so every deploy installs a
// new worker with its own cache, which waits until the page's "Update available" bar is tapped.
// /api/* (REST polls, /api/status, the /api/ws socket) is not handled here at all: no respondWith, no cache,
// so those requests go straight to the network. WebSocket connections never reach a service worker.
const VERSION = new URL(self.location.href).searchParams.get('v') || '0';
const CACHE = 'btcw-static-' + VERSION;
const PRECACHE = ['/', '/pwa.js', '/lifecycle.js', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE.map(u => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('btcw-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => { if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (req.headers.get('upgrade')) return;
  e.respondWith(req.mode === 'navigate' ? page(e, req, url) : asset(e, req));
});

// HTML: network first; the cached copy is served only when the network request fails (offline)
async function page(e, req, url) {
  try {
    const res = await fetch(req);
    if (url.pathname === '/' && res.ok && !res.redirected && res.type === 'basic') {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then(c => c.put('/', copy)));
    }
    return res;
  } catch (err) {
    const c = await caches.open(CACHE);
    return (await c.match(req, { ignoreSearch: true })) || (await c.match('/')) || Response.error();
  }
}

// static files: from this version's cache, else the network (successful same-origin responses are kept)
async function asset(e, req) {
  const c = await caches.open(CACHE);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && !res.redirected && res.type === 'basic') {
    const copy = res.clone();
    e.waitUntil(c.put(req, copy));
  }
  return res;
}
