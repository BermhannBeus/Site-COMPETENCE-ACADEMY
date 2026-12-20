const VERSION = 'v1';
const CACHE_NAME = `competence-academy-${VERSION}`;
const NAVIGATION_TIMEOUT_MS = 1800;
const APP_SHELL = [
  '/',
  '/index.html',
  '/offline.html',
  '/manifest.webmanifest',
  '/style.css',
  '/pwa-ui.css',
  '/splash-pwa.js',
  '/pwa-register.js',
  '/Logo.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(cacheNames => Promise.all(
        cacheNames
          .filter(cacheName => cacheName.startsWith('competence-academy-') && cacheName !== CACHE_NAME)
          .map(cacheName => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('push', event => {
  const data = event.data ? event.data.json() : {};
  const title = data.title || 'Competence Academy';
  const options = {
    body: data.body || 'Une nouvelle mise à jour est disponible.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: data.url || '/' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      const existingClient = clientList.find(client => 'focus' in client);
      if (existingClient) {
        existingClient.navigate(targetUrl);
        return existingClient.focus();
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

function isExcludedRequest(request, url) {
  const requestedHeaders = request.headers.get('access-control-request-headers') || '';
  const hasAuthorization = request.headers.has('authorization')
    || /(?:^|,\s*)authorization(?:\s*,|$)/i.test(requestedHeaders);
  const isApi = /^\/api(?:\/|$)/i.test(url.pathname);
  const isAuthEndpoint = /^\/(?:auth|oauth|oauth2|login|logout|register|token)(?:\/|$)/i.test(url.pathname);
  const isSocket = /^\/socket\.io(?:\/|$)/i.test(url.pathname);
  const isQuizService = url.hostname === 'competence-academy-quiz.onrender.com';

  return hasAuthorization || isApi || isAuthEndpoint || isSocket || isQuizService;
}

function canCache(response, requestUrl) {
  if (!response || response.status !== 200 || !response.ok || response.type === 'opaque' || response.redirected) return false;
  if (requestUrl.origin !== self.location.origin) return false;
  const cacheControl = response.headers.get('cache-control') || '';
  return !/\b(?:no-store|private)\b/i.test(cacheControl);
}

async function navigationFallback(request) {
  const cachedPage = await caches.match(request);
  if (cachedPage) return cachedPage;

  const shell = await caches.match('/');
  if (shell) return shell;

  const offlinePage = await caches.match('/offline.html');
  if (offlinePage) return offlinePage;

  return Response.error();
}

async function networkFirstNavigation(request) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS);

  try {
    const response = await fetch(request, { cache: 'no-store', signal: controller.signal });
    const requestUrl = new URL(request.url);
    const isHtml = (response.headers.get('content-type') || '').toLowerCase().includes('text/html');

    if (response.status >= 500) return await navigationFallback(request);
    if (response.status === 200 && isHtml && canCache(response, requestUrl)) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    const fallback = await navigationFallback(request);
    if (fallback.type !== 'error') return fallback;
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchAndCache(request) {
  const response = await fetch(request);
  if (canCache(response, new URL(request.url))) {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('fetch', event => {
  const request = event.request;
  const requestUrl = new URL(request.url);

  if (request.method !== 'GET' || isExcludedRequest(request, requestUrl)) {
    event.respondWith(fetch(request, { cache: 'no-store' }));
    return;
  }

  if (requestUrl.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  const isStaticAsset = ['style', 'script', 'image', 'font', 'audio', 'video'].includes(request.destination)
    || /\.(?:css|mjs?|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|webmanifest)$/i.test(requestUrl.pathname);
  if (!isStaticAsset) {
    event.respondWith(fetch(request, { cache: 'no-store' }));
    return;
  }

  const update = fetchAndCache(request);
  event.waitUntil(update.catch(error => {
    console.warn('La mise à jour de la ressource PWA a échoué.', error);
  }));
  event.respondWith(
    caches.match(request).then(cachedResponse => cachedResponse || update)
  );
});
