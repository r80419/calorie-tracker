const CACHE_PREFIX = 'calorie-tracker-';
const CACHE_NAME = 'calorie-tracker-v2';

const PRECACHE_URLS = [
  './',
  './style.css',
  './app.js',
  './seed-data.js',
  './vendor/chart.umd.min.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

function stripRedirect(response) {
  if (!response || !response.redirected) return response;
  const body = response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of PRECACHE_URLS) {
        const req = new Request(url, { cache: 'reload' });
        const res = await fetch(req);
        if (!res.ok) throw new Error(`Precache failed: ${url} (${res.status})`);
        await cache.put(url, stripRedirect(res));
      }
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const isNavigate = request.mode === 'navigate' || url.pathname.endsWith('/index.html');

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      if (isNavigate) {
        const cachedRoot = await cache.match('./', { ignoreSearch: true });
        if (cachedRoot) return stripRedirect(cachedRoot);
        try {
          const networkRes = await fetch(request);
          return stripRedirect(networkRes);
        } catch {
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      }

      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;

      const networkRes = await fetch(request);
      if (networkRes && networkRes.ok) {
        cache.put(request, networkRes.clone());
      }
      return networkRes;
    })()
  );
});
