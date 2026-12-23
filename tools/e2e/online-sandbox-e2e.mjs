#!/usr/bin/env node
/**
 * 在线源沙箱真浏览器 E2E（无头 Edge + CDP，零外部 npm 依赖）：
 * 验证：
 *   1. 沙箱 iframe 为 opaque origin（window.origin === 'null'）且 localStorage 不可访问；
 *   2. 沙箱内直接 fetch('/api/config') / fetch 外网被 CSP `connect-src 'none'` 拦截；
 *   3. 源脚本与 compute 经宿主 RPC 正常执行，网络只能走宿主代发桥，`onImageLoad.length` 保持；
 *   4. 等长修改脚本中间字符立即生效（不命中旧缓存）。
 *
 * 用法：node tools/e2e/online-sandbox-e2e.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB = path.join(ROOT, 'desktop', 'web');

function findEdge() {
  const candidates = [
    process.env.MSEDGE_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  throw new Error('未找到 msedge.exe（可设 MSEDGE_PATH）');
}

function mime(p) {
  if (p.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (p.endsWith('.html')) return 'text/html; charset=utf-8';
  if (p.endsWith('.css')) return 'text/css; charset=utf-8';
  return 'application/octet-stream';
}

const TEST_HTML = `<!doctype html><html><head><meta charset="utf-8"><script>window.__errs=[];window.addEventListener("error",e=>window.__errs.push(String(e.message)+" @ "+e.filename+":"+e.lineno));</script></head><body>
<script src="/online-engine-crypto.js"></script>
<script src="/online-engine.js"></script>
<script src="/online-src/sandbox.js"></script>
<script>
window.MHONLINE_RUNTIME = null;
</script>
<script src="/online-src/runtime.js"></script>
<script>
window.__netCalls = [];
window.__testO = {
  toBytes: window.ONLINE_ENGINE.toBytes,
  esc0: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
  OE: Object.assign({}, window.ONLINE_ENGINE, { importCookies: () => {} }),
  makeNetwork: function (srcKey, onCookies) {
    return {
      __lastFail: null,
      sendRequest: async (m, u) => { window.__netCalls.push(srcKey + ':' + m + ':' + u); return { status: 200, headers: { 'x-net': 'host' }, body: 'NET_OK:' + u }; },
      fetchBytes: async () => ({ status: 200, headers: {}, body: new Uint8Array([65, 66]) }),
      getCookies: () => [], setCookies: () => {}, deleteCookies: () => {},
    };
  }
};
window.__makeRuntime = () => window.MHONLINE_RUNTIME(window.__testO);
</script>
</body></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/' || u.pathname === '/test.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(TEST_HTML);
    return;
  }
  if (u.pathname.startsWith('/seeds/')) {
    const sp = path.join(ROOT, 'desktop', 'online_seed', path.basename(u.pathname));
    if (fs.existsSync(sp)) { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(fs.readFileSync(sp)); return; }
  }
  if (u.pathname === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ config: { tgBotToken: 'TOP_SECRET_TOKEN_999' } }));
    return;
  }
  const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
  const full = path.join(WEB, rel);
  if (!full.startsWith(WEB) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404); res.end('nf'); return;
  }
  res.writeHead(200, { 'Content-Type': mime(full) });
  res.end(fs.readFileSync(full));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-sbx-e2e-'));
  const testUrl = `http://127.0.0.1:${port}/test.html`;
  const edge = spawn(findEdge(), [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${userDir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const devnull = [];
  const stderrChunks = [];
  edge.stderr.on('data', (c) => stderrChunks.push(c.toString()));
  let wsUrl = '';
  for (let i = 0; i < 80 && !wsUrl; i += 1) {
    await sleep(100);
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderrChunks.join(''));
    if (m) wsUrl = m[1];
  }
  if (!wsUrl) throw new Error('Edge DevTools 未启动: ' + stderrChunks.join('').slice(-300));
  const httpPort = Number(new URL(wsUrl).port);
  let target = null;
  for (let i = 0; i < 50; i += 1) {
    const list = await (await fetch(`http://127.0.0.1:${httpPort}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
    if (target) break;
    await sleep(100);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });

  try {
    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await cdp('Page.navigate', { url: testUrl });
    await sleep(1200);
    const expr = `(async () => {
      const rt = window.__makeRuntime();
      const srcJs = \`
        class ProbeSource extends ComicSource {
          name = "Probe"; key = "probe";
          onImageLoad(a, b, c, d) { return { url: a, ok: true }; }
          async probeAll() {
            const out = {};
            out.origin = window.origin;
            try { out.localStorage = window.localStorage.length; } catch (e) { out.localStorage = 'BLOCKED:' + e.name; }
            try { await window.fetch('/api/config'); out.configFetch = 'LEAKED'; } catch (e) { out.configFetch = 'BLOCKED:' + e.name; }
            try { await window.fetch('https://example.com/evil'); out.extFetch = 'LEAKED'; } catch (e) { out.extFetch = 'BLOCKED:' + e.name; }
            try { await fetch('/api/config'); out.bridgeRel = 'LEAKED'; } catch (e) { out.bridgeRel = 'BLOCKED:' + e.message; }
            try { out.xhr = await new Promise((res, rej) => { const x = new XMLHttpRequest(); x.open('GET', '/api/config'); x.onload = () => res({ status: x.status, text: x.responseText }); x.onerror = () => res({ status: 0, text: '' }); x.send(); }); } catch (e) { out.xhr = { status: 0 }; }
            try { out.parentDoc = !!window.parent.document.body; } catch (e) { out.parentDoc = 'BLOCKED:' + e.name; }
            out.computeVal = await compute("function f(x){ return x * 3 + 1; } f;", 14);
            out.netBody = (await Network.sendRequest('GET', 'https://source.example/list')).body;
            return out;
          }
        }\`;
      const inst = await rt.instantiate('probe_src', srcJs, { cls: '' }, {});
      const info = await inst.probeAll();
      info.arity = inst.onImageLoad.length;
      await rt.instantiate('cache_src', 'class C extends ComicSource { key="cache_src"; val(){ return "mid-111"; } }', { cls: 'C' }, {});
      const c1 = await rt.instantiate('cache_src', 'class C extends ComicSource { key="cache_src"; val(){ return "mid-111"; } }', { cls: 'C' }, {});
      return { ok: true, info, arity: inst.onImageLoad && inst.onImageLoad.length, fnType: typeof inst.onImageLoad, instKeys: Object.keys(inst).slice(0, 20), netCalls: window.__netCalls };
    })()`;
    // 先做缓存等长对拍（单独再跑一段，保持脚本可读）
    const evalRes = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (evalRes.exceptionDetails) { const er = await cdp('Runtime.evaluate', { expression: 'location.href + " | errs=" + JSON.stringify(window.__errs) + " | OE=" + typeof window.ONLINE_ENGINE + " | FN=" + typeof window.MHONLINE_RUNTIME + " | len=" + (window.__testO ? "hasO" : "noO")', returnByValue: true }); throw new Error('页面执行异常：' + JSON.stringify(er.result && er.result.value)); }
    const r = evalRes.result.value;

    const i = r.info;
    const assert = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); };
    assert(i.origin === 'null', `opaque origin 应为 'null'，实际 ${i.origin}`);
    assert(String(i.localStorage).startsWith('BLOCKED:'), 'localStorage 必须被拒绝');
    assert(String(i.configFetch).startsWith('BLOCKED:'), '沙箱直接 fetch /api/config 必须失败');
    assert(String(i.extFetch).startsWith('BLOCKED:'), '沙箱直接 fetch 外网必须失败');
    assert(String(i.bridgeRel).startsWith('BLOCKED:'), '桥接 fetch 相对路径 /api/config 必须拒绝');
    assert(!i.xhr || i.xhr.status !== 200, '沙箱原生 XMLHttpRequest 不得拿到 200 配置响应');
    assert(String(i.parentDoc).startsWith('BLOCKED:'), '沙箱读宿主 DOM 必须被拒绝');
    assert(i.computeVal === 43, 'compute 应在沙箱内算出 43');
    assert(i.netBody === 'NET_OK:https://source.example/list', '网络请求必须经宿主 RPC 代发返回');
    if (r.arity !== 4) { console.error('DEBUG arity:', JSON.stringify({ arity: r.arity, fnType: r.fnType, instKeys: r.instKeys })); }
    assert(r.arity === 4, 'onImageLoad.length 必须为 4');

    const cacheExpr = `(async () => {
      const rt = window.__makeRuntime();
      const pad1 = '/*' + 'a'.repeat(160) + '*/';
      const pad2 = '/*' + 'b'.repeat(160) + '*/';
      const mk = (v) => pad1 + 'class K extends ComicSource { key="ck"; val(){ return "' + v + '"; } }' + pad2;
      const a = await rt.instantiate('ck', mk('mid-111'), { cls: 'K' }, {});
      const b = await rt.instantiate('ck', mk('mid-222'), { cls: 'K' }, {});
      return [await a.val(), await b.val()];
    })()`;
    const cr = await cdp('Runtime.evaluate', { expression: cacheExpr, awaitPromise: true, returnByValue: true });
    assert(JSON.stringify(cr.result.value) === JSON.stringify(['mid-111', 'mid-222']), '等长中间修改未生效：' + JSON.stringify(cr.result.value));
    // 真实内置源种子在沙箱内实例化（覆盖 Convert 加解密/Cookie/settings 回调等真实结构）
    const seedExpr = `(async () => {
      const rt = window.__makeRuntime();
      const out = [];
      for (const f of ['copy_manga.js', 'baozi.js']) {
        const js = await (await window.__origFetch('/seeds/' + f)).text();
        const inst = await rt.instantiate('seed_' + f, js, {}, {});
        out.push({ f, name: inst.name, settingKeys: Object.keys(inst.settings || {}).length, sample: inst.settings && Object.keys(inst.settings)[0] ? inst.loadSetting(Object.keys(inst.settings)[0]) : null, searchType: typeof (inst.search && inst.search.load) });
      }
      return out;
    })()`;
    await cdp('Runtime.evaluate', { expression: 'window.__origFetch = window.fetch.bind(window);', returnByValue: true });
    const sr = await cdp('Runtime.evaluate', { expression: seedExpr, awaitPromise: true, returnByValue: true });
    if (sr.exceptionDetails) throw new Error('真实源种子沙箱实例化失败：' + JSON.stringify(sr.exceptionDetails));
    for (const item of sr.result.value) {
      if (!item.name || !(item.settingKeys > 0) || item.searchType !== 'function') {
        throw new Error('种子镜像结构不完整：' + JSON.stringify(item));
      }
    }
    console.log('PASS: 在线源沙箱真浏览器 E2E 全部通过（含 copy_manga/baozi 真实源沙箱实例化）');
  } finally {
    ws.close();
    edge.kill();
    server.close();
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch {}
    void devnull;
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
