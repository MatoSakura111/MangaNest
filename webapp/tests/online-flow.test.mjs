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
