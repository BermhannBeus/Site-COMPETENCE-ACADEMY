const VERSION = 'v16';
const CACHE_NAME = `competence-academy-${VERSION}`;
const NETWORK_TIMEOUT_MS = 10000;
const APP_SHELL = [
  '/',
  '/index.html',
  '/Login.html',
  '/Login.css',
  '/global-loading.css',
  '/global-loading.js',
  '/offline.html',
  '/manifest.webmanifest?v=5',
  '/style.css',
  '/pwa-ui.css?v=6',
  '/splash-pwa.js',
  '/pwa-register.js',
  '/Logo.png',
  '/ico/favicon-16x16.png?v=5',
  '/ico/favicon-32x32.png?v=5',
  '/ico/favicon-48x48.png?v=5',
  '/ico/apple-touch-icon.png?v=5',
  '/ico/favicon.ico?v=5',
  '/ico/icon-192.png?v=5',
  '/ico/icon-512.png?v=5',
  '/ico/maskable-512.png?v=5'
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

function isExcludedRequest(request, url) {
  if (url.pathname === '/ping.txt') return true;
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
  try {
    const cachedPage = await caches.match(request);
    if (cachedPage && cachedPage.status === 200) return cachedPage;

    const shell = await caches.match('/');
    if (shell && shell.status === 200) return shell;

    const offlinePage = await caches.match('/offline.html');
    if (offlinePage && offlinePage.status === 200) return offlinePage;
  } catch (error) {
    return new Response('Connexion momentanément indisponible.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
  return new Response('Connexion momentanément indisponible.', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

async function notifyNavigationNetworkFailure(request) {
  if (!request.clientId) return;
  try {
    const client = await self.clients.get(request.clientId);
    if (client) {
      client.postMessage({
        type: 'CA_NAVIGATION_NETWORK_FAILURE',
        url: request.url
      });
    }
  } catch (error) {
    console.warn('Unable to notify the page about a navigation network failure.', error);
  }
}

async function fetchWithTimeout(request) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  try {
    return await fetch(request, { cache: 'no-store', signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function networkFirstNavigation(request) {
  try {
    const response = await fetchWithTimeout(request);
    const requestUrl = new URL(request.url);
    const isHtml = (response.headers.get('content-type') || '').toLowerCase().includes('text/html');

    if (response.status >= 500) return await navigationFallback(request);
    if (response.status === 200 && isHtml && canCache(response, requestUrl)) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    await notifyNavigationNetworkFailure(request);
    return await navigationFallback(request);
  }
}

async function fetchAndCache(request) {
  const response = await fetchWithTimeout(request);
  if (canCache(response, new URL(request.url))) {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response.clone());
  }
  return response;
}

async function networkOnly(request) {
  try {
    return await fetchWithTimeout(request);
  } catch (error) {
    return new Response('', { status: 504, statusText: 'Gateway Timeout' });
  }
}

async function protectedCourseNavigation(request) {
  try {
    return await fetchWithTimeout(request);
  } catch (error) {
    return Response.redirect(new URL('/Login.html', self.location.origin).href, 302);
  }
}

function isProtectedCoursePage(url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname).toLowerCase();
  } catch (error) {
    return false;
  }
  return pathname.endsWith('/cours en ligne.html');
}

self.addEventListener('fetch', event => {
  const request = event.request;
  const requestUrl = new URL(request.url);

  if (request.method !== 'GET' || isExcludedRequest(request, requestUrl)) return;

  if (requestUrl.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    if (isProtectedCoursePage(requestUrl)) {
      event.respondWith(protectedCourseNavigation(request));
      return;
    }
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  const isStaticAsset = ['style', 'script', 'image', 'font', 'audio', 'video'].includes(request.destination)
    || /\.(?:css|mjs?|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|webmanifest)$/i.test(requestUrl.pathname);
  if (!isStaticAsset) {
    event.respondWith(networkOnly(request));
    return;
  }

  const update = fetchAndCache(request).catch(async () => {
    const cachedResponse = await caches.match(request);
    if (cachedResponse && cachedResponse.status === 200) return cachedResponse;
    return new Response('', { status: 504, statusText: 'Gateway Timeout' });
  });
  event.waitUntil(update.then(() => undefined));
  event.respondWith(
    caches.match(request).then(cachedResponse => (
      cachedResponse && cachedResponse.status === 200 ? cachedResponse : update
    ))
  );
});
