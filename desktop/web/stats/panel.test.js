'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'panel.js'), 'utf8');
const EMPTY_SRC = fs.readFileSync(path.join(__dirname, '..', 'ui-empty.js'), 'utf8');

function escStub(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function load(extra) {
  const sandbox = Object.assign({
    console,
    Date,
    Math,
    Promise,
    api: null,
    esc: escStub,
  }, extra || {});
  sandbox.window = sandbox;
  vm.runInNewContext(EMPTY_SRC, sandbox);
  if (extra && extra.MHUI) Object.assign(sandbox.MHUI || (sandbox.MHUI = {}), extra.MHUI);
  vm.runInNewContext(SRC, sandbox);
  return sandbox;
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function makeFakeUi(captured) {
  const tabs = ['manga', 'anime'].map((t) => {
    const el = {
      attrs: { 'data-stab': t },
      classes: new Set(),
      onclick: null,
      getAttribute(n) { return this.attrs[n] != null ? this.attrs[n] : null; },
      setAttribute(n, v) { this.attrs[n] = String(v); },
    };
    el.classList = {
      toggle(c, on) { if (on) el.classes.add(c); else el.classes.delete(c); },
      contains(c) { return el.classes.has(c); },
    };
    return el;
  });
  const pane = { innerHTML: '' };
  const closeBtn = { onclick: null };
  const segEl = { className: 'stats-tabs seg' };
  const wrap = {
    querySelector(sel) {
      if (sel === '[data-stats-pane]') return pane;
      if (sel === '[data-a="close"]') return closeBtn;
      if (sel === '.stats-tabs') return segEl;
      return null;
    },
    querySelectorAll(sel) { return sel === '[data-stab]' ? tabs : []; },
  };
  let resolvePromise;
  const promise = new Promise((r) => { resolvePromise = r; });
  const shell = {
    wrap,
    box: {},
    closed: 0,
    close() { this.closed += 1; resolvePromise(null); },
    promise,
  };
  return {
    ui: {
      modalShell(opts) {
        captured.opts = opts;
        captured.shellCalls = (captured.shellCalls || 0) + 1;
        return shell;
      },
    },
    tabs,
    pane,
    closeBtn,
    segEl,
    shell,
  };
}

test('buildMangaStats 聚合藏书/进度/分类/活跃天数并限制 Top N', () => {
  const s = load();
  const now = Date.UTC(2027, 0, 30, 12, 0, 0);
  const day = 86400000;
  const library = {
    books: [
      { id: 'b1', category: '科幻' },
      { id: 'b2', category: '科幻' },
      { id: 'b3', category: '日常' },
      { id: 'b4', category: '' },
      { id: 'b5', category: '推理' },
      { id: 'b6', category: '历史' },
      { id: 'b7', category: '运动' },
    ],
  };
  const progress = {
    progress: {
      b1: { page: 100, total: 100, at: new Date(now - day).toISOString() },
      b2: { page: 30, total: 100, at: new Date(now - day + 3600000).toISOString() },
      b3: { page: 50, total: 100, at: new Date(now - 5 * day).toISOString() },
      b4: { page: 0, total: 100, at: new Date(now - 40 * day).toISOString() },
      b6: { page: 120, total: 100, at: new Date(now - 2 * day).toISOString() },
    },
  };
  const st = s.window.MHSTATS.buildMangaStats({ library, progress }, now, 5);
  assert.equal(st.totalBooks, 7);
  assert.equal(st.read, 4, 'b1/b2/b3/b6 有阅读进度');
  assert.equal(st.reading, 2, 'b2/b3 在读');
  assert.equal(st.done, 2, 'b1/b6 已完');
  assert.equal(st.unread, 3);
  assert.equal(st.doneRate, 29);
  assert.equal(st.readPages, 280, 'page 超过 total 时按 total 截断');
  assert.equal(st.activeDays, 3, '近 30 天按自然日去重');
  assert.equal(st.empty, false);
  assert.equal(st.categories.length, 5, 'Top 5 截断');
  assert.equal(st.categories[0].name, '科幻');
  assert.equal(st.categories[0].count, 2);
  assert.equal(st.categories[0].pct, 29);

  const st2 = s.window.MHSTATS.buildMangaStats({ library, progress }, now, 2);
  assert.equal(st2.categories.length, 2, 'topN 参数生效');
});

test('buildAnimeStats 聚合总部数/已看集数/在追/看完/活跃天数', () => {
  const s = load();
  const now = Date.UTC(2027, 0, 30, 12, 0, 0);
  const day = 86400000;
  const list = { series: [{}, {}, {}], total: 3 };
  const resume = {
    items: [
      { ep: 12, count: 12, done: true, pos: 0, at: new Date(now - day).toISOString() },
      { ep: 5, count: 24, done: false, pos: 120, at: new Date(now - 2 * day).toISOString() },
      { ep: 8, count: 12, done: false, nextUp: true, pos: 0, at: new Date(now - 2 * day + 60000).toISOString() },
      { ep: 3, count: 12, done: false, pos: 0, at: new Date(now - 40 * day).toISOString() },
    ],
  };
  const st = s.window.MHSTATS.buildAnimeStats({ list, resume }, now);
  assert.equal(st.totalSeries, 3);
  assert.equal(st.watchedEpisodes, 26, '12 + 5 + 7(nextUp 扣当前集) + 2');
  assert.equal(st.following, 3);
  assert.equal(st.finished, 1);
  assert.equal(st.activeDays, 2, '40 天前的记录不计入近 30 天');
  assert.equal(st.empty, false);
});

test('空数据渲染友好空态，不抛错', () => {
  const s = load();
  const ms = s.window.MHSTATS.buildMangaStats({ library: { books: [] }, progress: { progress: {} } }, 0);
  assert.equal(ms.empty, true);
  assert.equal(ms.totalBooks, 0);
  const mh = s.window.MHSTATS.renderManga(ms, { libraryFailed: true, progressFailed: true });
  assert.ok(mh.includes('还没有阅读统计'));
  assert.ok(mh.includes('暂时读不到'));
  assert.ok(mh.includes('class="mh-empty is-card"'), '空态统一走 MHUI.empty 卡片变体');
  assert.ok(mh.includes('data-state="empty"'));
  assert.ok(mh.includes('role="status"'));
  assert.ok(mh.includes('class="mh-empty-b">还没有阅读统计</div>'));

  const as = s.window.MHSTATS.buildAnimeStats({ list: { series: [] }, resume: { items: [] } }, 0);
  assert.equal(as.empty, true);
  const ah = s.window.MHSTATS.renderAnime(as, { listFailed: true, resumeFailed: true });
  assert.ok(ah.includes('还没有动画统计'));
  assert.ok(ah.includes('暂时读不到'));
});

test('open 按入口选中页签，数据加载后可切换页签并由关闭按钮关闭', async () => {
  const captured = {};
  const fake = makeFakeUi(captured);
  const segCalls = [];
  const now = Date.UTC(2027, 0, 30, 12, 0, 0);
  const data = {
    '/api/library': { books: [{ id: 'b1', category: '科幻' }, { id: 'b2', category: '日常' }] },
    '/api/progress': { progress: { b1: { page: 10, total: 10, at: new Date(now).toISOString() } } },
    '/api/anime/list': { ok: true, series: [{}, {}] },
    '/api/anime/resume': { ok: true, items: [{ ep: 4, count: 12, done: false, pos: 30, at: new Date(now).toISOString() }] },
  };
  const s = load({
    MHUI: fake.ui,
    SEG: { sync(el) { segCalls.push(el); } },
    api: (url) => Promise.resolve(data[url]),
  });
  const shell = s.window.MHSTATS.open('anime', { now: () => now });
  assert.ok(shell);
  assert.equal(captured.opts.className, 'statsdlg');
  assert.equal(captured.opts.backdrop, true);
  assert.equal(captured.shellCalls, 1, '打开一次只建一个外框');
  assert.ok(captured.opts.html.includes('阅读与观看统计'));
  assert.ok(captured.opts.html.includes('class="stats-tabs seg"'), '页签改用全站 .seg 分段控件结构');
  assert.ok(captured.opts.html.includes('<span class="seg-thumb"'), '分段控件包含滑块节点');
  assert.ok(captured.opts.html.includes('role="tablist"'));
  assert.equal((captured.opts.html.match(/role="tab"/g) || []).length, 2, '保持漫画/动画双页签');
  assert.equal(/class="stats-tab(?!s)/.test(captured.opts.html), false, '不再输出自造 .stats-tab 皮肤');
  assert.ok(captured.opts.html.includes('data-stab="manga"'));
  assert.ok(captured.opts.html.includes('data-stab="anime"'));
  assert.equal(fake.tabs[1].getAttribute('aria-selected'), 'true');
  assert.equal(fake.tabs[0].getAttribute('aria-selected'), 'false');
  assert.equal(fake.tabs[1].classes.has('on'), true);
  assert.equal(segCalls.length, 1, '打开时同步一次 .seg 滑块');
  assert.equal(segCalls[0], fake.segEl, 'SEG.sync 收到页签分段容器');
  assert.ok(fake.pane.innerHTML.includes('正在读取统计'));
  assert.ok(fake.pane.innerHTML.includes('class="mh-empty"'), '加载态使用统一 .mh-empty 组件');
  assert.ok(fake.pane.innerHTML.includes('data-state="loading"'));
  assert.ok(fake.pane.innerHTML.includes('aria-busy="true"'));

  const tabRefs = fake.tabs.slice();
  const paneRef = fake.pane;
  await flush();
  assert.ok(fake.pane.innerHTML.includes('动画库总部数'));
  assert.ok(fake.pane.innerHTML.includes('2 部'));
  assert.ok(fake.pane.innerHTML.includes('已看集数合计'));
  assert.ok(fake.pane.innerHTML.includes('4 集'));

  fake.tabs[0].onclick();
  assert.equal(fake.tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(fake.tabs[1].getAttribute('aria-selected'), 'false');
  assert.equal(fake.tabs[0].classes.has('on'), true);
  assert.ok(fake.pane.innerHTML.includes('藏书总数'));
  assert.ok(fake.pane.innerHTML.includes('基于本地阅读进度账本'));
  assert.ok(fake.pane.innerHTML.includes('分类分布'));
  assert.equal(segCalls.length, 2, '切页签再同步分段滑块');
  assert.equal(segCalls[1], fake.segEl);
  assert.equal(fake.tabs[0], tabRefs[0], '切页签不重建页签节点');
  assert.equal(fake.tabs[1], tabRefs[1], '切页签不重建页签节点');
  assert.equal(fake.pane, paneRef, '切页签只重绘内容区，不重建外框内容容器');
  assert.equal(captured.shellCalls, 1, '切页签不重建弹层外框');

  fake.tabs[1].onclick();
  assert.ok(fake.pane.innerHTML.includes('基于本地观看进度账本'));
  assert.equal(segCalls.length, 3);
  assert.equal(segCalls[2], fake.segEl);
  assert.equal(captured.shellCalls, 1);

  fake.closeBtn.onclick();
  assert.equal(fake.shell.closed, 1);
  await flush();
});

test('接口失败或缺失时显示空态，页签切换仍可用', async () => {
  const captured = {};
  const fake = makeFakeUi(captured);
  const s = load({
    MHUI: fake.ui,
    api: () => Promise.reject(new Error('offline')),
  });
  s.window.MHSTATS.open('manga', { now: () => 0 });
  await flush();
  assert.ok(fake.pane.innerHTML.includes('还没有阅读统计'));
  assert.ok(fake.pane.innerHTML.includes('暂时读不到'));
  assert.ok(fake.pane.innerHTML.includes('class="mh-empty is-card"'));
  assert.ok(fake.pane.innerHTML.includes('class="mh-empty-p"'));
  fake.tabs[1].onclick();
  assert.ok(fake.pane.innerHTML.includes('还没有动画统计'));

  const captured2 = {};
  const fake2 = makeFakeUi(captured2);
  const s2 = load({ MHUI: fake2.ui });
  s2.window.MHSTATS.open();
  await flush();
  assert.ok(fake2.pane.innerHTML.includes('还没有阅读统计'));
});
