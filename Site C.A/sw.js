const CACHE_NAME = 'competence-academy-v21';
const NAVIGATION_TIMEOUT_MS = 1500;
const urlsToCache = [
  '/',
  '/Logo.png',
  '/icon-192.png?v=20261219',
  '/icon-512.png?v=20261219',
  '/icon-192-maskable.png?v=20261219',
  '/icon-512-maskable.png?v=20261219',
  '/privacy.html',
  '/conditions.html',
  '/style.css',
  '/pwa-ui.css',
  '/splash-pwa.js'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => {
        return Promise.all(urlsToCache.map((url) => cache.add(url).catch((error) => {
          console.error(`Impossible de mettre en cache ${url}:`, error);
        })));
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(cacheNames => {
      return Promise.all(
        cacheNames.map(cache => {
          if (cache !== CACHE_NAME) {
            return caches.delete(cache);
          }
        })
      );
    })
    .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

async function getCachedNavigation(request) {
  const cachedPage = await caches.match(request);
  if (cachedPage) return cachedPage;
  if (new URL(request.url).origin !== self.location.origin) return null;
  return caches.match('/');
}

async function networkFirstNavigation(request) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(request, {
        cache: 'no-store',
        signal: controller.signal
      });
    } catch (error) {
      const cachedPage = await getCachedNavigation(request);
      if (cachedPage) return cachedPage;
      throw error;
    }

    if (response.status === 401 || response.status === 404) return response;
    if (response.status >= 500) {
      return (await getCachedNavigation(request)) || response;
    }

    const contentType = response.headers.get('content-type') || '';
    if (response.status === 200 && contentType.includes('text/html')
      && new URL(request.url).origin === self.location.origin) {
      void caches.open(CACHE_NAME)
        .then(cache => cache.put(request, response.clone()))
        .catch(error => console.error('Impossible de mettre en cache cette page HTML.', error));
    }
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

self.addEventListener('push', event => {
  const data = event.data ? event.data.json() : {};
  const title = data.title || 'Competence Academy';
  const options = {
    body: data.body || 'Une nouvelle mise à jour est disponible.',
    icon: '/icon-192.png?v=20261219',
    badge: '/icon-192.png?v=20261219',
    data: { url: data.url || '/' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
    const existingClient = clientList.find((client) => 'focus' in client);
    if (existingClient) {
      existingClient.navigate(targetUrl);
      return existingClient.focus();
    }
    return clients.openWindow(targetUrl);
  }));
});

self.addEventListener('fetch', event => {
  const requestUrl = new URL(event.request.url);
  const requestedHeaders = event.request.headers.get('access-control-request-headers') || '';
  const isAuthenticatedRequest = event.request.headers.has('authorization')
    || /(?:^|,\s*)authorization(?:\s*,|$)/i.test(requestedHeaders);
  const isSameOrigin = requestUrl.origin === self.location.origin;
  const isApiRequest = isSameOrigin && /^\/api(?:\/|$)/.test(requestUrl.pathname);
  const isSocketRequest = isSameOrigin && /^\/socket\.io(?:\/|$)/.test(requestUrl.pathname);

  if (isAuthenticatedRequest || isApiRequest || isSocketRequest) {
    event.respondWith(fetch(event.request, { cache: 'no-store' }));
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(event.request));
    return;
  }

  if (event.request.destination === 'style' && requestUrl.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then(response => {
          if (!response.ok) return response;
          const responseToCache = response.clone();
          event.waitUntil(
            caches.open(CACHE_NAME)
              .then(cache => cache.put(event.request, responseToCache))
          );
          return response;
        })
        .catch(error => caches.match(event.request)
          .then(response => response || caches.match('/style.css'))
          .then(response => {
            if (response) return response;
            throw error;
          }))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request)
      .then(response => {
        return response || fetch(event.request);
      })
  );
});
