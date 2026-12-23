/**
 * Cloudflare Pages Function: /enhance/current/*
 *
 * 插帧包（清单 enhance.json + 各后端 zip）的静态下载入口，对象存放在 R2 桶
 * （绑定名 ENHANCE）。桌面端下载器会先用 `Range: bytes=0-0` 探长度，再分 8 段
 * 并行拉取，所以这里必须原样支持 Range / 206 / Content-Range。
 */

import { consumeRateLimit, tooManyRequests } from '../../_shared/rate-limit.js';

const PREFIX = 'enhance/current/';

function contentTypeOf(key) {
  if (key.endsWith('.json')) return 'application/json; charset=utf-8';
  if (key.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function notFound() {
  return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' },
    });
  }
  const rl = await consumeRateLimit(env, request, 'enhance', 240, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);

  const url = new URL(request.url);
  if (!url.pathname.startsWith('/' + PREFIX)) return notFound();
  let key;
  try {
    key = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return notFound();
  }
  if (key.includes('..') || key.includes('\\')) return notFound();

  const bucket = env.ENHANCE;
  if (!bucket) return new Response('Enhance bucket is not bound', { status: 503 });

  const head = await bucket.head(key);
  if (!head) return notFound();

  const total = head.size;
  const baseHeaders = {
    'Content-Type': contentTypeOf(key),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': key.endsWith('.json')
      ? 'public, max-age=60'
      : 'public, max-age=86400',
    'ETag': head.httpEtag || '',
  };

  const rangeHeader = request.headers.get('range');
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store' },
      });
    }
    let offset;
    let length;
    if (m[1] === '') {
      const suffix = Number(m[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store' },
        });
      }
      length = Math.min(suffix, total);
      offset = total - length;
    } else {
      offset = Number(m[1]);
      if (!Number.isFinite(offset) || offset >= total) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store' },
        });
      }
      if (m[2] === '') {
        length = total - offset;
      } else {
        const end = Number(m[2]);
        if (!Number.isFinite(end) || end < offset) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store' },
          });
        }
        length = Math.min(end, total - 1) - offset + 1;
      }
    }
    const headers = new Headers(baseHeaders);
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${total}`);
    headers.set('Content-Length', String(length));
    /* HEAD 只需要 head() 元数据，不能再 get() 整段对象白付一次 R2 操作。 */
    if (method === 'HEAD') return new Response(null, { status: 206, headers });
    const obj = await bucket.get(key, { range: { offset, length } });
    if (!obj) return notFound();
    return new Response(obj.body, { status: 206, headers });
  }

  const headers = new Headers(baseHeaders);
  headers.set('Content-Length', String(total));
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  const obj = await bucket.get(key);
  if (!obj) return notFound();
  return new Response(obj.body, { status: 200, headers });
}
