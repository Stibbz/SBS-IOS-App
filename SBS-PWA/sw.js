/* ============================================================================
   Service worker
   Cache-first for the app shell so the gym's dead spots do not matter, with a
   network revalidation so a new version is picked up on the next launch.
   All training data lives in localStorage, never here.
   ========================================================================= */

const CACHE = 'sbs-hypertrophy-v2';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './engine.js',
  './hrm.js',
  './sync.js',
  './app.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached || caches.match('./index.html'));

      // Serve the cached copy at once, refresh it in the background.
      return cached || network;
    })
  );
});
