/**
 * Shared edge + isolate cache for KV `SITE_DEFAULTS` ('defaults' key).
 * Keeps KV reads near zero for normal visitors.
 * Propagation SLA: <=60s isolate mem + KV cacheTtl 60s + browser HTML revalidation,
 * worst case about 2 minutes.
 */

const CACHE_KEY_URL = 'https://manganest.internal/site-defaults/v1';
const MEM_TTL_MS = 60 * 1000;

let memLoaded = false;
let memValue = null;
let memAt = 0;

function getDefaultCache() {
  return typeof caches !== 'undefined' && caches.default ? caches.default : null;
}

export async function readSiteDefaultsCached(kv, waitUntil) {
  if (!kv) return null;
  const now = Date.now();
  if (memLoaded && (now - memAt) < MEM_TTL_MS) {
    return memValue;
  }

  const cache = getDefaultCache();
  const cacheReq = cache ? new Request(CACHE_KEY_URL, { method: 'GET' }) : null;
  if (cache && cacheReq) {
    try {
      const hit = await cache.match(cacheReq);
      if (hit) {
        const parsed = await hit.json();
        memValue = (parsed && typeof parsed === 'object') ? parsed : null;
        memLoaded = true;
        memAt = now;
        return memValue;
      }
    } catch { }
  }

  try {
    const val = await kv.get('defaults', { type: 'json', cacheTtl: 60 });
    memValue = (val && typeof val === 'object') ? val : null;
    memLoaded = true;
    memAt = now;
    if (cache && cacheReq) {
      const putPromise = cache.put(cacheReq, new Response(JSON.stringify(memValue), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
        },
      }));
      if (typeof waitUntil === 'function') waitUntil(putPromise);
      else await putPromise;
    }
    return memValue;
  } catch {
    /* KV 异常返回 undefined：中间件据此跳过注入，避免把瞬时失败锁成整会话 null。 */
    return undefined;
  }
}

export async function invalidateSiteDefaultsCache() {
  memLoaded = false;
  memValue = null;
  memAt = 0;
  const cache = getDefaultCache();
  if (!cache) return;
  try {
    /* 直接 await：管理端响应返回前边缘缓存已清。 */
    await cache.delete(new Request(CACHE_KEY_URL, { method: 'GET' }));
  } catch { }
}
