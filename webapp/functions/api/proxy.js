/**
 * Cloudflare Pages Function: /api/proxy
 * Same-origin CORS/Referer proxy for online manga & anime sources.
 * Eliminates the need for any browser extension.
 */

import { consumeRateLimit, tooManyRequests } from '../_shared/rate-limit.js';
import {
  PUBLIC_BGM_HOSTS,
  isPublicImgHost,
  loadProxyAllowlist,
  checkProxyTarget,
  isAllowedMediaResponse,
  isKeyPath,
} from '../_shared/proxy-policy.js';

function isBlockedHost(hostname) {
  /* 去掉 IPv6 方括号与尾部点：`localhost.`、`foo.local.` 在 URL 解析后仍带尾点，
     不剥掉就会绕过下面的精确匹配 / 后缀匹配。 */
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '::'
    || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (/^0\./.test(h) || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  const m100 = h.match(/^100\.(\d+)\./);
  if (m100) {
    const n = Number(m100[1]);
    if (n >= 64 && n <= 127) return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172) {
    const n = Number(m172[1]);
    if (n >= 16 && n <= 31) return true;
  }
  if (/^f[cd][0-9a-f]{0,2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) {
    return true;
  }
  const mMapped = h.match(/^::ffff:([0-9a-f:.]+)$/i);
  if (mMapped) {
    if (mMapped[1].includes('.')) return isBlockedHost(mMapped[1]);
    const parts = mMapped[1].split(':');
    if (parts.length === 2) {
      const hi = parseInt(parts[0], 16);
      const lo = parseInt(parts[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isBlockedHost(ipv4);
      }
    }
    return true;
  }
  return false;
}

function safeProxyContentType(raw) {
  const ct = String(raw || 'application/octet-stream').trim();
  const base = ct.split(';')[0].trim().toLowerCase();
  if (base === 'text/html' || base === 'image/svg+xml' || base === 'application/xhtml+xml'
    || base === 'text/javascript' || base === 'application/javascript' || base === 'application/ecmascript') {
    return 'application/octet-stream';
  }
  return ct || 'application/octet-stream';
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function sanitizeHeaders(raw) {
  const out = new Headers();
  const skip = new Set([
    'host', 'content-length', 'connection', 'keep-alive',
    'transfer-encoding', 'upgrade', 'expect',
  ]);
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const lk = String(k || '').toLowerCase();
      if (!lk || skip.has(lk) || lk.startsWith('cf-') || lk.startsWith('x-forwarded-')) continue;
      if (v !== undefined && v !== null) out.set(k, String(v));
    }
  }
  if (!out.has('user-agent')) {
    out.set(
      'user-agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );
  }
  return out;
}


/* 只允许“公开安全”的请求头命中缓存；出现自定义鉴权/会话头（x-*、token、source、
   deviceinfo、cookie、authorization 等）就这一条请求 no-store，避免跨用户串数据。 */
const SAFE_CACHE_HEADER_RE = /^(?:accept|accept-language|accept-encoding|user-agent|referer|content-type|origin|range|if-none-match|if-modified-since|cache-control|pragma|priority|dnt|upgrade-insecure-requests|sec-)/i;
/* 逐跳 / 平台注入头（浏览器与 Cloudflare 必带 host、connection、cf-ray、x-forwarded-* 等）
   不影响上游响应内容，不能因为它们把整层缓存误关。 */
const CACHE_IGNORED_HEADERS = new Set([
  'host', 'connection', 'content-length', 'keep-alive', 'transfer-encoding', 'upgrade',
  'te', 'trailer', 'proxy-authorization', 'proxy-connection', 'expect', 'via', 'cdn-loop',
]);
function hasCustomCacheHeader(headers) {
  if (!headers || typeof headers.keys !== 'function') return false;
  for (const k of headers.keys()) {
    const lk = String(k || '').toLowerCase();
    if (!lk || lk.startsWith(':') || CACHE_IGNORED_HEADERS.has(lk)) continue;
    if (lk.startsWith('cf-') || lk.startsWith('x-forwarded-')) continue;
    if (!SAFE_CACHE_HEADER_RE.test(lk)) return true;
  }
  return false;
}
/* 只把影响响应语义的头算进 POST 缓存 key：User-Agent / Accept-Encoding / sec-* 等
   客户端可随意轮换，算进去等于给爬虫一个免费绕过边缘缓存的开关。 */
const CACHE_KEY_HEADER_RE = /^(?:accept|accept-language|referer|content-type|origin)$/i;
function headerHash(headers) {
  const pairs = [];
  for (const [k, v] of headers.entries()) {
    const lk = String(k || '').toLowerCase();
    if (!CACHE_KEY_HEADER_RE.test(lk)) continue;
    pairs.push(lk + '=' + String(v || '').trim());
  }
  pairs.sort();
  return pairs.join('&');
}

async function fetchWithTimeout(url, init, timeoutMs = 7000) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  return fetch(url, signal ? { ...init, signal } : init);
}

const MAX_PROXY_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_PROXY_BIN_BYTES = 20 * 1024 * 1024;
const MAX_PROXY_GET_BYTES = 64 * 1024 * 1024;
const MAX_PROXY_POST_BODY_CHARS = 512 * 1024;
const ALLOWED_PROXY_METHODS = new Set(['GET', 'POST', 'HEAD']);

/* 流式响应体超过上限时中止并取消上游读取，避免任意大文件被当作免费带宽中继。 */
function limitStream(body, maxBytes) {
  if (!body || typeof body.getReader !== 'function') return body;
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) { controller.close(); return; }
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { }
        const err = new Error('响应体过大');
        err.status = 413;
        controller.error(err);
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

function isSameOriginRequest(request) {
  const reqUrl = new URL(request.url);
  const sfs = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (sfs === 'same-origin') return true;
  if (sfs && sfs !== 'none') return false;
  const origin = request.headers.get('origin');
  if (origin) {
    try { return new URL(origin).origin === reqUrl.origin; } catch { return false; }
  }
  const referer = request.headers.get('referer');
  if (referer) {
    try { return new URL(referer).origin === reqUrl.origin; } catch { return false; }
  }
  return false;
}

async function readBodyWithLimit(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      const err = new Error('响应体过大');
      err.status = 413;
      throw err;
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength) {
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { }
        const err = new Error('响应体过大');
        err.status = 413;
        throw err;
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function fetchFollowingSafeRedirects(parsed, init, timeoutMs = 7000, allow, mediaOnly = false) {
  /* 返回最终落地上下文，供外层按最终路径/最严格策略做鉴权、限长与缓存判定。 */
  let cur = parsed;
  let reqInit = { ...init, redirect: 'manual' };
  let finalPolicy = checkProxyTarget(cur, reqInit.method || 'GET', allow);
  let redirected = false;
  let hopMediaOnly = mediaOnly;
  const ctx = (res) => ({
    response: res,
    finalUrl: cur,
    finalPolicy,
    isKey: isKeyPath(cur.pathname),
    redirected,
    hopMediaOnly,
  });
  for (let hop = 0; hop < 5; hop += 1) {
    const res = await fetchWithTimeout(cur.toString(), reqInit, timeoutMs);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return ctx(res);
      const next = new URL(loc, cur);
      if ((next.protocol !== 'http:' && next.protocol !== 'https:') || isBlockedHost(next.hostname)) {
        throw new Error('重定向目标地址被禁止访问');
      }
      const hopPolicy = checkProxyTarget(next, reqInit.method || 'GET', allow);
      if (!hopPolicy.ok || (mediaOnly && !hopPolicy.mediaOnly)) {
        throw new Error('重定向目标不在代理允许范围内');
      }
      if (next.origin !== cur.origin && reqInit.headers) {
        const stripped = new Headers(reqInit.headers);
        stripped.delete('authorization');
        stripped.delete('cookie');
        reqInit = { ...reqInit, headers: stripped };
      }
      cur = next;
      finalPolicy = hopPolicy;
      hopMediaOnly = hopMediaOnly || hopPolicy.mediaOnly;
      redirected = true;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && reqInit.method === 'POST')) {
        reqInit = { ...reqInit, method: 'GET', body: undefined };
      }
      continue;
    }
    return ctx(res);
  }
  throw new Error('重定向次数过多');
}

async function fetchUpstream(parsed, init, timeoutMs = 7000, allow, mediaOnly = false) {
  try {
    const out = await fetchFollowingSafeRedirects(parsed, init, timeoutMs, allow, mediaOnly);
    const res = out.response;
    const isBgmApi = parsed.hostname.toLowerCase() === 'api.bgm.tv';
    if (res.ok || !isBgmApi || (res.status !== 429 && res.status < 500)) return out;
  } catch (e) {
    if (parsed.hostname.toLowerCase() !== 'api.bgm.tv') throw e;
  }
  const mirror = new URL(parsed.toString());
  mirror.hostname = 'bgmapi.anibt.net';
  return fetchFollowingSafeRedirects(mirror, init, timeoutMs, allow, false);
}

export async function onRequestPost(context) {
  if (!isSameOriginRequest(context.request)) {
    return jsonResp({ ok: false, status: 403, error: '仅限同源调用' }, 403);
  }
  const rl = await consumeRateLimit(context.env, context.request, 'proxy-post', 120, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);
  let rawBody;
  try {
    rawBody = await context.request.text();
  } catch {
    return jsonResp({ ok: false, status: 400, error: '请求体不是有效 JSON' }, 400);
  }
  if (rawBody.length > MAX_PROXY_POST_BODY_CHARS) {
    return jsonResp({ ok: false, status: 413, error: '请求体过大' }, 413);
  }
  let spec;
  try {
    spec = JSON.parse(rawBody);
  } catch {
    return jsonResp({ ok: false, status: 400, error: '请求体不是有效 JSON' }, 400);
  }

  const targetUrl = String((spec && spec.url) || '').trim();
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return jsonResp({ ok: false, status: 400, error: '无效的目标地址' }, 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return jsonResp({ ok: false, status: 400, error: '仅支持 http/https 协议' }, 400);
  }
  if (isBlockedHost(parsed.hostname)) {
    return jsonResp({ ok: false, status: 403, error: '禁止访问内网或本机地址' }, 403);
  }

  const method = String((spec && spec.method) || 'GET').toUpperCase();
  if (!ALLOWED_PROXY_METHODS.has(method)) {
    return jsonResp({ ok: false, status: 405, error: '不支持的请求方法' }, 405);
  }
  const allow = await loadProxyAllowlist(context.env);
  const policy = checkProxyTarget(parsed, method, allow);
  if (!policy.ok || policy.mediaOnly) {
    return jsonResp({ ok: false, error: '目标域名不在代理白名单内（自定义源请在 Pages 环境变量 PROXY_EXTRA_HOSTS 中添加）' }, 403);
  }
  const headers = sanitizeHeaders(spec && spec.headers);
  const responseType = (spec && spec.responseType) === 'binary' ? 'binary' : 'text';

  const init = {
    method,
    headers,
    redirect: 'manual',
  };
  if (method !== 'GET' && method !== 'HEAD' && spec && spec.body !== undefined && spec.body !== null) {
    init.body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
  }

  const hostLowerPost = parsed.hostname.toLowerCase();
  /* POST 边缘缓存只对公开的 BGM/弹幕域名开放：任意第三方 POST 响应不进共享缓存，
     避免爬虫用随机 URL 灌满边缘缓存或跨用户串数据。 */
  const canEdgeCache = method === 'GET' && responseType === 'text'
    && PUBLIC_BGM_HOSTS.has(hostLowerPost)
    && !hasCustomCacheHeader(headers);
  const cache = (canEdgeCache && typeof caches !== 'undefined') ? caches.default : null;
  const cacheKey = cache
    ? new Request(`https://manganest.internal/proxy-post-cache?u=${encodeURIComponent(parsed.toString())}&h=${encodeURIComponent(headerHash(headers))}`, { method: 'GET' })
    : null;
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch { }
  }
  if (canEdgeCache && PUBLIC_BGM_HOSTS.has(hostLowerPost)) {
    init.cf = { cacheEverything: true, cacheTtl: 120 };
  }

  try {
    const upstreamCtx = await fetchUpstream(parsed, init, 7000, allow, false);
    const upstream = upstreamCtx.response;
    if (responseType === 'binary') {
      const ct = safeProxyContentType(upstream.headers.get('content-type'));
      const bytes = await readBodyWithLimit(upstream, MAX_PROXY_BIN_BYTES);
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': ct,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'X-Proxy-Ok': upstream.ok ? '1' : '0',
          'X-Proxy-Status': String(upstream.status),
          'X-Proxy-Url': upstream.url || parsed.toString(),
          'Cache-Control': 'private, max-age=300',
        },
      });
    }

    const outHeaders = {};
    upstream.headers.forEach((v, k) => {
      const lk = String(k || '').toLowerCase();
      /* 会话/敏感响应头不进缓存也不回给客户端。 */
      if (lk === 'set-cookie' || lk === 'set-cookie2') return;
      outHeaders[k] = v;
    });
    const rawBytes = await readBodyWithLimit(upstream, MAX_PROXY_TEXT_BYTES);
    const text = new TextDecoder().decode(rawBytes);
    const outRes = new Response(JSON.stringify({
      ok: upstream.ok,
      status: upstream.status,
      headers: outHeaders,
      text,
      url: upstream.url || parsed.toString(),
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': (canEdgeCache && upstream.ok) ? 'public, max-age=120' : 'no-store',
      },
    });
    if (cache && cacheKey && upstream.ok && rawBytes.byteLength <= 1024 * 1024 && context.waitUntil) {
      context.waitUntil(cache.put(cacheKey, outRes.clone()));
    }
    return outRes;
  } catch (e) {
    const st = (e && e.status === 413) ? 413 : 502;
    return jsonResp({
      ok: false,
      status: st === 413 ? 413 : 0,
      error: '代理请求失败：' + String((e && e.message) || e),
      text: '',
      headers: {},
    }, st);
  }
}

export async function onRequestGet(context) {
  if (!isSameOriginRequest(context.request)) {
    return jsonResp({ ok: false, error: '仅限同源调用' }, 403);
  }
  const reqUrl = new URL(context.request.url);
  const targetUrl = (reqUrl.searchParams.get('u') || '').trim();
  const referer = (reqUrl.searchParams.get('r') || '').trim();
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return jsonResp({ ok: false, error: '无效的目标地址' }, 400);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || isBlockedHost(parsed.hostname)) {
    return jsonResp({ ok: false, error: '禁止访问该地址' }, 403);
  }
  const headers = sanitizeHeaders(referer ? { Referer: referer } : {});
  const range = context.request.headers.get('range');
  if (range) headers.set('range', range);
  const hostLower = parsed.hostname.toLowerCase();
  const isKey = isKeyPath(parsed.pathname);
  const isBgmPublic = PUBLIC_BGM_HOSTS.has(hostLower) && !range && !isKey;
  const isImg = !isKey && (/\.(?:jpe?g|png|webp|gif|avif|ico)(\?|$)/i.test(parsed.pathname) || hostLower === 'lain.bgm.tv');
  const isMediaSeg = !range && !isKey && /\.(?:ts|m4s)(\?|$)/i.test(parsed.pathname);
  /* GET 只把 Referer / Range 转发给上游，其余客户端头不参与请求；按真正转发的头判断，
     避免 host / connection / cf-* 等平台头把整层缓存误关。 */
  const canCacheGet = (isBgmPublic || (isImg && !range && isPublicImgHost(hostLower)))
    && !hasCustomCacheHeader(headers);
  const cache = (canCacheGet && typeof caches !== 'undefined') ? caches.default : null;
  /* key 只由规范化后的目标地址与真正转发的 Referer 组成：忽略多余的随机查询参数，
     防止爬虫加 &x=rand 绕过边缘缓存。 */
  const cacheKey = cache ? new Request((function () {
    const u = new URL('https://manganest.internal/proxy-get-cache');
    u.searchParams.set('u', parsed.toString());
    if (referer) u.searchParams.set('r', referer);
    return u.toString();
  })(), { method: 'GET' }) : null;
  /* 先查边缘缓存：命中静态公共图床/BGM 缓存的直接秒回（0 KV、0 限流计数），
     避免几十张封面同时在冷 isolate 里排队查 KV 白名单或顶爆共享限流。
     cacheKey 非空仅由上面的静态白名单决定，cache.put 也只写这类地址，安全边界不变。 */
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch { }
  }
  /* 图片与文本 API 分开限流额度：图片天然一屏几十张，单独给 1500/min 池，不再挤占 300/min 的 API 池。 */
  const rl = await consumeRateLimit(context.env, context.request, isImg ? 'proxy-img' : 'proxy-get', isImg ? 1500 : 300, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);
  const allow = await loadProxyAllowlist(context.env);
  const policy = checkProxyTarget(parsed, 'GET', allow);
  if (!policy.ok) {
    return jsonResp({ ok: false, error: '目标域名不在代理白名单内（自定义源请在 Pages 环境变量 PROXY_EXTRA_HOSTS 中添加）' }, 403);
  }
  const fetchInit = { method: 'GET', headers, redirect: 'manual' };
  const isLongCacheHost = hostLower === 'cdn.jsdelivr.net';
  if (isBgmPublic) {
    fetchInit.cf = { cacheEverything: true, cacheTtl: (isLongCacheHost || isImg) ? 86400 : 600 };
  } else if (isImg && !range && isPublicImgHost(hostLower)) {
    fetchInit.cf = { cacheEverything: true, cacheTtl: 3600 };
  } else if (isMediaSeg && !policy.mediaOnly) {
    fetchInit.cf = { cacheEverything: true, cacheTtl: 3600 };
  }
  try {
    const upstreamCtx = await fetchUpstream(parsed, fetchInit, isBgmPublic ? 7000 : 20000, allow, policy.mediaOnly);
    const upstream = upstreamCtx.response;
    const finalPathname = upstreamCtx.finalUrl ? upstreamCtx.finalUrl.pathname : parsed.pathname;
    const finalPolicy = upstreamCtx.finalPolicy || policy;
    const finalIsKey = isKeyPath(finalPathname);
    const effIsKey = isKey || finalIsKey || Boolean(upstreamCtx.isKey);
    const effMediaOnly = policy.mediaOnly || finalPolicy.mediaOnly || Boolean(upstreamCtx.hopMediaOnly);
    const didRedirect = Boolean(upstreamCtx.redirected) || Boolean(upstream.url && upstream.url !== parsed.toString());
    if (effMediaOnly && !isAllowedMediaResponse(finalPathname, upstream.headers.get('content-type'))) {
      try { await upstream.body?.cancel?.(); } catch { }
      return jsonResp({ ok: false, status: 403, error: '非媒体类型的响应禁止经媒体通道转发' }, 403);
    }
    const cacheHeader = (effIsKey || effMediaOnly || didRedirect) ? 'no-store' : !canCacheGet ? 'no-store'
      : isBgmPublic
      ? ((isLongCacheHost || isImg) ? 'public, max-age=86400, stale-while-revalidate=604800' : 'public, max-age=600, stale-while-revalidate=3600')
      : ((isImg && !range) ? 'public, max-age=3600, stale-while-revalidate=86400' : 'private, max-age=600');
    const outHeaders = new Headers({
      'Content-Type': safeProxyContentType(upstream.headers.get('content-type')),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': cacheHeader,
    });
    for (const h of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const v = upstream.headers.get(h);
      if (v) outHeaders.set(h, v);
    }
    if (effIsKey) {
      const keyBytes = await readBodyWithLimit(upstream, 1024);
      outHeaders.set('content-length', String(keyBytes.byteLength));
      return new Response(keyBytes, { status: upstream.status, headers: outHeaders });
    }
    const maxGetBytes = MAX_PROXY_GET_BYTES;
    const declaredLen = Number(upstream.headers.get('content-length'));
    if (Number.isFinite(declaredLen) && declaredLen > maxGetBytes) {
      try { await upstream.body?.cancel?.(); } catch { }
      return jsonResp({ ok: false, status: 413, error: '响应体过大' }, 413);
    }
    const outRes = new Response(limitStream(upstream.body, maxGetBytes), {
      status: upstream.status,
      headers: outHeaders,
    });
    if (cache && cacheKey && upstream.ok && !didRedirect && !effIsKey && context.waitUntil) {
      context.waitUntil(cache.put(cacheKey, outRes.clone()));
    }
    return outRes;
  } catch (e) {
    const st = (e && e.status === 413) ? 413 : 502;
    return jsonResp({ ok: false, error: String((e && e.message) || e) }, st);
  }
}
