/* ============================================================================
   Service worker
   Cache-first for the app shell so the gym's dead spots do not matter, with a
   network revalidation so a new version is picked up on the next launch.
   Training data lives in IndexedDB and on the sync server, never here: the
   sync API (/api/*) is passed straight to the network and never cached, so a
   status check cannot report a dead server as reachable and a pull cannot
   return yesterday's documents.
   ========================================================================= */

// Bump on every shell change. v3 purged stale API responses; v4 sign-in handling;
// v5 the redesign; v6 the bundled font; v8 people; v11 the "Update" prompt;
// v43 per-implement loading (dumbbell and stack graphics).
// v44 implement drawings in avatars; accessories draw their loading.
// v45 the new design trial (ux.js, ux.css). v46 it is the design; gear.js drawings.
// v54 a new device waits for its log instead of offering setup.
// v56 the week 0 workout (week0.js).
// v57 weights entered per machine.
// v58 swap, skip and superset exercises; Novice screens; spreadsheet export.
// v59 sets shared between tabs and kept when storage fails; second bug hunt.
const CACHE = 'sbs-hypertrophy-v59';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './engine.js',
  './gear.js',
  './hrm.js',
  './sync.js',
  './week0.js',
  './app.js',
  './ux.css',
  './ux.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable.png',
  './apple-touch-icon.png',
  './fonts/dm-sans.woff2'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
    // No catch: if the shell cannot be fetched in full (no signal, or the SSO
    // gate answered instead), the install fails and the old worker and its
    // complete cache stay in charge. Activating anyway would delete that
    // cache and leave nothing to launch offline.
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
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Sync API: always live. Not handling it lets the browser go to the network
  // and fail honestly when the server is down.
  if (url.pathname.startsWith('/api/')) return;
  // Sign-in (see signIn() in app.js): let the navigation reach the SSO gate.
  if (request.mode === 'navigate' && url.searchParams.has('signin')) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          // Never cache a login page that a redirect landed on.
          if (response && response.status === 200 && response.type === 'basic' && !response.redirected) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached || (request.mode === 'navigate'
          ? caches.match('./index.html')
          : Response.error()));

      // Serve the cached copy at once, refresh it in the background.
      return cached || network;
    })
  );
});
