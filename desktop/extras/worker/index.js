/**
 * Telegram 图片转发 Worker（多 bot 版）
 *
 * 作用：把 Telegram 频道里的图片，以 200 + image/* 转发出去。
 *   GET /i/<file_id>              → 图片二进制（走 main bot，兼容旧用法）
 *   GET /i/<botKey>/<file_id>     → 图片二进制（走指定 bot）
 *   GET /health                   → 配置自检（多 bot 分组）
 *   GET /selftest                 → 端到端自检：每个 bot 各传一张测试图并读回
 *   GET /selftest?raw=1           → 全部成功时直接返回 main 的那张图
 *
 * bot 配置（二选一，TG_BOTS 优先）：
 *   TG_BOTS       JSON，如 {"main":"123:AA...","alt2":"456:BB..."}
 *   TG_BOT_TOKEN  旧版单 bot 变量 → 视为 {"main": <值>}（完全兼容）
 *   TG_CHAT_ID    频道 id，形如 -100xxxxxxxxxx（selftest 用）
 *
 * ⚠ file_id 是 per-bot 的：bot A 传的图，bot B 拿这个 file_id 调 getFile
 *   会失败。用错 bot 时本 Worker 回 502 并给出可读提示。
 */

const CACHE_SECONDS = 60 * 60 * 24 * 365;   // 图片内容不变，缓存一年

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif',
};

/** Telegram 对 sendDocument 发的东西常回 application/octet-stream，
 *  这里按文件名后缀补齐正确的图片类型，否则 Telegraph 不会当图片渲染。 */
function contentTypeFor(upstream, name) {
  const ct = String(upstream || '').toLowerCase();
  if (ct.startsWith('image/')) return upstream;
  const ext = String(name || '').split('.').pop().toLowerCase();
  return MIME_BY_EXT[ext] || 'image/jpeg';
}

// 1x1 红点 PNG，用于自检
const TEST_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** 解析 bot 配置。TG_BOTS（JSON 对象）优先；否则回落旧 TG_BOT_TOKEN（视为 main）。 */
function parseBots(env) {
  const raw = String(env.TG_BOTS || '').trim();
  if (raw) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const bots = {};
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string' && v.trim()) bots[k] = v.trim();
        }
        return { bots, parseError: '' };
      }
      return { bots: {}, parseError: 'TG_BOTS 不是 JSON 对象' };
    } catch (e) {
      return { bots: {}, parseError: 'TG_BOTS 不是合法 JSON：' + String(e).slice(0, 80) };
    }
  }
  const old = String(env.TG_BOT_TOKEN || '').trim();
  if (old) return { bots: { main: old }, parseError: '' };
  return { bots: {}, parseError: '' };
}

function api(env, token, method) {
  return `https://api.telegram.org/bot${token}/${method}`;
}

async function tgPost(env, token, method, body) {
  const r = await fetch(api(env, token, method), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}

/** 把 file_id 变成 200 + image/* 的响应。botKey 用于报错提示。 */
async function serveFile(env, token, botKey, fileId, name) {
  const body = await tgPost(env, token, 'getFile', { file_id: fileId });
  if (!body.ok) {
    const desc = String(body.description || '');
    const hint = desc.includes('file identifier')
      ? `这个 file_id 不属于 bot ${botKey}`
      : (desc.includes('Unauthorized')
        ? `bot ${botKey} 的 token 无效`
        : '');
    return json({ ok: false, stage: 'getFile', error: body.description, hint, botKey }, 502);
  }
  const img = await fetch(
    `https://api.telegram.org/file/bot${token}/${body.result.file_path}`);
  if (!img.ok) {
    return json({ ok: false, stage: 'download', status: img.status, botKey }, 502);
  }
  const headers = new Headers();
  headers.set('Content-Type', contentTypeFor(img.headers.get('content-type'), name));
  headers.set('Cache-Control', `public, max-age=${CACHE_SECONDS}, immutable`);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Content-Disposition', `inline${name ? `; filename="${name}"` : ''}`);
  return new Response(img.body, { status: 200, headers });
}

/** 单个 bot 的端到端自检：传 1x1 图 → 读回。 */
async function selftestOne(env, botKey, token) {
  try {
    const bin = atob(TEST_PNG_B64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(bin.length - 1 - i ? i : i);
    const form = new FormData();
    form.append('chat_id', env.TG_CHAT_ID || '');
    form.append('document', new Blob([bytes], { type: 'image/png' }), 'worker-selftest.png');
    let sent;
    try {
      const r = await fetch(api(env, token, 'sendDocument'), { method: 'POST', body: form });
      sent = await r.json();
    } catch (e) {
      return { ok: false, step: 'sendDocument', error: String(e) };
    }
    if (!sent.ok) {
      return { ok: false, step: 'sendDocument', error: sent.description };
    }
    const fileId = (sent.result.document || {}).file_id;
    const served = await serveFile(env, token, botKey, fileId, 'worker-selftest.png');
    const back = served.headers.get('content-type');
    const readOk = served.status === 200 && String(back).startsWith('image/');
    const fileUrl = botKey === 'main' ? `/i/${fileId}` : `/i/${botKey}/${fileId}`;
    return {
      ok: readOk, messageId: sent.result.message_id, fileUrl,
      readBack: { status: served.status, contentType: back },
    };
  } catch (e) {
    return { ok: false, step: 'selftest', error: String(e).slice(0, 160) };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const { bots, parseError } = parseBots(env);
    const keys = Object.keys(bots);

    if (url.pathname === '/health') {
      return json({
        ok: true,
        hasToken: keys.length > 0,
        hasChat: !!env.TG_CHAT_ID,
        bots: Object.fromEntries(keys.map(k => [k, true])),
        ...(parseError ? { botsParseError: parseError } : {}),
        time: new Date().toISOString(),
      });
    }

    // 端到端自检：每个 bot 各传一张测试图，再读回来
    if (url.pathname === '/selftest') {
      if (!keys.length) {
        return json({ ok: false, error: '未配置任何 bot（TG_BOTS 或 TG_BOT_TOKEN）' }, 500);
      }
      const results = {};
      let allOk = true;
      for (const key of keys) {
        const r = await selftestOne(env, key, bots[key]);
        results[key] = r;
        if (!r.ok) allOk = false;
      }
      if (url.searchParams.get('raw') === '1' && allOk && results.main) {
        const fid = (results.main.fileUrl || '').split('/').pop();
        return serveFile(env, bots.main, 'main', fid, 'worker-selftest.png');
      }
      return json({
        ok: allOk,
        step: 'done',
        results,
        hint: allOk
          ? '链路正常：每个 bot 都能存进频道并读回来。'
          : '有 bot 未通过，请看 results 里对应组的 error/hint。',
      });
    }

    // /i/<file_id> 与 /i/<botKey>/<file_id>
    let botKey = 'main';
    let fileId = '';
    if (parts[0] === 'i' && parts.length === 2) {
      fileId = parts[1];
    } else if (parts[0] === 'i' && parts.length === 3) {
      botKey = parts[1];
      fileId = parts[2];
      if (!bots[botKey]) {
        return json({ ok: false, error: `未配置 bot ${botKey}`, available: keys }, 404);
      }
    } else {
      return json({ ok: false, error: '用法：GET /i/<file_id> 或 /i/<botKey>/<file_id>，自检见 /health 与 /selftest' }, 404);
    }
    if (!bots[botKey]) {
      return json({ ok: false, error: '未配置任何 bot（TG_BOTS 或 TG_BOT_TOKEN）' }, 500);
    }
    return serveFile(env, bots[botKey], botKey, decodeURIComponent(fileId), url.searchParams.get('name'));
  },
};
