import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'desktop/web/online-src/flow.js'), 'utf8');

function loadFlow(O) {
  const ctx = { window: {}, console, Promise, setTimeout, clearTimeout };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return ctx.window.MHONLINE_FLOW(O);
}

function makeO(overrides = {}) {
  const calls = { renderHome: 0, err: [] };
  const O = Object.assign({
    S: { cur: 'a', tab: 0, flowGen: 1, loading: false, cache: {}, covers: {}, view: null },
    coverUrl: () => 'cover.jpg',
    renderHome: () => { calls.renderHome += 1; },
    setErr: (m) => { calls.err.push(m); },
    sectionsFromObject: (o) => (o && o.sections) || [],
    sectionsFromArray: (a) => a || [],
    pairs: () => [],
    leafTitle: (x) => String(x),
    flatChapters: () => [],
    renderDetail: () => { },
    readChapter: () => { },
    toast: () => { },
    optionsFrom: () => ({}),
    loadInst: async () => O.S.inst,
    runSearch: async () => ({ comics: [] }),
    calls,
  }, overrides);
  return O;
}

function deferred() {
  let resolve, reject;
  const p = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

test('loadExplore drops a stale response after switching source', async () => {
  const d = deferred();
  const O = makeO();
  O.S.inst = { explore: [{ load: () => d.p }] };
  const flow = loadFlow(O);
  flow.loadExplore(true);
  assert.equal(O.S.loading, true);
  // 切源：pickSource 会递增 flowGen 并重置状态
  O.S.cur = 'b';
  O.S.flowGen = 2;
  O.S.loading = true;
  O.S.view = null;
  d.resolve({ sections: [] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.view, null, '旧源响应不能覆盖新源视图');
  assert.equal(O.S.loading, true, '旧源响应不能把新源的 loading 关掉');
  assert.equal(O.calls.renderHome, 1, '只有发起请求时的那一次重画');
});

test('loadExplore drops a stale response after switching explore tab', async () => {
  const d = deferred();
  const O = makeO();
  O.S.inst = { explore: [{ load: () => d.p }, { load: async () => ({}) }] };
  const flow = loadFlow(O);
  flow.loadExplore(true);
  O.S.tab = 1;
  d.resolve({ sections: [] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.view, null);
});

test('loadExplore still applies a current response', async () => {
  const d = deferred();
  const O = makeO();
  O.S.inst = { explore: [{ load: () => d.p }] };
  const flow = loadFlow(O);
  flow.loadExplore(true);
  d.resolve({ sections: [{ title: 'x', comics: [{ id: 1 }] }] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.loading, false);
  assert.ok(O.S.view && O.S.view.kind === 'sections');
  assert.equal(O.S.countText, '共 1 本');
});

test('doSearch drops a stale response after switching source', async () => {
  const d = deferred();
  const O = makeO({ runSearch: () => d.p });
  const flow = loadFlow(O);
  flow.doSearch('test');
  O.S.cur = 'b';
  O.S.flowGen = 2;
  d.resolve({ comics: [{ id: 1 }] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.view, null);
});

test('doSearch sets mode=search and pageTo(2) calls search.load', async () => {
  const calls = [];
  const O = makeO({
    optionsFrom: () => ['optA'],
    runSearch: async (inst, kw, opts, page) => {
      calls.push(['runSearch', kw, opts, page]);
      return { comics: [{ id: 1 }], maxPage: 3 };
    },
  });
  O.S.inst = {
    explore: [{ load: async () => { throw new Error('must not call explore.load'); } }],
    search: {
      optionList: [{ default: 'optA' }],
      load: async (kw, opts, page) => {
        calls.push(['search.load', kw, opts, page]);
        return { comics: [{ id: 2 }], maxPage: 3 };
      },
    },
  };
  const flow = loadFlow(O);
  flow.doSearch('naruto');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.view.mode, 'search');
  assert.equal(O.S.view.q, 'naruto');
  assert.deepEqual(O.S.view.opts, ['optA']);

  flow.pageTo(2);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.view.page, 2);
  assert.equal(O.S.view.comics[0].id, 2);
  assert.deepEqual(calls[1], ['search.load', 'naruto', ['optA'], 2]);
});

test('cursor search pagination calls search.loadNext', async () => {
  const calls = [];
  const O = makeO({
    optionsFrom: () => ['optB'],
    runSearch: async () => ({ comics: [{ id: 10 }], next: 'tok1' }),
  });
  O.S.inst = {
    explore: [{ loadNext: async () => { throw new Error('must not call explore.loadNext'); } }],
    search: {
      optionList: [{ default: 'optB' }],
      loadNext: async (kw, opts, next) => {
        calls.push([kw, opts, next]);
        return { comics: [{ id: 11 }], next: 'tok2' };
      },
    },
  };
  const flow = loadFlow(O);
  flow.doSearch('bleach');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.view.cursor, true);
  assert.equal(O.S.view.next, 'tok1');

  flow.pageTo(2);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(O.S.view.page, 2);
  assert.equal(O.S.view.next, 'tok2');
  assert.equal(O.S.view.comics[0].id, 11);
  assert.deepEqual(calls[0], ['bleach', ['optB'], 'tok1']);
});

test('loadCat preserves chosen opts across pageTo', async () => {
  const seen = [];
  const O = makeO();
  O.S.inst = {
    categoryComics: {
      optionList: [{ default: 'hot' }],
      load: async (cat, param, opts, page) => {
        seen.push([cat, param, opts, page]);
        return { comics: [{ id: page }], maxPage: 4 };
      },
    },
  };
  const flow = loadFlow(O);
  flow.loadCat('action', '', 1, ['new']);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seen[0], ['action', null, ['new'], 1]);
  flow.pageTo(2);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seen[1], ['action', null, ['new'], 2]);
});

test('online-engine makeNetwork merges set-cookie, does not throw on 403, and decodes lossless fetchBytes', async () => {
  const cryptoSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-engine-crypto.js'), 'utf8');
  const engSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-engine.js'), 'utf8');
  const calls = [];
  const savedCookies = [];
  const ctx = {
    window: {},
    console,
    Promise,
    Date,
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    URL,
    atob,
    btoa,
    DOMParser: class { parseFromString() { return {}; } },
    post: async (url, payload) => {
      calls.push({ url, payload });
      if (url === '/api/online/fetch' && payload.bytes) {
        return {
          ok: true,
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
          body_b64: Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47]).toString('base64'),
        };
      }
      if (url === '/api/online/fetch') {
        return {
          ok: true,
          status: 403,
          reason: 'cf',
          headers: { 'set-cookie': 'cf_clearance=abc123; Path=/; HttpOnly' },
          body: '<html>Just a moment...</html>',
        };
      }
      return { ok: true };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(cryptoSrc, ctx);
  vm.runInContext(engSrc, ctx);
  const net = ctx.window.ONLINE_ENGINE.makeNetwork('demo', (cks) => savedCookies.push(cks));

  const res403 = await net.get('https://example.com/list');
  assert.equal(res403.status, 403, 'HTTP 403 should resolve cleanly matching Venera Dio semantics');
  assert.equal(net.__lastFail.reason, 'cf');
  assert.equal(savedCookies.length, 1);
  assert.equal(savedCookies[0][0].name, 'cf_clearance');
  assert.equal(savedCookies[0][0].value, 'abc123');

  const bin = await net.fetchBytes('GET', 'https://example.com/tile.bin');
  assert.equal(bin.status, 200);
  assert.deepEqual(Array.from(bin.body), [0x00, 0xff, 0x89, 0x50, 0x4e, 0x47]);

  await net.deleteCookies('https://example.com');
  assert.ok(calls.some((c) => c.url === '/api/online/cookies/clear' && c.payload.key === 'demo'));
});

function loadHostWithSandbox() {
  const cryptoSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-engine-crypto.js'), 'utf8');
  const engSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-engine.js'), 'utf8');
  const utilSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-utils.js'), 'utf8');
  const favSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-fav.js'), 'utf8');
  const rtSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-src/runtime.js'), 'utf8');
  const sbSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-src/sandbox.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'desktop/web/online-src.js'), 'utf8');

  const persisted = [];
  const sandboxGlobalsRef = { ctx: null };
  const mockParent = { postMessage() {} };
  let currentIframe = null;

  const documentMock = {
    getElementById: () => null,
    addEventListener: () => {},
    createElement(tag) {
      if (tag !== 'iframe') {
        return { style: {}, setAttribute() {}, querySelector: () => null, querySelectorAll: () => [] };
      }
      const sbCtx = {
        window: {}, console, Promise, Date, setTimeout, clearTimeout,
        TextEncoder, TextDecoder, Blob: globalThis.Blob,
        DOMParser: class { parseFromString() { return {}; } },
      };
      const sbHead = {
        appendChild(el) {
          if (el.tagName === 'SCRIPT' || el._isScript) {
            try { vm.runInContext(el.textContent, sbCtx); } catch (e) { throw e; }
          }
          el.parentNode = sbHead;
          return el;
        },
        removeChild(el) { el.parentNode = null; return el; },
      };
      sbCtx.document = {
        head: sbHead, body: sbHead, documentElement: sbHead,
        createElement(tag) { return { tagName: String(tag).toUpperCase(), _isScript: tag === 'script', textContent: '', parentNode: null }; },
      };
      sbCtx.window = sbCtx;
      sbCtx.document = sbCtx.document;
      sbCtx.window.parent = mockParent;
      const listeners = [];
      sbCtx.addEventListener = (type, fn) => { if (type === 'message') listeners.push(fn); };
      vm.createContext(sbCtx);
      const obj = {
        attrs: {}, style: {}, _srcdoc: '',
        contentWindow: {
          postMessage(msg, origin, ports) {
            setTimeout(() => {
              for (const fn of listeners) fn({ source: mockParent, data: msg, ports: ports || [] });
            }, 0);
          },
        },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        parentNode: null,
        onload: null,
        set srcdoc(val) {
          this._srcdoc = val;
          setTimeout(() => {
            const scripts = [...val.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1].split('<\\/script').join('</script'));
            for (const code of scripts) vm.runInContext(code, sbCtx);
            sandboxGlobalsRef.ctx = sbCtx;
            if (typeof obj.onload === 'function') obj.onload();
          }, 0);
        },
        get srcdoc() { return this._srcdoc; },
      };
      currentIframe = obj;
      return obj;
    },
    body: { appendChild(node) { node.parentNode = this; }, removeChild(node) { node.parentNode = null; } },
  };

  const ctx = {
    window: {},
    document: documentMock,
    localStorage: { getItem: () => null, setItem: () => {} },
    console, Promise, Date, setTimeout, clearTimeout,
    Uint8Array, ArrayBuffer,
    MessageChannel: class extends globalThis.MessageChannel {
      constructor() {
        super();
        (ctx.__channels = ctx.__channels || []).push(this);
      }
    },
    Blob: globalThis.Blob, URL, TextEncoder, TextDecoder,
    DOMParser: class { parseFromString() { return {}; } },
    api: async () => ({ ok: true, data: {} }),
    post: async (u, body) => {
      if (u === '/api/online/data') persisted.push(body);
      return { ok: true };
    },
    toast: () => {},
    dotsHtml: () => '',
    openExternal: () => {},
  };
  ctx.window = ctx;
  ctx.MHONLINE_CATALOG = () => ({});
  ctx.MHONLINE_UI = () => ({ curSource: () => null, esc0: (s) => String(s || ''), flatChapters: () => [], runSearch: () => {}, optionsFrom: () => [] });
  ctx.MHONLINE_SETTINGS = () => ({ sourceMenu: () => {} });
  ctx.MHONLINE_PICKER = () => ({});
  ctx.MHONLINE_FLOW = () => ({});
  ctx.MHONLINE_DETAIL = () => ({ enter: () => {}, leave: () => {} });
  vm.createContext(ctx);
  for (const code of [cryptoSrc, engSrc, utilSrc, favSrc]) vm.runInContext(code, ctx);
  vm.runInContext(sbSrc, ctx);
  vm.runInContext(rtSrc, ctx);
  vm.runInContext(mainSrc, ctx);
  return { ctx, persisted, getIframe: () => currentIframe, sandboxGlobalsRef };
}

test('sandbox instantiate runs source & compute inside sandbox, keeps arity and busts cache on middle edit', async (t) => {
  const { ctx, persisted, getIframe, sandboxGlobalsRef } = loadHostWithSandbox();
  t.after(() => {
    (ctx.__channels || []).forEach((ch) => { try { ch.port1.close(); ch.port2.close(); } catch (e) {} });
  });
  const srcJs = `
    class DemoComicSource extends ComicSource {
      name = "Demo";
      key = "demo";
      async runCompute(buf) {
        return await compute("function onResponse(b){ return b.map(x => x ^ 1); } onResponse;", buf);
      }
      onImageLoad(a, b, c, d) { return { url: a, tag: 'v1' }; }
    }
  `;
  const inst = await ctx.ONLINE._test.instantiate('demo', srcJs, { cls: '' }, {});
  assert.equal(inst.name, 'Demo');
  const out = await inst.runCompute([2, 3, 4]);
  assert.deepEqual(JSON.parse(JSON.stringify(out)), [3, 2, 5], 'compute 结果经沙箱 RPC 正常返回');
  assert.equal(inst.onImageLoad.length, 4, 'onImageLoad 形参个数经沙箱镜像保持');
  await inst.__initJob;
  inst.saveData('foo', 'bar');
  await inst.__flush();
  assert.ok(persisted.some((p) => p.key === 'demo' && p.data.foo === 'bar'), '__flush 将沙箱 KV 持久化到宿主');

  const iframe = getIframe();
  assert.equal(iframe.attrs.sandbox, 'allow-scripts');
  assert.ok(iframe.srcdoc.includes("connect-src 'none'"), '沙箱 CSP 必须禁止网络直连');

  const filler = '/*' + 'x'.repeat(200) + '*/';
  const tailPad = '\n/*' + 'y'.repeat(200) + '*/';
  const v1 = filler + '\nclass C1 extends ComicSource { name = "A"; key = "k"; val() { return "alpha-1"; } }\n' + tailPad;
  const v2 = filler + '\nclass C1 extends ComicSource { name = "A"; key = "k"; val() { return "alpha-2"; } }\n' + tailPad;
  assert.equal(v1.length, v2.length);
  assert.equal(v1.slice(0, 64), v2.slice(0, 64));
  assert.equal(v1.slice(-64), v2.slice(-64));
  const i1 = await ctx.ONLINE._test.instantiate('demo_cache', v1, { cls: 'C1' }, {});
  const i2 = await ctx.ONLINE._test.instantiate('demo_cache', v2, { cls: 'C1' }, {});
  assert.equal(await i1.val(), 'alpha-1');
  assert.equal(await i2.val(), 'alpha-2', '等长中间改动必须立即生效');
  assert.ok(sandboxGlobalsRef.ctx.ONLINE_ENGINE, '沙箱内独立加载了 ONLINE_ENGINE');
  (ctx.__channels || []).forEach((ch) => { try { ch.port1.close(); ch.port2.close(); } catch (e) {} });
  vm.runInContext('window.MHONLINE_RUNTIME && window.ONLINE_CLOSE_TEST && window.ONLINE_CLOSE_TEST()', ctx);
});
