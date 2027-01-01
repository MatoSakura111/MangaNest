'use strict';
/* 下载队列局部更新合约：仅进度/速度/状态变化时按行 key 原地改字段（不整表重写、不换行/按钮节点），
   新增/删除/重排/筛选/空态才对块做重建；在线批次卡同理；事件委托行为保持不变。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function decodeHtml(s) {
  return String(s).replace(/&(amp|lt|gt|quot|#39);/g, (m, e) => ({
    amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'",
  }[e] || m));
}

/* 极简假 DOM：支持局部更新用到的 innerHTML 解析、children、className、textContent、
   set/get/removeAttribute、style.width 与单段选择器（.class / tag / [attr]）。 */
function mkNode(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    parentNode: null,
    children: [],
    _text: '',
    _html: '',
    _htmlWrites: 0,
    _cls: new Set(),
    attrs: Object.create(null),
    style: {},
    hidden: false,
    disabled: false,
    title: '',
  };
  Object.defineProperty(el, 'className', {
    get() { return Array.from(el._cls).join(' '); },
    set(v) { el._cls = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
  });
  el.classList = {
    contains: (c) => el._cls.has(c),
    add: (...cs) => cs.forEach((c) => el._cls.add(c)),
    remove: (...cs) => cs.forEach((c) => el._cls.delete(c)),
  };
  Object.defineProperty(el, 'textContent', {
    get() { return el._text + el.children.map((c) => c.textContent).join(''); },
    set(v) {
      el._text = String(v == null ? '' : v);
      el.children.forEach((c) => { c.parentNode = null; });
      el.children = [];
    },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) {
      el._htmlWrites++;
      el._html = String(v == null ? '' : v);
      el._text = '';
      el.children.forEach((c) => { c.parentNode = null; });
      el.children = [];
      parseInto(el, el._html);
    },
  });
  el.getAttribute = (k) => {
    if (k === 'class') return el.className;
    return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null;
  };
  el.setAttribute = (k, v) => {
    const s = String(v);
    if (k === 'class') { el.className = s; return; }
    if (k === 'style') {
      const m = /(?:^|;)\s*width\s*:\s*([^;]+)/.exec(s);
      if (m) el.style.width = m[1].trim();
    }
    if (k === 'hidden') el.hidden = true;
    el.attrs[k] = s;
  };
  el.removeAttribute = (k) => {
    if (k === 'class') { el.className = ''; return; }
    delete el.attrs[k];
  };
  el.appendChild = (c) => {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = el;
    el.children.push(c);
    return c;
  };
  el.removeChild = (c) => {
    const i = el.children.indexOf(c);
    if (i >= 0) el.children.splice(i, 1);
    c.parentNode = null;
    return c;
  };
  el.querySelectorAll = (sel) => {
    const all = [];
    const walk = (n) => {
      for (const c of n.children) { all.push(c); walk(c); }
    };
    walk(el);
    if (sel === 'button') return all.filter((n) => n.tagName === 'BUTTON');
    if (sel[0] === '.') { const cls = sel.slice(1); return all.filter((n) => n.classList.contains(cls)); }
    if (sel[0] === '[') { const attr = sel.slice(1, -1); return all.filter((n) => n.getAttribute(attr) != null); }
    return all.filter((n) => n.tagName === sel.toUpperCase());
  };
  el.querySelector = (sel) => el.querySelectorAll(sel)[0] || null;
  el.closest = () => null;
  return el;
}

function parseInto(root, html) {
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)/g;
  const stack = [root];
  let m;
  while ((m = re.exec(html))) {
    if (m[4] != null) {
      stack[stack.length - 1]._text += decodeHtml(m[4]);
      continue;
    }
    if (m[1] === '/') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node = mkNode(m[2]);
    const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)="([^"]*)"/g;
    let am;
    while ((am = attrRe.exec(m[3] || ''))) node.setAttribute(am[1], decodeHtml(am[2]));
    stack[stack.length - 1].appendChild(node);
    stack.push(node);
  }
}

function loadDownloads(opts) {
  const o = opts || {};
  const els = {};
  const posts = [];
  const clicks = [];
  let curFilter = 'all';
  let lastSummary = null;
  const root = { addEventListener(type, fn) { if (type === 'click') clicks.push(fn); } };
  const ctx = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Set, Date, isFinite, parseFloat, parseInt,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    document: { hidden: false, body: { dataset: { tab: 'dl' } }, addEventListener() {}, getElementById: () => null },
    queueItems: [],
    MHDL: { items: o.manga || [], running: false, dest: '' },
    ANIDL: { items: o.bt || [], poll() {} },
    post: (url, body) => { posts.push({ url, body }); return Promise.resolve({ ok: true }); },
    toast() {},
    appConfirm: async () => true,
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
  };
  if (o.run) {
    ctx.ONLINE = { downloadRun: () => o.run, cancelDownload() {}, resumeDownload() {} };
  }
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('ui-empty.js'), ctx);
  vm.runInContext(read('queue-ui/downloads.js'), ctx);
  const getEl = (id) => els[id] || (els[id] = mkNode('div'));
  ctx.get = getEl;
  const api = ctx.MHQ_DOWNLOADS({
    $: getEl,
    root,
    getFilter: () => curFilter,
    onSummary: (s) => { lastSummary = s; },
    ensureTick() {},
  });
  return {
    ctx, api, els, getEl, posts, clicks,
    setFilter: (f) => { curFilter = f; api.render(); },
    summary: () => lastSummary,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

test('仅进度/速度变化时按行 key 原地更新：整表不重写、未变行与按钮节点不替换', () => {
  const manga = [
    { id: 1, title: '漫画甲', status: 'running', done: 2, pages: 10, format: 'zip' },
    { id: 2, title: '漫画乙', status: 'running', done: 4, pages: 8, format: 'pdf' },
  ];
  const bt = [
    { hash: 'h1', name: '番剧甲', state: 'live', progress: 0.2, speed: 1024, left: 800, done: false, engine: 'librqbit' },
    { hash: 'h2', name: '番剧乙', state: 'live', progress: 0.5, speed: 2048, left: 400, done: false, engine: 'librqbit' },
  ];
  const h = loadDownloads({ manga, bt });
  const mlist = h.getEl('dlMangaList');
  const alist = h.getEl('dlAnimeList');
  assert.equal(mlist.children.length, 2);
  assert.equal(alist.children.length, 2);
  const mWrites = mlist._htmlWrites;
  const aWrites = alist._htmlWrites;
  const mRow0 = mlist.children[0];
  const mRow1 = mlist.children[1];
  const aRow0 = alist.children[0];
  const aRow1 = alist.children[1];
  const mRow0Pct = mRow0.querySelector('.dlh-pct');
  const mRow1Pct = mRow1.querySelector('.dlh-pct');
  const aRow0Btn = aRow0.querySelector('.btps');
  const aRow0Pct = aRow0.querySelector('.dlh-pct');
  const aRow1Pct = aRow1.querySelector('.dlh-pct');
  assert.ok(mRow0Pct && mRow1Pct && aRow0Btn && aRow0Pct && aRow1Pct);

  // 仅推进度/速度/剩余：状态、按钮结构都不变
  manga[1].done = 7;
  bt[0].progress = 0.65; bt[0].speed = 4096; bt[0].left = 300;
  h.api.render();

  assert.equal(mlist._htmlWrites, mWrites, '漫画块不得整表重写 innerHTML');
  assert.equal(alist._htmlWrites, aWrites, '动画块不得整表重写 innerHTML');
  assert.equal(mlist.children[0], mRow0, '未变漫画行节点复用');
  assert.equal(mlist.children[1], mRow1, '变化漫画行节点复用');
  assert.equal(alist.children[0], aRow0, '变化动画行节点复用');
  assert.equal(alist.children[1], aRow1, '未变动画行节点复用');
  assert.equal(mRow0.querySelector('.dlh-pct'), mRow0Pct, '未变行进度节点复用');
  assert.equal(mRow0Pct.textContent, '20%', '未变行字段不被重写');
  assert.equal(mRow1.querySelector('.dlh-pct'), mRow1Pct, '变化行进度节点复用');
  assert.equal(mRow1Pct.textContent, '88%');
  assert.equal(mRow1.querySelector('i').style.width, '88%', '进度条宽度只改 style.width');
  assert.equal(aRow0.querySelector('.btps'), aRow0Btn, '按钮节点复用，焦点不被替换打断');
  assert.equal(aRow0Pct.textContent, '65%');
  assert.ok(aRow0.querySelector('.dlh-sub2').textContent.includes('4096B/s'), '速度文案原地更新');
  assert.equal(aRow1.querySelector('.dlh-pct'), aRow1Pct, '未变动画行进度节点复用');
  assert.equal(aRow1Pct.textContent, '50%');
  assert.equal(aRow1._htmlWrites, 0, '未变行内部不走 innerHTML 重建');
});

test('状态切换行内重建、新增/删除行与筛选切换才重建块；空态与计数保持原行为', () => {
  const manga = [{ id: 1, title: '漫画甲', status: 'running', done: 1, pages: 4 }];
  const h = loadDownloads({ manga, bt: [] });
  const mlist = h.getEl('dlMangaList');
  const firstRow = mlist.children[0];
  const writes0 = mlist._htmlWrites;

  // 同一行 key 状态 running → done：复用行节点，仅行内结构跟随（去进度条、加打开位置按钮）
  manga[0].status = 'done'; manga[0].done = 4; manga[0].out = 'D:/out/a.zip';
  h.api.render();
  assert.equal(mlist.children.length, 1);
  const doneRow = mlist.children[0];
  assert.equal(doneRow, firstRow, '同一行 key 状态切换复用行节点');
  assert.equal(doneRow.querySelector('.dlh-prog'), null, 'done 行移除进度条');
  const openBtn = doneRow.querySelector('.dlh-row-acts').querySelector('button');
  assert.ok(openBtn && openBtn.getAttribute('data-dl-act') === 'open-path', 'done 行出现打开位置按钮');
  assert.equal(mlist._htmlWrites, writes0, '行内结构变化不整块重写');
  assert.ok(h.getEl('dlMangaActs').innerHTML.includes('manga-clear'), '出现清除按钮');

  // 新增行 → 块重建
  manga.push({ id: 2, title: '漫画乙', status: 'pending', done: 0, pages: 3 });
  h.api.render();
  assert.equal(mlist.children.length, 2);
  assert.notEqual(mlist.children[0], doneRow, '新增行后块重建');
  assert.equal(mlist._htmlWrites, writes0 + 1);
  assert.equal(h.getEl('dlMangaCount').textContent, '2');

  h.setFilter('error');
  assert.equal(h.getEl('dlMangaList').children.length, 0);
  assert.equal(h.getEl('dlMangaEmpty').hidden, false);
  assert.ok(h.getEl('dlMangaEmpty').innerHTML.includes('class="mh-empty"'));
  assert.ok(h.getEl('dlMangaEmpty').innerHTML.includes('当前筛选下没有任务'));
  assert.ok(h.getEl('dlMangaEmpty').innerHTML.includes('data-dl-act="clear-filter"'));


  h.setFilter('done');
  assert.equal(h.getEl('dlMangaList').children.length, 1);
  assert.ok(h.getEl('dlMangaList').textContent.includes('漫画甲'));
  assert.ok(!h.getEl('dlMangaList').textContent.includes('漫画乙'));
  assert.equal(h.getEl('dlMangaEmpty').hidden, true);

  h.setFilter('all');
  manga.length = 0;
  h.api.render();
  assert.equal(h.getEl('dlMangaList').children.length, 0);
  assert.equal(h.getEl('dlMangaEmpty').hidden, false);
  assert.ok(h.getEl('dlMangaEmpty').innerHTML.includes('暂无漫画下载'));
  assert.ok(h.getEl('dlMangaEmpty').innerHTML.includes('data-dl-act="open-settings"'));
  assert.equal(h.getEl('dlMangaCount').textContent, '0');
});

test('在线批次卡仅进度/详情变化时原地更新，不整卡重写', () => {
  const run = {
    status: 'downloading', comicTitle: '在线漫画《潮风》', curChapter: '第3话',
    pageDone: 5, pageTotal: 20, chapterIndex: 3, chapterTotal: 8,
  };
  const h = loadDownloads({ run });
  const box = h.getEl('dlOnlineBox');
  const writes = box._htmlWrites;
  const pctNode = box.querySelector('.dlh-pct');
  const badge = box.querySelector('.dlh-badge');
  assert.ok(pctNode && badge);
  run.pageDone = 15;
  h.api.render();
  assert.equal(box._htmlWrites, writes, '在线卡片不得整卡重写 innerHTML');
  assert.equal(box.querySelector('.dlh-pct'), pctNode, '百分比节点复用');
  assert.equal(pctNode.textContent, '75%');
  assert.equal(box.querySelector('i').style.width, '75%');
  assert.ok(box.querySelector('.dlh-sub2').textContent.includes('本话 15/20 页'));
  assert.equal(box.querySelector('.dlh-badge'), badge, '徽标节点复用');
});

test('事件委托与暂停/继续按钮原地更新：点 data-btps 发请求后行与按钮节点不被替换', async () => {
  const bt = [{ hash: 'h1', name: '番剧甲', state: 'live', progress: 0.2, speed: 1024, left: 800, done: false, engine: 'librqbit' }];
  const h = loadDownloads({ manga: [], bt });
  const alist = h.getEl('dlAnimeList');
  const row = alist.children[0];
  const btn = row.querySelector('.btps');
  assert.ok(btn && h.clicks.length === 1);
  assert.equal(btn.getAttribute('data-paused'), '0');
  assert.equal(btn.textContent, '暂停');

  const fakeBtn = {
    disabled: false,
    getAttribute(k) {
      if (k === 'data-btps') return 'h1';
      if (k === 'data-paused') return '0';
      return null;
    },
  };
  h.clicks[0]({
    target: { closest: (sel) => (sel === '[data-btps]' ? fakeBtn : null) },
    preventDefault() {}, stopPropagation() {},
  });
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].url, '/api/anime/task/pause');
  assert.deepEqual({ ...h.posts[0].body }, { hash: 'h1', paused: true });
  await flush();

  assert.equal(alist.children[0], row, '暂停后行节点复用');
  const btnAfter = row.querySelector('.btps');
  assert.equal(btnAfter, btn, '暂停按钮节点复用');
  assert.equal(btnAfter.getAttribute('data-paused'), '1');
  assert.equal(btnAfter.textContent, '继续');
  assert.equal(row.querySelector('.dlh-badge').textContent, '已暂停');
  assert.equal(alist._htmlWrites, 1, '仅状态/按钮文案变化不重写块 innerHTML');
});
