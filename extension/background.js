/**
 * Manifest V3 service worker for MangaNest Web CORS bridge.
 *
 * Security invariants:
 *   - 只代发 http/https 公网地址：拒绝回环/私网/CGNAT/链路本地/IPv6 ULA/映射地址（SSRF）。
 *   - 来源授权：默认只认 manganest-web.pages.dev 与本机默认端口 8790；
 *     其它本机端口（如本地临时测试页）与外部域名必须由用户在扩展弹窗显式添加完整 Origin。
 *   - 目标授权：默认放行内置源后缀清单（target-allowlist.js）+ HLS 媒体能力路径，
 *     或用户弹窗显式添加的目标域名（storage.allowedTargetHosts）。
 *   - 体量与类型边界：文本响应 ≤8MB、二进制/base64 原始字节 ≤20MB，超限即中止上游流；
 *     非白名单媒体通道禁止返回网页/JSON/SVG。凭证一律 omit，不落盘不缓存。
 */

importScripts('./target-allowlist.js');

const PRIVATE_HOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+|169\.254\.\d+\.\d+|\[?::|\[?f[cd][0-9a-f]{2}:|\[?fe[89ab][0-9a-f]:|.*\.local\.?$|.*\.internal\.?$|.*\.localhost\.?$|ip6-localhost|ip6-loopback)/i;
const REBIND_DNS_RE = /(?:^|\.)(?:nip\.io|sslip\.io|xip\.io|lvh\.me)$/i;
const ALLOWED_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent', 'x-requested-with']);
const DEFAULT_ORIGINS = new Set(['https://manganest-web.pages.dev']);
const DEFAULT_LOOPBACK_ORIGINS = new Set(['http://127.0.0.1:8790', 'http://localhost:8790']);
const CUSTOM_SCRIPT_ID = 'manganest-custom-origins';
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_BIN_BYTES = 20 * 1024 * 1024;
let nextRuleId = 1000;

function normalizeHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function hostMatchesSuffix(hostname, suffix) {
  const h = normalizeHost(hostname);
  const s = normalizeHost(suffix);
  return !!h && !!s && (h === s || h.endsWith('.' + s));
}

function isPublicHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (PRIVATE_HOST_RE.test(parsed.hostname)) return false;
  return true;
}

function isOriginAllowedSync(origin, customOrigins) {
  if (!origin) return false;
  const o = String(origin);
  if (DEFAULT_ORIGINS.has(o) || DEFAULT_LOOPBACK_ORIGINS.has(o)) return true;
  return Array.isArray(customOrigins) && customOrigins.includes(o);
}

async function isOriginAllowed(origin) {
  const stored = await chrome.storage.local.get({ allowedOrigins: [] });
  return isOriginAllowedSync(origin, stored.allowedOrigins);
}

function isMediaPath(pathname) {
  return /\.(?:m3u8|ts|m4s|mp4|aac)$/i.test(String(pathname || ''));
}

function isAllowedMediaContentType(raw) {
  const ct = String(raw || '').split(';')[0].trim().toLowerCase();
  if (!ct) return false;
  if (/^(?:video|audio)\//.test(ct)) return true;
  return ct === 'application/octet-stream'
    || ct === 'binary/octet-stream'
    || ct === 'application/vnd.apple.mpegurl'
    || ct === 'application/x-mpegurl'
    || ct === 'audio/mpegurl';
}

function checkTargetAllowedSync(rawUrl, method, customTargetHosts) {
  if (!isPublicHttpUrl(rawUrl)) return { ok: false, mediaOnly: false, reason: '拒绝访问非公网 HTTP/HTTPS 地址' };
  const u = new URL(rawUrl);
  const h = normalizeHost(u.hostname);
  if (REBIND_DNS_RE.test(h)) return { ok: false, mediaOnly: false, reason: '禁止解析重绑定域后缀' };
  const custom = Array.isArray(customTargetHosts) ? customTargetHosts : [];
  for (const list of [MH_EXT_TARGET_SUFFIXES, custom]) {
    for (const s of list) {
      if (hostMatchesSuffix(h, s)) return { ok: true, mediaOnly: false, reason: '' };
    }
  }
  if (method !== 'POST' && isMediaPath(u.pathname)) {
    return { ok: true, mediaOnly: true, reason: '' };
  }
  return { ok: false, mediaOnly: false, reason: '目标域名不在扩展白名单内（自定义源请在扩展弹窗添加目标域名）' };
}

async function syncCustomScripts() {
  if (!chrome.scripting || !chrome.scripting.registerContentScripts) return;
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [CUSTOM_SCRIPT_ID] }).catch(() => {});
    const { allowedOrigins } = await chrome.storage.local.get({ allowedOrigins: [] });
    const origins = Array.from(DEFAULT_LOOPBACK_ORIGINS).concat(Array.isArray(allowedOrigins) ? allowedOrigins : []);
    const matches = origins
      .filter((o) => /^https?:\/\//i.test(o))
      .map((o) => o.replace(/\/+$/, '') + '/*');
    if (matches.length) {
      await chrome.scripting.registerContentScripts([{
        id: CUSTOM_SCRIPT_ID,
        matches: Array.from(new Set(matches)),
        js: ['content.js'],
        runAt: 'document_start',
        persistAcrossSessions: true,
      }]);
    }
  } catch {
    // Ignore permission errors if optional host access wasn't granted yet
  }
}

if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(syncCustomScripts);
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(syncCustomScripts);
syncCustomScripts();

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function readBodyWithLimit(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch { }
    throw new Error('上游响应超过扩展体量上限');
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error('上游响应超过扩展体量上限');
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength) {
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { }
        throw new Error('上游响应超过扩展体量上限');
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

async function fetchWithSsrGuard(url, init, referer, originHdr, customTargetHosts) {
  // 每跳按当前目标 URL 单独下发带 Referer/Origin 的 session 规则：
  // condition.tabIds=[-1] 只命中扩展后台发起的请求，urlFilter 精确到该跳完整 href，避免污染其它标签页。
  const dnr = chrome.declarativeNetRequest;
  const canDnr = !!(referer || originHdr) && !!dnr && !!dnr.updateSessionRules;
  const reqHeaders = [];
  if (referer) reqHeaders.push({ header: 'Referer', operation: 'set', value: referer });
  if (originHdr) reqHeaders.push({ header: 'Origin', operation: 'set', value: originHdr });
  const usedRuleIds = new Set();
  let activeRuleId = 0;
  const applyRuleForHop = async (hopUrl) => {
    if (!canDnr) return;
    let urlFilter = '|http*';
    try { const u = new URL(hopUrl); u.hash = ''; urlFilter = '|' + u.href; } catch { /* 保持兜底 */ }
    const ruleId = nextRuleId++;
    if (nextRuleId > 900000) nextRuleId = 1000;
    const removeRuleIds = activeRuleId ? [activeRuleId] : [];
    await dnr.updateSessionRules({
      removeRuleIds,
      addRules: [{
        id: ruleId,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: reqHeaders },
        condition: { tabIds: [-1], urlFilter, resourceTypes: ['xmlhttprequest', 'other'] },
      }],
    }).then(() => {
      usedRuleIds.add(ruleId);
      activeRuleId = ruleId;
    }).catch(() => {});
  };
  try {
    let curUrl = url;
    let curMethod = init.method;
    let curBody = init.body;
    for (let hop = 0; hop <= 5; hop++) {
      const policy = checkTargetAllowedSync(curUrl, curMethod, customTargetHosts);
      if (!policy.ok) throw new Error(policy.reason || '目标地址被扩展拒绝');
      await applyRuleForHop(curUrl);
      const res = await fetch(curUrl, {
        method: curMethod,
        headers: init.headers,
        body: curBody,
        credentials: 'omit',
        redirect: 'manual',
        signal: AbortSignal.timeout(20000),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) return { res, policy };
        if (hop === 5) throw new Error('重定向次数过多');
        curUrl = new URL(loc, curUrl).href;
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          curMethod = 'GET';
          curBody = undefined;
        }
        continue;
      }
      if (policy.mediaOnly && !isAllowedMediaContentType(res.headers.get('content-type'))) {
        throw new Error('媒体通道禁止返回非媒体类型');
      }
      return { res, policy };
    }
    throw new Error('重定向次数过多');
  } finally {
    if (usedRuleIds.size && dnr && dnr.updateSessionRules) {
      await dnr.updateSessionRules({ removeRuleIds: Array.from(usedRuleIds) }).catch(() => {});
      usedRuleIds.clear();
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === 'MANGANEST_SYNC_ORIGINS') {
    syncCustomScripts().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  if (!message || message.type !== 'MANGANEST_BG_FETCH') return false;

  (async () => {
    const senderOrigin = sender.origin || (sender.tab && sender.tab.url ? new URL(sender.tab.url).origin : '');
    if (!(await isOriginAllowed(senderOrigin))) {
      sendResponse({ error: `来源未授权：${senderOrigin}` });
      return;
    }

    const req = message.request || {};
    const method = String(req.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const stored = await chrome.storage.local.get({ allowedTargetHosts: [] });
    const policy = checkTargetAllowedSync(req.url, method, stored.allowedTargetHosts);
    if (!policy.ok) {
      sendResponse({ error: policy.reason });
      return;
    }

    const safeHeaders = {};
    let referer = '';
    let originHdr = '';
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lk = String(k).toLowerCase();
      if (lk === 'referer') referer = String(v);
      else if (lk === 'origin') originHdr = String(v);
      else if (ALLOWED_HEADERS.has(lk)) safeHeaders[k] = String(v);
    }

    const { res } = await fetchWithSsrGuard(req.url, {
      method,
      headers: safeHeaders,
      body: method === 'POST' ? req.body : undefined,
    }, referer, originHdr, stored.allowedTargetHosts);

    const headersObj = Object.fromEntries(res.headers.entries());
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const basePayload = {
      ok: res.ok,
      status: res.status,
      headers: headersObj,
      contentType,
      url: res.url || req.url,
    };

    if (req.responseType === 'base64') {
      const buf = await readBodyWithLimit(res, MAX_BIN_BYTES);
      sendResponse({ payload: Object.assign(basePayload, { base64: arrayBufferToBase64(buf.buffer) }) });
    } else {
      const bytes = await readBodyWithLimit(res, MAX_TEXT_BYTES);
      const text = new TextDecoder().decode(bytes);
      sendResponse({ payload: Object.assign(basePayload, { text }) });
    }
  })().catch((err) => {
    sendResponse({ error: String(err && err.message ? err.message : err) });
  });

  return true;
});
