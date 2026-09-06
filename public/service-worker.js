const CACHE_NAME = 'netpack-broadcast-v1';
const PRECACHE_URLS = [
  '/style.css',
  '/script.js',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // never intercept sends/uploads/login POSTs

  const url = new URL(request.url);

  // Always fresh: API calls, auth pages, the webhook.
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/login' ||
    url.pathname === '/logout' ||
    url.pathname === '/webhook'
  ) {
    return;
  }

  // Cache-first for the static shell.
  if (PRECACHE_URLS.includes(url.pathname) || url.pathname.startsWith('/icons/')) {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetch(request).then((resp) => {
        const copy = resp.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        return resp;
      }))
    );
    return;
  }

  // Everything else (the app page): network-first, cache as fallback when offline.
  event.respondWith(fetch(request).catch(() => caches.match(request)));
});