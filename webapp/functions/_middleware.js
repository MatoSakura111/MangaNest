/**
 * Cloudflare Pages Middleware for `/` and `/index.html`.
 * Injects KV-stored `SITE_DEFAULTS` synchronously into `<head>` as `window.MH_SITE_DEFAULTS`
 * so the frame-0 boot veil matches the owner's chosen glass preset even for first-time/Incognito visitors.
 * Uses isolate memory cache + KV edge cacheTtl + parallel asset fetch to minimize TTFB.
 */

import { readSiteDefaultsCached } from './_shared/site-defaults-cache.js';

export async function onRequest(context) {
  const req = context.request;
  if (req.method !== 'GET') return context.next();

  const url = new URL(req.url);
  if (url.pathname !== '/' && url.pathname !== '/index.html') {
    return context.next();
  }

  const kv = context.env && context.env.SITE_DEFAULTS;
  const waitUntil = context.waitUntil ? context.waitUntil.bind(context) : null;
  const [res, defaults] = await Promise.all([
    context.next(),
    readSiteDefaultsCached(kv, waitUntil),
  ]);

  const ct = res.headers.get('content-type') || '';
  if (!res.ok || !ct.includes('text/html')) {
    return res;
  }
  /* KV 读取异常返回 undefined：这次不注入（客户端会走 /api/site-defaults 兜底），
     只有确认拿到 null 才注入 null。 */
  if (defaults === undefined) return res;

  const safeJson = JSON.stringify(defaults || null).replace(/</g, '\\u003c');
  const scriptTag = `<script>window.MH_SITE_DEFAULTS=${safeJson};</script>`;
  const headers = new Headers(res.headers);
  headers.set('Cache-Control', 'no-cache');
  headers.delete('content-length');
  /* body 已被改写：保留源站 ETag/Last-Modified 会让条件请求 304 复用旧注入 HTML。 */
  headers.delete('etag');
  headers.delete('last-modified');

  if (typeof HTMLRewriter !== 'undefined') {
    const outRes = new Response(res.body, { status: res.status, headers });
    return new HTMLRewriter()
      .on('head', {
        element(el) {
          el.append(scriptTag, { html: true });
        },
      })
      .transform(outRes);
  }

  const html = await res.text();
  const idx = html.indexOf('</head>');
  const patched = idx >= 0 ? (html.slice(0, idx) + scriptTag + '\n' + html.slice(idx)) : html;
  return new Response(patched, { status: res.status, headers });
}
