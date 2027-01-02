// App shell only. Same-origin GETs are network-first with a cached fallback; the Worker API is
// cross-origin (or under /api/) and is never intercepted, so D1 data is always fresh.
const CACHE = 'qd-shell-v1';
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'fonts/alexandria-arabic-400-normal.woff2', 'fonts/alexandria-arabic-600-normal.woff2', 'fonts/alexandria-arabic-700-normal.woff2', 'fonts/alexandria-arabic-800-normal.woff2', 'fonts/alexandria-latin-400-normal.woff2', 'fonts/alexandria-latin-600-normal.woff2', 'fonts/alexandria-latin-700-normal.woff2', 'fonts/alexandria-latin-800-normal.woff2',];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('qd-shell-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || e.request.headers.has('Authorization')) return;
  e.respondWith(fetch(e.request).then(response => {
    if (response.ok && SHELL.some(p => new URL(p, location).pathname === url.pathname)) { const copy = response.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return response;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(hit => hit || (e.request.mode === 'navigate' ? caches.match('index.html') : Response.error()))));
});
