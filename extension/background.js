/**
 * Manifest V3 service worker for MangaNest Web CORS bridge.
 *
 * Security invariants:
 *   - Only allows http/https public destinations; blocks loopback/private network hosts (SSRF guard).
 *   - Enforces origin allowlist (default: manganest-web.pages.dev, localhost, 127.0.0.1, plus user-added domains).
 *   - Never touches local files or local ports.
 */

/* 私网/本机/保留段：IPv4 回环/0/8/10/8/CGNAT 100.64/10/172.16/12/192.168/16/169.254/16，
   IPv6 未指定与回环（:: 开头，含 ::1 与 ::ffff: 映射）、ULA fc00::/7、链路本地 fe80::/10。 */
const PRIVATE_HOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+|169\.254\.\d+\.\d+|\[?::|\[?f[cd][0-9a-f]{2}:|\[?fe[89ab][0-9a-f]:|.*\.local\.?$|.*\.internal\.?$)/i;
const ALLOWED_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent', 'x-requested-with']);
const DEFAULT_ORIGINS = new Set(['https://manganest-web.pages.dev']);
const CUSTOM_SCRIPT_ID = 'manganest-custom-origins';
let nextRuleId = 1000;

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

async function isOriginAllowed(origin) {
  if (!origin) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || DEFAULT_ORIGINS.has(parsed.origin)) {
    return true;
  }
  const stored = await chrome.storage.local.get({ allowedOrigins: [] });
  return Array.isArray(stored.allowedOrigins) && stored.allowedOrigins.includes(origin);
}

async function syncCustomScripts() {
  if (!chrome.scripting || !chrome.scripting.registerContentScripts) return;
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [CUSTOM_SCRIPT_ID] }).catch(() => {});
    const { allowedOrigins } = await chrome.storage.local.get({ allowedOrigins: [] });
    const matches = (Array.isArray(allowedOrigins) ? allowedOrigins : [])
      .filter((o) => /^https?:\/\//i.test(o))
      .map((o) => o.replace(/\/+$/, '') + '/*');
    if (matches.length) {
      await chrome.scripting.registerContentScripts([{
        id: CUSTOM_SCRIPT_ID,
        matches,
        js: ['content.js'],
        runAt: 'document_start',
      }]);
    }
  } catch {
    // Ignore permission errors if optional host access wasn't granted yet
  }
}

if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(syncCustomScripts);
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(syncCustomScripts);

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function fetchWithSsrGuard(url, init, referer, originHdr) {
  let ruleId = 0;
  if ((referer || originHdr) && chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateSessionRules) {
    ruleId = nextRuleId++;
    if (nextRuleId > 900000) nextRuleId = 1000;
    const reqHeaders = [];
    if (referer) reqHeaders.push({ header: 'Referer', operation: 'set', value: referer });
    if (originHdr) reqHeaders.push({ header: 'Origin', operation: 'set', value: originHdr });
    /* 规则只作用于本次目标源：以前写 `|http*` 会匹配所有请求，多个并发抓取同时存在时
       不同站点的 Referer/Origin 会互相覆盖（规则同优先级，谁生效不确定）。 */
    let urlFilter = '|http*';
    try { urlFilter = '|' + new URL(url).origin + '/'; } catch { /* 保持兜底 */ }
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id: ruleId,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: reqHeaders },
        condition: { urlFilter, resourceTypes: ['xmlhttprequest', 'other'] },
      }],
    }).catch(() => { ruleId = 0; });
  }
  try {
    let curUrl = url;
    let curMethod = init.method;
    let curBody = init.body;
    for (let hop = 0; hop <= 5; hop++) {
      if (!isPublicHttpUrl(curUrl)) throw new Error('拒绝访问非公网 HTTP/HTTPS 地址');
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
        if (!loc) return res;
        if (hop === 5) throw new Error('重定向次数过多');
        curUrl = new URL(loc, curUrl).href;
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          curMethod = 'GET';
          curBody = undefined;
        }
        continue;
      }
      return res;
    }
    throw new Error('重定向次数过多');
  } finally {
    if (ruleId && chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateSessionRules) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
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
    const permitted = await isOriginAllowed(senderOrigin);
    if (!permitted) {
      sendResponse({ error: `来源未授权：${senderOrigin}` });
      return;
    }

    const req = message.request || {};
    if (!isPublicHttpUrl(req.url)) {
      sendResponse({ error: '拒绝访问非公网 HTTP/HTTPS 地址' });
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

    const method = String(req.method || 'GET').toUpperCase();
    const res = await fetchWithSsrGuard(req.url, {
      method: method === 'POST' ? 'POST' : 'GET',
      headers: safeHeaders,
      body: method === 'POST' ? req.body : undefined,
    }, referer, originHdr);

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
      const buf = await res.arrayBuffer();
      sendResponse({ payload: Object.assign(basePayload, { base64: arrayBufferToBase64(buf) }) });
    } else {
      sendResponse({ payload: Object.assign(basePayload, { text: await res.text() }) });
    }
  })().catch((err) => {
    sendResponse({ error: String(err && err.message ? err.message : err) });
  });

  return true;
});
