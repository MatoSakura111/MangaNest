/**
 * Best-effort per-IP fixed-window limiter for Pages Functions.
 * In-isolate memory only (no Cache/KV writes) so it never pollutes proxy caches;
 * when a native `RATE_LIMITER` binding is configured it is used instead.
 * Primary abuse defense is still a Cloudflare WAF rate limiting rule on /api/*.
 */

const buckets = new Map();
let lastPrune = 0;

export function clientIp(request) {
  // 只信 Cloudflare 边缘写入的 CF-Connecting-IP；X-Forwarded-For 可被客户端伪造。
  const h = request && request.headers;
  if (!h || typeof h.get !== 'function') return 'unknown';
  const cf = h.get('cf-connecting-ip');
  return (cf && cf.trim()) || 'unknown';
}

export async function consumeRateLimit(env, request, scope, limit, windowSec = 60) {
  const key = scope + ':' + clientIp(request);
  if (env && env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === 'function') {
    try {
      const res = await env.RATE_LIMITER.limit({ key });
      if (res && res.success === false) return { ok: false, retryAfter: windowSec };
      return { ok: true };
    } catch { }
  }
  const now = Date.now();
  if (now - lastPrune > 60000 || buckets.size > 5000) {
    lastPrune = now;
    for (const [k, v] of buckets) {
      if (v.resetAt <= now) buckets.delete(k);
    }
    /* 极端分布式 IP 洪泛时不让 Map 无限增长；超出上限后仅放行不计数（主防线是 WAF）。 */
    if (buckets.size > 20000) return { ok: true };
  }
  let entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowSec * 1000 };
    buckets.set(key, entry);
  }
  if (entry.count >= limit) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  entry.count += 1;
  return { ok: true };
}

export function tooManyRequests(retryAfter) {
  return new Response(JSON.stringify({ ok: false, status: 429, error: '请求过于频繁，请稍后再试' }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': String(retryAfter || 60),
    },
  });
}
