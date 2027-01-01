import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
const ALLOWLIST = fs.readFileSync(path.join(ROOT, 'extension/target-allowlist.js'), 'utf8');

// 依据当前生效的 DNR session 规则模拟"该请求实际会带上的 Referer/Origin 头"。
// 规则命中条件：condition.urlFilter（前缀 `|` 归一）匹配当前请求 URL，且 tabIds 含 -1。
function matchedHeadersFor(rules, requestUrl) {
  const headers = {};
  for (const r of rules.values()) {
    const cond = r.condition || {};
    const filter = String(cond.urlFilter || '');
    let hit;
    if (filter.startsWith('|')) hit = requestUrl.startsWith(filter.slice(1));
    else if (filter.indexOf('*') >= 0) {
      const re = new RegExp('^' + filter.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      hit = re.test(requestUrl);
    } else hit = requestUrl.includes(filter);
    if (!hit) continue;
    const tabIds = cond.tabIds;
    if (Array.isArray(tabIds) && !tabIds.includes(-1)) continue;
    const req = (r.action && r.action.requestHeaders) || [];
    for (const h of req) {
      if (h.operation === 'set') headers[h.header.toLowerCase()] = h.value;
    }
  }
  return headers;
}

// 加载真 background.js 到 vm 上下文，chrome/fetch 桩参考缺陷包附录 A [D]。
function loadBackground({ routes }) {
  const rules = new Map();
  const fetchCalls = [];
  const updateCalls = [];
  let messageHandler = null;
  const ectx = {
    URL, AbortSignal, Uint8Array, TextDecoder, TextEncoder, btoa, setTimeout, Response, ReadableStream, Headers,
    console,
    fetch: async (url, init) => {
      const requestUrl = String(url);
      const activeRules = Array.from(rules.values()).map((r) => ({
        id: r.id, condition: r.condition, action: r.action,
      }));
      const injected = matchedHeadersFor(rules, requestUrl);
      fetchCalls.push({
        url: requestUrl,
        initHeaders: Object.fromEntries(new Headers(init.headers || {}).entries()),
        injected,
        activeRules,
      });
      const route = routes[fetchCalls.length - 1];
      if (route) return route(requestUrl);
      return new Response('ok', { status: 200, headers: { 'content-type': 'video/mp2t' } });
    },
    chrome: {
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener(fn) { messageHandler = fn; } },
      },
      storage: { local: { get: async () => ({ allowedOrigins: [], allowedTargetHosts: [] }), set: async () => {} } },
      scripting: {},
      declarativeNetRequest: {
        async updateSessionRules(arg = {}) {
          const { addRules = [], removeRuleIds = [] } = arg;
          updateCalls.push({ addRules: JSON.parse(JSON.stringify(addRules)), removeRuleIds: [...removeRuleIds] });
          for (const id of removeRuleIds) rules.delete(id);
          for (const r of addRules) rules.set(r.id, r);
        },
      },
    },
  };
  ectx.self = ectx;
  ectx.globalThis = ectx;
  ectx.importScripts = () => { vm.runInContext(ALLOWLIST, ectx); };
  vm.createContext(ectx);
  vm.runInContext(SRC, ectx);

  const send = (request) => new Promise((resolve) => {
    messageHandler({ type: 'MANGANEST_BG_FETCH', request }, { origin: 'https://manganest-web.pages.dev' }, resolve);
  });
  return { rules, fetchCalls, updateCalls, send };
}

test('跨源 302：hop2 生效规则匹配 cdn2 当前完整 URL 并注入源站 Referer', async () => {
  const env = loadBackground({
    routes: [
      () => new Response('', { status: 302, headers: { location: 'https://cdn2.example.com/video/02.ts' } }),
      () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp2t' } }),
    ],
  });
  const res = await env.send({
    url: 'https://cdn1.example.com/video/01.ts',
    headers: { Referer: 'https://source-site.example/watch', Origin: 'https://source-site.example' },
    responseType: 'base64',
  });
  assert.ok(res.payload, 'request should succeed');
  assert.equal(env.fetchCalls.length, 2, 'should follow exactly one redirect');

  const hop1 = env.fetchCalls[0];
  const hop2 = env.fetchCalls[1];
  assert.equal(hop2.url, 'https://cdn2.example.com/video/02.ts');

  // hop2 发出时，生效规则（takes effect）的 urlFilter 必须是 cdn2 当前完整 URL
  const activeFilter = hop2.activeRules[0]?.condition?.urlFilter;
  assert.equal(activeFilter, '|https://cdn2.example.com/video/02.ts',
    `hop2 active urlFilter should target cdn2 current url, got ${activeFilter}`);

  // hop2 模拟 DNR 匹配得到的 Referer 必须等于源站 Referer（不再丢失）
  assert.equal(hop2.injected.referer, 'https://source-site.example/watch',
    'hop2 must inject the source-site Referer');
  assert.equal(hop2.initHeaders.referer, undefined,
    'Referer is not passed via fetch init.headers (stripped, must come from DNR)');
});

test('每条 DNR addRules 的 condition 都含 tabIds:[-1] 且 urlFilter 为完整请求 URL 而非裸 origin 根', async () => {
  const env = loadBackground({
    routes: [
      () => new Response('', { status: 302, headers: { location: 'https://cdn2.example.com/video/02.ts' } }),
      () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'video/mp2t' } }),
    ],
  });
  await env.send({
    url: 'https://cdn1.example.com/video/01.ts',
    headers: { Referer: 'https://source-site.example/watch' },
    responseType: 'base64',
  });

  const allAddRules = env.updateCalls.flatMap((c) => c.addRules);
  assert.ok(allAddRules.length >= 2, 'should add a rule per hop');
  for (const rule of allAddRules) {
    const cond = rule.condition || {};
    assert.deepEqual(cond.tabIds, [-1], 'every rule must be scoped to TAB_ID_NONE via tabIds:[-1]');
    assert.deepEqual(cond.resourceTypes, ['xmlhttprequest', 'other'], 'resourceTypes preserved');
    const f = String(cond.urlFilter);
    assert.ok(f.startsWith('|https://'), `urlFilter must be an absolute request url, got ${f}`);
    assert.ok(!/^https?:\/\/[^/]+\/$/.test(f.slice(1)),
      `urlFilter must not be a bare origin root prefix, got ${f}`);
    assert.notEqual(f, '|https://cdn1.example.com/', 'must not use whole-origin prefix');
  }
  // 第一跳的 urlFilter 精确到完整 href
  assert.equal(allAddRules[0].condition.urlFilter, '|https://cdn1.example.com/video/01.ts');
});

test('请求结束后 finally 清理本轮全部 ruleId，rules Map 清空', async () => {
  const env = loadBackground({
    routes: [
      () => new Response('', { status: 302, headers: { location: 'https://cdn2.example.com/video/02.ts' } }),
      () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'video/mp2t' } }),
    ],
  });
  await env.send({
    url: 'https://cdn1.example.com/video/01.ts',
    headers: { Referer: 'https://source-site.example/watch' },
    responseType: 'base64',
  });
  assert.equal(env.rules.size, 0, 'all session rules for this request must be removed after completion');

  // 本请求用过的所有 ruleId 都被 finally 的 removeRuleIds 覆盖
  const addedIds = env.updateCalls.flatMap((c) => c.addRules.map((r) => r.id));
  const removedIds = new Set(env.updateCalls.flatMap((c) => c.removeRuleIds));
  for (const id of addedIds) assert.ok(removedIds.has(id), `ruleId ${id} must be removed`);
});

test('并发两个请求：各自清理自己的 ruleId，递增 ruleId 不冲突', async () => {
  // 两个请求同时进入，准备足够的按调用序号路由（两个请求各 hop1=302, hop2=200）。
  const env = loadBackground({
    routes: [
      () => new Response('', { status: 302, headers: { location: 'https://cdn2.example.com/video/02.ts' } }),
      () => new Response('', { status: 302, headers: { location: 'https://cdn4.example.com/video/04.ts' } }),
      () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'video/mp2t' } }),
      () => new Response(new Uint8Array([2]), { status: 200, headers: { 'content-type': 'video/mp2t' } }),
    ],
  });
  const [r1, r2] = await Promise.all([
    env.send({ url: 'https://cdn1.example.com/video/01.ts', headers: { Referer: 'https://a.example/watch' }, responseType: 'base64' }),
    env.send({ url: 'https://cdn3.example.com/video/03.ts', headers: { Referer: 'https://b.example/watch' }, responseType: 'base64' }),
  ]);
  assert.ok(r1.payload && r2.payload);
  assert.equal(env.rules.size, 0, 'both requests leave no session rules behind');

  const addedIds = env.updateCalls.flatMap((c) => c.addRules.map((r) => r.id));
  assert.equal(new Set(addedIds).size, addedIds.length, 'ruleIds must be unique across concurrent requests');
});

test('302 到私网 http://127.0.0.1/ 被拒绝，不拿到 200 私网响应', async () => {
  const env = loadBackground({
    routes: [
      () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1/' } }),
      () => new Response('should-not-reach', { status: 200, headers: { 'content-type': 'text/html' } }),
    ],
  });
  const res = await env.send({
    url: 'https://cdn1.example.com/video/01.ts',
    headers: { Referer: 'https://source-site.example/watch' },
    responseType: 'base64',
  });
  assert.ok(!res.payload, 'private-network redirect must not produce a payload');
  assert.match(String(res.error || ''), /非公网|拒绝/, `expected SSRF rejection, got ${res.error}`);
  // 私网目标不应被真正请求
  assert.equal(env.fetchCalls.length, 1, 'must not fetch the private-network redirect target');
});

test('*.localhost 目标被 SSRF 校验拒绝，不发起 fetch', async () => {
  const env = loadBackground({ routes: [] });
  for (const url of [
    'http://foo.localhost/video/01.ts',
    'https://ip6-localhost/video/01.ts',
    'https://ip6-loopback/video/01.ts',
  ]) {
    const res = await env.send({ url, responseType: 'base64' });
    assert.ok(!res.payload, `${url} must not produce a payload`);
    assert.match(String(res.error || ''), /非公网|拒绝/, `expected SSRF rejection for ${url}, got ${res.error}`);
  }
  assert.equal(env.fetchCalls.length, 0, 'localhost aliases must never be fetched');
});

test('302 到 http://foo.localhost/ 被拒绝，不拿到响应', async () => {
  const env = loadBackground({
    routes: [
      () => new Response('', { status: 302, headers: { location: 'http://foo.localhost/' } }),
      () => new Response('should-not-reach', { status: 200, headers: { 'content-type': 'video/mp2t' } }),
    ],
  });
  const res = await env.send({
    url: 'https://cdn1.example.com/video/01.ts',
    headers: { Referer: 'https://source-site.example/watch' },
    responseType: 'base64',
  });
  assert.ok(!res.payload, 'redirect to *.localhost must not produce a payload');
  assert.match(String(res.error || ''), /非公网|拒绝/, `expected SSRF rejection, got ${res.error}`);
  assert.equal(env.fetchCalls.length, 1, 'must not fetch the *.localhost redirect target');
});

test('媒体通道拒绝空 Content-Type 响应，合法 HLS 类型仍放行', async () => {
  const emptyCtEnv = loadBackground({
    routes: [
      () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': '' } }),
    ],
  });
  const emptyCtRes = await emptyCtEnv.send({
    url: 'https://cdn1.example.com/video/01.ts',
    headers: { Referer: 'https://source-site.example/watch' },
    responseType: 'base64',
  });
  assert.ok(!emptyCtRes.payload, 'empty Content-Type media response must be rejected');
  assert.match(String(emptyCtRes.error || ''), /非媒体类型/, `expected media type rejection, got ${emptyCtRes.error}`);

  const hlsEnv = loadBackground({
    routes: [
      () => new Response('#EXTM3U', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
      () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'video/mp2t' } }),
    ],
  });
  const playlistRes = await hlsEnv.send({
    url: 'https://cdn1.example.com/hls/index.m3u8',
    responseType: 'text',
  });
  assert.ok(playlistRes.payload && playlistRes.payload.text.includes('#EXTM3U'), 'mpegurl playlist still allowed');
  const segmentRes = await hlsEnv.send({
    url: 'https://cdn1.example.com/video/01.ts',
    responseType: 'base64',
  });
  assert.ok(segmentRes.payload, 'video/mp2t segment still allowed');
});
