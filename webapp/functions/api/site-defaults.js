/**
 * Cloudflare Pages Function: /api/site-defaults
 * Stores and serves site-wide initial appearance defaults (glass preset, wallpaper metadata,
 * reader theme color) for new visitors. Mutations require owner's X-Admin-Key secret.
 */

import { jsonResp, isAuthorized, authFailDelay } from '../_shared/auth.js';
import { readSiteDefaultsCached, invalidateSiteDefaultsCache } from '../_shared/site-defaults-cache.js';
import { consumeRateLimit, tooManyRequests } from '../_shared/rate-limit.js';

const VALID_READER_BGS = new Set(['ink', 'pine', 'navy', 'clay', 'xuan', 'snow']);
const BAR_TONES = new Set(['auto', 'dark', 'light']);

const ALLOWED_LOOK_KEYS = [
  'bg', 'accent', 'autoAccent', 'darkMode', 'tone',
  'maskRatio', 'cardAlpha', 'scrimBlur',
  'bgZoom', 'bgPosX', 'bgPosY',
  'radius', 'bgSat', 'bgBri', 'bgCont',
  'glassTint', 'wash', 'washA', 'lv',
];

/* 与 desktop/web/ui-appearance.js 的 RANGES 同口径：写入口按同一区间夹住。
   站长页一次手滑（比如把圆角发成 999、底色发成 "undefined"）不该把新访客的界面
   推成乱七八糟的取值 —— 脏值一律丢弃，缺哪个键就沿用上一次发布的值。 */
const LOOK_RANGES = {
  bgZoom: [0, 200], bgPosX: [0, 100], bgPosY: [0, 100],
  maskRatio: [0, 1], cardAlpha: [0, 1], scrimBlur: [0, 40],
  radius: [0, 28], bgSat: [0, 200], bgBri: [40, 160], bgCont: [40, 200],
  washA: [0, 1],
};
const LOOK_HEX_KEYS = new Set(['bg', 'accent', 'glassTint', 'wash']);
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function sanitizeLook(raw, prev) {
  const base = (prev && typeof prev === 'object') ? prev : null;
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const k of ALLOWED_LOOK_KEYS) {
    const v = raw[k];
    if (v === undefined || v === null) continue;
    if (LOOK_HEX_KEYS.has(k)) {
      if (typeof v === 'string' && HEX_RE.test(v.trim())) out[k] = v.trim().toLowerCase();
      continue;
    }
    if (k === 'tone') {
      if (v === 'auto' || v === 'dark' || v === 'light') out[k] = v;
      continue;
    }
    if (k === 'autoAccent' || k === 'darkMode') {
      out[k] = !!v;
      continue;
    }
    const range = LOOK_RANGES[k];
    if (range) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = Math.min(range[1], Math.max(range[0], n));
    }
  }
  /* 这次没发某个键（老版站长页只发一部分字段）就沿用上一次的，别把线上值清掉。 */
  if (base) {
    for (const k of ALLOWED_LOOK_KEYS) {
      if (out[k] === undefined && base[k] !== undefined) out[k] = base[k];
    }
  }
  out.lv = 8;
  return out;
}

/** 播放器上下栏：不透明度 0–1 直接映射，底色只有三档。缺省沿用上一次的值。 */
function barAlphaOf(body, prev) {
  const n = Number(body && body.pdBarAlpha);
  if (Number.isFinite(n)) return Math.min(1, Math.max(0, n));
  const p = Number(prev && prev.pdBarAlpha);
  return Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0;
}

function barToneOf(body, prev) {
  const t = body && body.pdBarTone;
  if (BAR_TONES.has(t)) return t;
  return BAR_TONES.has(prev && prev.pdBarTone) ? prev.pdBarTone : 'auto';
}

export async function onRequestGet(context) {
  const rl = await consumeRateLimit(context.env, context.request, 'site-defaults-get', 120, 60);
  if (!rl.ok) return tooManyRequests(rl.retryAfter);
  const kv = context.env && context.env.SITE_DEFAULTS;
  const reqUrl = new URL(context.request.url);
  const verify = reqUrl.searchParams.get('verify') === '1';
  const waitUntil = context.waitUntil ? context.waitUntil.bind(context) : null;

  if (verify) {
    let doc = null;
    if (kv) {
      try {
        doc = (await readSiteDefaultsCached(kv, waitUntil)) || null;
      } catch {
        doc = null;
      }
    }
    const authed = await isAuthorized(context.request, context.env);
    if (!authed) await authFailDelay(200);
    return jsonResp({ ok: true, authed, defaults: doc || null }, authed ? 200 : 401, 'no-store');
  }

  const doc = await readSiteDefaultsCached(kv, waitUntil);

  return jsonResp(
    { ok: true, defaults: doc || null },
    200,
    'public, max-age=60, stale-while-revalidate=60'
  );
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

  let body;
  try {
    body = await context.request.json();
  } catch {
    return jsonResp({ ok: false, error: '请求体不是有效 JSON' }, 400);
  }

  /* 电脑版 / 手机版两个槽位：?profile=mobile 写手机档，缺省写电脑档。
     两档各存各的，谁也不会把谁顶掉。 */
  const reqUrl = new URL(context.request.url);
  const profile = reqUrl.searchParams.get('profile') === 'mobile' ? 'mobile' : 'desktop';

  let prev = null;
  try {
    prev = await kv.get('defaults', 'json');
  } catch {
    prev = null;
  }
  const base = profile === 'mobile' ? (prev && prev.mobile) : prev;

  const nextLook = sanitizeLook(body && body.look, base && base.look);
  const nextReaderBg = body && typeof body.readerBg === 'string' && VALID_READER_BGS.has(body.readerBg)
    ? body.readerBg
    : ((base && base.readerBg) || 'ink');
  const nextPreset = body && typeof body.presetName === 'string'
    ? body.presetName.slice(0, 40)
    : ((base && base.presetName) || '');

  /* 手机档的壁纸可以明说「用电脑版那张」（bgFrom: 'desktop'）：这时手机档自己没有图，
     hasBg/bgVersion 必须清零，否则手机访客去拿 ?profile=mobile 会 404。 */
  const bgFrom = body && body.bgFrom === 'desktop' ? 'desktop'
    : (body && body.bgFrom === 'own' ? 'own' : null);

  let hasBg = typeof (body && body.hasBg) === 'boolean' ? body.hasBg : Boolean(base && base.hasBg);
  let bgVersion = hasBg
    ? (Number(body && body.bgVersion) || Number(base && base.bgVersion) || 0)
    : 0;
  if (profile === 'mobile' && bgFrom === 'desktop') {
    hasBg = false;
    bgVersion = 0;
  }
  const slot = {
    presetName: nextPreset,
    look: nextLook || (base && base.look) || null,
    readerBg: nextReaderBg,
    pdBarAlpha: barAlphaOf(body, base),
    pdBarTone: barToneOf(body, base),
    hasBg,
    bgVersion,
    updatedAt: Date.now(),
  };
  if (profile === 'mobile') slot.bgFrom = bgFrom || 'own';

  const next = profile === 'mobile'
    ? Object.assign({}, prev || {}, { mobile: slot, updatedAt: Date.now() })
    : Object.assign({}, prev || {}, slot, { updatedAt: Date.now() });

  await kv.put('defaults', JSON.stringify(next));
  await invalidateSiteDefaultsCache(context.waitUntil ? context.waitUntil.bind(context) : null);
  return jsonResp({ ok: true, defaults: next });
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

  /* 只清被点名的那一档：清电脑档不会连带把手机档也清掉。 */
  const reqUrl = new URL(context.request.url);
  const profile = reqUrl.searchParams.get('profile') === 'mobile' ? 'mobile' : 'desktop';

  let prev = null;
  try {
    prev = await kv.get('defaults', 'json');
  } catch {
    prev = null;
  }

  if (profile === 'mobile') {
    await kv.delete('bg_bytes_mobile');
    const next = prev ? Object.assign({}, prev, { mobile: null, updatedAt: Date.now() }) : null;
    if (next) await kv.put('defaults', JSON.stringify(next));
    await invalidateSiteDefaultsCache(context.waitUntil ? context.waitUntil.bind(context) : null);
    return jsonResp({ ok: true, defaults: next });
  }

  await kv.delete('bg_bytes');
  if (prev && prev.mobile) {
    const next = { mobile: prev.mobile, updatedAt: Date.now() };
    await kv.put('defaults', JSON.stringify(next));
    await invalidateSiteDefaultsCache(context.waitUntil ? context.waitUntil.bind(context) : null);
    return jsonResp({ ok: true, defaults: next });
  }
  await kv.delete('defaults');
  await invalidateSiteDefaultsCache(context.waitUntil ? context.waitUntil.bind(context) : null);
  return jsonResp({ ok: true, defaults: null });
}
