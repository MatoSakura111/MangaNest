/**
 * MangaNest Web Service Worker.
 * - Cache-First for immutable build-hashed bundles (/bundle-*.css, /web-shim-*.js, /app-*.js)
 *   and versioned default wallpaper (/api/site-defaults/bg?v=...).
 * - Stale-While-Revalidate for HTML navigation so repeat opens in high-latency networks are 0ms.
 * - Stale-While-Revalidate for prebaked JSON, icons, WASM, and vendor assets.
 */
const BUILD_ID = '__BUILD_ID__';
const CACHE_NAME = 'manganest-web-' + BUILD_ID;
const DANMAKU_CACHE = 'manganest-danmaku-v1';
const COVER_CACHE = 'manganest-covers-v2';
const KEEP_CACHES = [CACHE_NAME, DANMAKU_CACHE, COVER_CACHE];
const DANMAKU_MAX_ENTRIES = 25;
const COVER_MAX_ENTRIES = 120; // Match boot-images.js COVER_CACHE_MAX so deploys preserve covers.

const PRECACHE_URLS = [
  '/',
  '/__BUNDLE_CSS__',
  '/__WEB_SHIM_JS__',
  '/__APP_JS__',
  '/prebaked/bgm-season.json',
  '/prebaked/bgm-shelf.json',
  '/prebaked/danmaku/index.json',
  __PRECACHE_COVERS__
];

function isImmutableAsset(url) {
  if (/^\/(?:bundle|web-shim|app|lazy|mobile)-[a-z0-9]+\.(?:css|js)$/i.test(url.pathname)) return true;
  if (url.pathname === '/api/site-defaults/bg' && url.searchParams.has('v')) return true;
  return false;
}

function isHtmlNav(pathname) {
  return pathname === '/' || /\.html$/i.test(pathname);
}

function isStaticAsset(pathname) {
  if (pathname.startsWith('/prebaked/covers/')) return false;
  return /\.(?:wasm|json|ico|png|jpg|jpeg|webp|svg|woff2?|mjs|js|css)$/i.test(pathname);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const [appCache, coverCache] = await Promise.all([
      caches.open(CACHE_NAME),
      caches.open(COVER_CACHE),
    ]);
    await Promise.all(PRECACHE_URLS.map((u) => {
      const target = (typeof u === 'string' && u.startsWith('/prebaked/covers/')) ? coverCache : appCache;
      return target.add(u).catch(() => {});
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => {
        // 保留上一代构建缓存：旧标签页在刷新前仍可能懒加载上一代 lazy-<旧hash>.js。
        const genKeys = keys.filter((k) => k.startsWith('manganest-web-') && k !== CACHE_NAME);
        const prevKeep = genKeys.length ? [genKeys[genKeys.length - 1]] : [];
        const keep = KEEP_CACHES.concat(prevKeep);
        return Promise.all(
          keys.filter((k) => !keep.includes(k)).map((k) => caches.delete(k))
        );
      })
      .then(() => self.clients.claim())
  );
});

async function putBoundedCache(cache, req, res, maxEntries) {
  await cache.put(req, res);
  const keys = await cache.keys();
  if (keys.length > maxEntries) {
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i += 1) {
      await cache.delete(keys[i]);
    }
  }
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (isImmutableAsset(url)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = (await cache.match(event.request)) || (await caches.match(event.request));
        if (cached) return cached;
        const res = await fetch(event.request);
        if (res && res.ok) cache.put(event.request, res.clone()).catch(() => {});
        return res;
      })
    );
    return;
  }

  if (url.pathname.startsWith('/api/') || url.pathname === '/admin.html') return;

  if (isHtmlNav(url.pathname)) {
    // Network-first：HTML 导航先取网络最新页面（构建侧 _headers 已对 / 与 index.html 设 no-cache），
    // 离线/断网才回退缓存，保证每次打开都是最新版而不再先回旧 HTML。
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(event.request)
          || (url.pathname === '/' ? await cache.match('/') : null);
        try {
          const res = await fetch(event.request);
          if (res && res.ok) cache.put(event.request, res.clone()).catch(() => {});
          return res;
        } catch (err) {
          if (cached) return cached;
          return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
        }
      })
    );
    return;
  }

  if (url.pathname.startsWith('/prebaked/covers/')) {
    event.respondWith(
      caches.open(COVER_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request);
        const netPromise = fetch(event.request).then((res) => {
          if (res && res.ok) putBoundedCache(cache, event.request, res.clone(), COVER_MAX_ENTRIES).catch(() => {});
          return res;
        }).catch(() => cached);
        if (cached) {
          event.waitUntil(netPromise);
          return cached;
        }
        return netPromise;
      })
    );
    return;
  }

  if (url.pathname.startsWith('/prebaked/danmaku/') && url.pathname !== '/prebaked/danmaku/index.json') {
    event.respondWith(
      caches.open(DANMAKU_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request);
        const netPromise = fetch(event.request).then((res) => {
          if (res && res.ok) putBoundedCache(cache, event.request, res.clone(), DANMAKU_MAX_ENTRIES).catch(() => {});
          return res;
        }).catch(() => cached);
        if (cached) {
          event.waitUntil(netPromise);
          return cached;
        }
        return netPromise;
      })
    );
    return;
  }

  if (isStaticAsset(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(event.request);
        const netPromise = fetch(event.request).then((res) => {
          if (res && res.ok) cache.put(event.request, res.clone()).catch(() => {});
          return res;
        }).catch(() => cached);
        if (cached) {
          event.waitUntil(netPromise);
          return cached;
        }
        return netPromise;
      })
    );
  }
});
