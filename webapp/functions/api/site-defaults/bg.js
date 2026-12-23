/**
 * Cloudflare Pages Function: /api/site-defaults/bg
 * Serves the site-wide default wallpaper image (Cloudflare Edge Cache + immutable when versioned)
 * and allows owner-only upload/removal via X-Admin-Key.
 */

import { jsonResp, isAuthorized, authFailDelay } from '../../_shared/auth.js';
import { invalidateSiteDefaultsCache } from '../../_shared/site-defaults-cache.js';
import { consumeRateLimit, tooManyRequests } from '../../_shared/rate-limit.js';

const MAX_BG_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_BG_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);

/* 电脑版 / 手机版各存一张默认壁纸：?profile=mobile 走手机档那个 KV 键。 */
function profileOf(context) {
  const u = new URL(context.request.url);
  return u.searchParams.get('profile') === 'mobile' ? 'mobile' : 'desktop';
}
function bgKey(profile) {
  return profile === 'mobile' ? 'bg_bytes_mobile' : 'bg_bytes';
}
function withSlot(prev, profile, patch) {
  if (profile !== 'mobile') return Object.assign({}, prev || {}, patch);
  /* 手机档自己写了图（上传或删除）就不再是「用电脑版那张」了。 */
  const slot = Object.assign({}, (prev && prev.mobile) || {}, patch, { bgFrom: 'own' });
  return Object.assign({}, prev || {}, { mobile: slot, updatedAt: patch.updatedAt });
}

async function serveBg(context, headOnly) {
  const reqUrl = new URL(context.request.url);
  const hasVer = reqUrl.searchParams.has('v');
  const profile = profileOf(context);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  /* 统一用规范化的 unversioned key（/api/site-defaults/bg[?profile=mobile]），
     与 PUT/DELETE 的失效 key 完全一致；带 v= 的请求也走同一 key，
     避免随机 ?v= 绕过边缘缓存把每次请求都打到 KV。 */
  const cacheKey = cache ? new Request((function () {
    const u = new URL('/api/site-defaults/bg', reqUrl.origin);
    if (profile === 'mobile') u.searchParams.set('profile', 'mobile');
    return u.toString();
  })(), { method: 'GET' }) : null;

  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      return headOnly ? new Response(null, { status: hit.status, headers: hit.headers }) : hit;
    }
  }

  const kv = context.env && context.env.SITE_DEFAULTS;
  if (!kv) return new Response('Not Found', { status: 404 });

  const got = await kv.getWithMetadata(bgKey(profile), 'arrayBuffer');
  if (!got || !got.value) {
    /* 负缓存 30 秒：未配置壁纸的档位被反复请求时不再每次都读 KV。 */
    const nf = new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'public, max-age=30' } });
    if (cache && cacheKey && context.waitUntil) {
      try { context.waitUntil(cache.put(cacheKey, nf.clone())); } catch { }
    }
    return nf;
  }
  const rawCt = (got.metadata && got.metadata.contentType) || 'image/webp';
  const ct = ALLOWED_BG_TYPES.has(rawCt.toLowerCase()) ? rawCt : 'application/octet-stream';
  const cacheControl = hasVer
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=60, stale-while-revalidate=300';

  const res = new Response(got.value, {
    status: 200,
    headers: {
      'Content-Type': ct,
      'Content-Length': String(got.value.byteLength),
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    },
  });

  if (cache && cacheKey && context.waitUntil) {
    context.waitUntil(cache.put(cacheKey, res.clone()));
  }
  return headOnly ? new Response(null, { status: 200, headers: res.headers }) : res;
}

export async function onRequestGet(context) {
  const rl = await consumeRateLimit(context.env, context.request, 'bg-get', 120, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);
  return serveBg(context, false);
}

export async function onRequestHead(context) {
  const rl = await consumeRateLimit(context.env, context.request, 'bg-get', 120, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);
  return serveBg(context, true);
}

export async function onRequestPut(context) {
  const rl = await consumeRateLimit(context.env, context.request, 'site-defaults-admin', 20, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);
  if (!(await isAuthorized(context.request, context.env))) {
    await authFailDelay(200);
    return jsonResp({ ok: false, error: '管理密钥无效或未提供' }, 401);
  }
  const kv = context.env && context.env.SITE_DEFAULTS;
  if (!kv) {
    return jsonResp({ ok: false, error: '未绑定 SITE_DEFAULTS KV 命名空间' }, 500);
  }

  const ct = (context.request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_BG_TYPES.has(ct)) {
    return jsonResp({ ok: false, error: '仅支持 JPEG / PNG / WebP / AVIF 图片格式' }, 400);
  }

  const buf = await context.request.arrayBuffer();
  if (!buf || !buf.byteLength) {
    return jsonResp({ ok: false, error: '图片内容为空' }, 400);
  }
  if (buf.byteLength > MAX_BG_BYTES) {
    return jsonResp({ ok: false, error: '图片过大（上限 10 MB）' }, 413);
  }

  const profile = profileOf(context);
  await kv.put(bgKey(profile), buf, { metadata: { contentType: ct } });

  const bgVersion = Date.now();
  const reqUrl = new URL(context.request.url);
  if (reqUrl.searchParams.get('only') !== '1') {
    let prev = null;
    try {
      prev = await kv.get('defaults', 'json');
    } catch {
      prev = null;
    }
    const next = withSlot(prev, profile, { hasBg: true, bgVersion, updatedAt: bgVersion });
    await kv.put('defaults', JSON.stringify(next));
    await invalidateSiteDefaultsCache(context.waitUntil ? context.waitUntil.bind(context) : null);
  }
  if (typeof caches !== 'undefined' && caches.default) {
    const unversionedUrl = new URL('/api/site-defaults/bg', reqUrl.origin);
    if (profile === 'mobile') unversionedUrl.searchParams.set('profile', 'mobile');
    try { await caches.default.delete(new Request(unversionedUrl.toString(), { method: 'GET' })); } catch { }
  }

  return jsonResp({ ok: true, hasBg: true, bgVersion });
}

export async function onRequestDelete(context) {
  const rl = await consumeRateLimit(context.env, context.request, 'site-defaults-admin', 20, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);
  if (!(await isAuthorized(context.request, context.env))) {
    await authFailDelay(200);
    return jsonResp({ ok: false, error: '管理密钥无效或未提供' }, 401);
  }
  const kv = context.env && context.env.SITE_DEFAULTS;
  if (!kv) {
    return jsonResp({ ok: false, error: '未绑定 SITE_DEFAULTS KV 命名空间' }, 500);
  }

  const profile = profileOf(context);
  await kv.delete(bgKey(profile));
  const reqUrl = new URL(context.request.url);
  if (reqUrl.searchParams.get('only') !== '1') {
    let prev = null;
    try {
      prev = await kv.get('defaults', 'json');
    } catch {
      prev = null;
    }
    if (prev) {
      const next = withSlot(prev, profile, { hasBg: false, bgVersion: 0, updatedAt: Date.now() });
      await kv.put('defaults', JSON.stringify(next));
      await invalidateSiteDefaultsCache(context.waitUntil ? context.waitUntil.bind(context) : null);
    }
  }
  if (typeof caches !== 'undefined' && caches.default) {
    const unversionedUrl = new URL('/api/site-defaults/bg', reqUrl.origin);
    if (profile === 'mobile') unversionedUrl.searchParams.set('profile', 'mobile');
    try { await caches.default.delete(new Request(unversionedUrl.toString(), { method: 'GET' })); } catch { }
  }
  return jsonResp({ ok: true, hasBg: false });
}
