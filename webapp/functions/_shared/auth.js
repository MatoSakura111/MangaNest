/**
 * Shared authentication and JSON response helpers for Cloudflare Pages Functions.
 */

export function jsonResp(data, status = 200, cacheControl = 'no-store') {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
    },
  });
}

async function sha256Bytes(str) {
  const buf = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return new Uint8Array(digest);
}

export async function timingSafeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ha = await sha256Bytes(sa);
  const hb = await sha256Bytes(sb);
  let diff = 0;
  for (let i = 0; i < ha.length; i += 1) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

export async function isAuthorized(request, env) {
  const expected = env && env.ADMIN_KEY;
  if (!expected) return false;
  const given = (request && request.headers && request.headers.get('x-admin-key')) || '';
  return timingSafeEqual(given.trim(), String(expected).trim());
}

export function authFailDelay(ms = 200) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
