const CACHE_NAME = 'netpack-broadcast-v5.3';
const PRECACHE_URLS = [
  '/style.css?v=5.3',
  '/script.js?v=5.3',
  '/pwa.js?v=5.3',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).catch(() => {})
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

  // Network-first for static shell assets so updates apply immediately, fall back to cache when offline.
  if (
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.js') ||
    url.pathname === '/manifest.json' ||
    url.pathname.startsWith('/icons/')
  ) {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp && resp.status === 200) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return resp;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Everything else (the app page): network-first, cache as fallback when offline.
  event.respondWith(fetch(request).catch(() => caches.match(request)));
});

// ===== Push notifications =====
// Fires even when no tab/window of the app is open at all — this is what
// makes a reply notify you with the app fully closed, not just backgrounded.
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (err) { payload = {}; }
  const title = payload.title || 'New message';
  const phone = payload.data && payload.data.phone;
  const options = {
    body: payload.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: payload.data || {},
    // Same-contact notifications replace each other instead of stacking.
    tag: phone ? `chat-${phone}` : undefined,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Tapping the notification: focus an already-open tab and tell it which
// conversation to open, or open a fresh tab straight into that conversation.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const phone = event.notification.data && event.notification.data.phone;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if (phone) client.postMessage({ type: 'open-conversation', phone });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(phone ? `/?openChat=${encodeURIComponent(phone)}` : '/');
      }
    })
  );
});