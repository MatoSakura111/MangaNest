'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('./cloud-list.js');

test('cloudDelKey separates stores and keeps cid stable', () => {
  assert.equal(C.cloudDelKey('r2', 'abc'), 'r2|abc');
  assert.equal(C.cloudDelKey('', 'abc'), '|abc');
  assert.notEqual(C.cloudDelKey('main', 'abc'), C.cloudDelKey('r2', 'abc'));
  assert.equal(C.cloudDelKey(undefined, null), '|');
});

test('cloudDelBtnText shows idle label and running progress', () => {
  assert.equal(C.cloudDelBtnText(null), '删除');
  assert.equal(C.cloudDelBtnText({ done: 0, total: 0 }), '删除中 0/0');
  assert.equal(C.cloudDelBtnText({ done: 2, total: 5 }), '删除中 2/5');
  assert.equal(C.cloudDelBtnText({ done: '7', total: '9' }), '删除中 7/9');
});

test('cloudDelApplyStatus merges progress, finishes, and drops vanished tasks', () => {
  const job = { taskId: 't1', cid: 'c1', store: 'r2', label: '书', done: 0, total: 0 };
  const running = C.cloudDelApplyStatus(job, { ok: true, done: 2, total: 5, finished: false });
  assert.equal(running.keep, true);
  assert.equal(running.finished, false);
  assert.equal(running.job.done, 2);
  assert.equal(running.job.total, 5);
  assert.equal(running.job.label, '书');
  assert.equal(running.job.taskId, 't1');

  const done = C.cloudDelApplyStatus(job, {
    ok: true, done: 5, total: 5, deleted: 5, finished: true, success: true, failed: 0,
  });
  assert.equal(done.keep, false);
  assert.equal(done.finished, true);
  assert.equal(done.job.done, 5);
  assert.equal(done.status.success, true);

  const gone404 = C.cloudDelApplyStatus(job, { ok: false, error: '任务不存在或已清理' });
  assert.equal(gone404.keep, false);
  assert.equal(gone404.finished, false);
  assert.equal(gone404.gone, true);
  assert.equal(C.cloudDelApplyStatus(job, null).gone, true);
});

test('cloudDeleteVerdict reports full success only when success=true and failed=0', () => {
  const v = C.cloudDeleteVerdict('书A', {
    ok: true, finished: true, success: true, done: 3, total: 3, deleted: 3, ledger: 1,
    failed: 0, messages: true, errors: [],
    notes: ['已删新图消息 3 张'],
  });
  assert.equal(v.ok, true);
  assert.match(v.text, /已从云端删除《书A》/);
  assert.match(v.text, /删掉 3 个对象/);
  assert.match(v.text, /清理 1 条书库记录/);
  assert.match(v.text, /已删新图消息 3 张/);
  assert.equal(v.detail, '');

  const tgLegacy = C.cloudDeleteVerdict('旧书', {
    ok: true, finished: true, success: true, done: 4, total: 4, deleted: 3, ledger: 1,
    failed: 0, messages: true, errors: [],
    notes: ['已删新图消息 3 张；早期未记录消息 ID 的 1 张原图保留在频道中'],
  });
  assert.equal(tgLegacy.ok, true);
  assert.match(tgLegacy.text, /早期未记录消息 ID 的 1 张原图保留在频道中/);
});

test('cloudDeleteVerdict reports partial failure without claiming full deletion', () => {
  const v = C.cloudDeleteVerdict('书B', {
    ok: true, finished: true, success: false, done: 3, total: 3, deleted: 2, ledger: 0,
    failed: 1, messages: true, errors: ['mh/b/2.jpg：HTTP 500'], notes: [],
  });
  assert.equal(v.ok, false);
  assert.equal(v.text, '部分删除失败（成功 2 / 共 3，已保留重试记录）');
  assert.doesNotMatch(v.text, /已从云端删除/);
  assert.match(v.detail, /HTTP 500/);
  assert.equal(v.refresh, true);

  const legacyFailed = C.cloudDeleteVerdict('书C', {
    ok: true, finished: true, success: false, done: 2, total: 2, deleted: 1,
    failed: 1, errors: ['boom'],
  });
  assert.equal(legacyFailed.ok, false);
  assert.match(legacyFailed.text, /成功 1 \/ 共 2/);

  const defensive = C.cloudDeleteVerdict('书D', {
    ok: true, finished: true, success: true, done: 1, total: 1, deleted: 1,
    failed: 1, errors: ['不应算全成功'],
  });
  assert.equal(defensive.ok, false, '即使 success 为 true，failed>0 也不能报全成功');
});

/* ---------------- 云端清单原地 patch（防整块 innerHTML 重画 / 封面闪烁） ---------------- */

function makeFakeDom() {
  const VOID = { img: 1, br: 1, hr: 1, input: 1, meta: 1, link: 1 };
  const doc = {
    imgSrcSets: 0,
    createElement(tag) { return new El(String(tag).toLowerCase(), doc); },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

  function Text(t) {
    this.nodeType = 3;
    this.textContent = t;
    this.parentNode = null;
  }

  function El(tag, owner) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.ownerDocument = owner;
    this.attributes = Object.create(null);
    this.childNodes = [];
    this.parentNode = null;
    this.onclick = null;
    this.disabled = false;
    this.hidden = false;
    this.style = {};
    this.innerHTMLSets = 0;
  }

  function matchSimple(el, part) {
    if (!el || el.nodeType !== 1) return false;
    if (part[0] === '.') {
      const cls = (el.getAttribute('class') || '').split(/\s+/);
      return cls.includes(part.slice(1));
    }
    if (part[0] === '[') {
      const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
      if (!m) return false;
      if (m[2] == null) return el.hasAttribute(m[1]);
      return el.getAttribute(m[1]) === m[2];
    }
    return el.tagName === part.toUpperCase();
  }

  function matches(el, sel) {
    const parts = sel.trim().split(/\s+/);
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let p = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (p && p.nodeType === 1 && !matchSimple(p, parts[i])) p = p.parentNode;
      if (!p || p.nodeType !== 1) return false;
      p = p.parentNode;
    }
    return true;
  }

  Object.defineProperties(El.prototype, {
    children: { get() { return this.childNodes.filter((n) => n.nodeType === 1); } },
    firstChild: { get() { return this.childNodes[0] || null; } },
    firstElementChild: { get() { return this.childNodes.find((n) => n.nodeType === 1) || null; } },
    textContent: {
      get() { return this.childNodes.map((n) => n.textContent).join(''); },
      set(v) {
        this.childNodes.forEach((n) => { n.parentNode = null; });
        this.childNodes = [];
        const t = new Text(String(v));
        t.parentNode = this;
        this.childNodes.push(t);
      },
    },
    innerHTML: {
      get() {
        return this.childNodes.map((n) => (n.nodeType === 3 ? n.textContent : n.outerHTML)).join('');
      },
      set(html) {
        this.innerHTMLSets++;
        this.childNodes.forEach((n) => { n.parentNode = null; });
        this.childNodes = [];
        parseInto(String(html == null ? '' : html), this);
      },
    },
    outerHTML: {
      get() {
        const attrs = Object.keys(this.attributes).map((k) => ' ' + k + '="'
          + String(this.attributes[k]).replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '"').join('');
        const tag = this.tagName.toLowerCase();
        if (VOID[tag]) return '<' + tag + attrs + '>';
        const inner = this.childNodes.map((n) => (n.nodeType === 3 ? n.textContent : n.outerHTML)).join('');
        return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
      },
    },
    dataset: {
      get() {
        const out = {};
        Object.keys(this.attributes).forEach((k) => {
          if (k.indexOf('data-') === 0) {
            const camel = k.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase());
            out[camel] = this.attributes[k];
          }
        });
        return out;
      },
    },
  });

  El.prototype.getAttribute = function (n) {
    return Object.prototype.hasOwnProperty.call(this.attributes, n) ? this.attributes[n] : null;
  };
  El.prototype.setAttribute = function (n, v) {
    v = String(v);
    if (this.tagName === 'IMG' && n === 'src' && this.attributes[n] !== v) {
      this.ownerDocument.imgSrcSets++;
    }
    this.attributes[n] = v;
  };
  El.prototype.removeAttribute = function (n) { delete this.attributes[n]; };
  El.prototype.hasAttribute = function (n) {
    return Object.prototype.hasOwnProperty.call(this.attributes, n);
  };
  El.prototype.appendChild = function (child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  };
  El.prototype.removeChild = function (child) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) { this.childNodes.splice(i, 1); child.parentNode = null; }
    return child;
  };
  El.prototype.insertBefore = function (child, ref) {
    if (!ref) return this.appendChild(child);
    if (child === ref) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = this.childNodes.indexOf(ref);
    if (i < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(i, 0, child);
    return child;
  };
  El.prototype.matches = function (sel) { return matches(this, sel); };
  El.prototype.querySelectorAll = function (sel) {
    const out = [];
    const walk = (node) => {
      node.children.forEach((c) => {
        if (matches(c, sel)) out.push(c);
        walk(c);
      });
    };
    walk(this);
    return out;
  };
  El.prototype.querySelector = function (sel) { return this.querySelectorAll(sel)[0] || null; };

  function parseInto(html, root) {
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<\/\s*([a-zA-Z][\w:-]*)\s*>|<\s*([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      if (m[0].indexOf('<!--') === 0) continue;
      const parent = stack[stack.length - 1];
      if (m[5] != null) {
        const t = new Text(m[5]);
        t.parentNode = parent;
        parent.childNodes.push(t);
      } else if (m[1]) {
        const tag = m[1].toUpperCase();
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === tag) { stack.length = i; break; }
        }
      } else if (m[2]) {
        const tag = m[2].toLowerCase();
        const el = new El(tag, doc);
        const are = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
        let a;
        while ((a = are.exec(m[3] || ''))) {
          const val = a[2] != null ? a[2] : (a[3] != null ? a[3] : (a[4] != null ? a[4] : ''));
          el.setAttribute(a[1], val);
        }
        el.parentNode = parent;
        parent.childNodes.push(el);
        if (m[4] !== '/' && !VOID[tag]) stack.push(el);
      }
    }
  }

  doc.createElement = (tag) => new El(String(tag).toLowerCase(), doc);
  return doc;
}

function makeCloudHarness() {
  const doc = makeFakeDom();
  const box = doc.createElement('div');
  let listInCalls = 0;
  const sandbox = {
    console, Promise, Array, Object, String, Number, Boolean, JSON, Error, RegExp, Math,
    encodeURIComponent, decodeURIComponent,
    setInterval: () => 0, clearInterval: () => {},
    setTimeout: () => 0, clearTimeout: () => {},
    document: doc,
    PREF: { libView: 'thumb' },
    LIB: { cloudMode: true, byPath: () => null },
    _cloudData: null,
    _cloudLib: '',
    _cloudBusy: false,
    escAttr: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;'),
    escText: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    fmtBytes: (n) => String(n) + 'B',
    dotsHtml: () => '<i></i>',
    get: () => null,
    mustGet: (id) => (id === 'libContent' ? box : null),
    bindCloudOps: () => {},
    toast: () => {},
    appConfirm: async () => true,
    post: async () => ({ ok: true }),
    api: async () => sandbox._nextApi,
    loadLibrary: async () => {},
    _nextApi: null,
  };
  sandbox.window = sandbox;
  sandbox.ANIM = { listIn: () => { listInCalls++; } };
  sandbox.SEG = { all: () => {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'lib-cover.js'), 'utf8'), sandbox);
  const src = fs.readFileSync(path.join(__dirname, 'cloud-list.js'), 'utf8');
  vm.runInContext(src, sandbox);
  return { sandbox, doc, box, listInCalls: () => listInCalls };
}

function cbook(id, title, pages) {
  return {
    id, title, pages: pages || 10, bytes: 100,
    thumb: 'https://img.test/' + id + '.jpg',
    inLib: false, inLedger: false, importable: false, missing: false,
  };
}

function cdata(r2books, tgbooks) {
  return {
    ok: true,
    stores: [
      { key: 'r2', label: 'R2 桶', provider: 's3', state: 'ok', books: r2books },
      { key: 'tg', label: 'Telegram', provider: 'telegram', state: 'ok', books: tgbooks },
    ],
  };
}

function cellIds(root, sel) {
  return root.querySelectorAll(sel).map((n) => n.getAttribute('data-cid'));
}

test('云端列表刷新原地 patch：保留卡片与 <img> 节点复用、不重播 listIn、不整块重写 innerHTML', async () => {
  const h = makeCloudHarness();
  const { sandbox, doc, box } = h;
  sandbox._cloudData = cdata([cbook('a', '书A'), cbook('b', '书B')], [cbook('c', '书C')]);
  sandbox.drawCloud(box);

  assert.equal(h.listInCalls(), 1, '首次渲染播放一次入场动画');
  assert.equal(box.innerHTMLSets, 1, '首次渲染写一次外层 innerHTML');
  assert.deepEqual(cellIds(box, '.cloudcell'), ['a', 'b', 'c']);
  const oldA = box.querySelectorAll('.cloudcell')[0];
  const oldC = box.querySelectorAll('.cloudcell')[2];
  const oldAImg = oldA.querySelector('img');
  const srcSets0 = doc.imgSrcSets;
  assert.equal(srcSets0, 3, '三张卡片各建一次 <img> src');
  assert.ok(oldAImg && oldAImg.getAttribute('src') === 'https://img.test/a.jpg');

  /* 删掉 b 后走真实 refreshAfterCloudDelete 链路：fresh 重拉 → 原地 patch */
  sandbox._nextApi = cdata([cbook('a', '书A')], [cbook('c', '书C')]);
  await sandbox.refreshAfterCloudDelete(box);

  assert.equal(h.listInCalls(), 1, 'patch 刷新不重播 ANIM.listIn');
  assert.equal(box.innerHTMLSets, 1, 'patch 刷新不重写外层 innerHTML');
  assert.deepEqual(cellIds(box, '.cloudcell'), ['a', 'c'], '被删项移除、顺序正确');
  const cells = box.querySelectorAll('.cloudcell');
  assert.equal(cells[0], oldA, '保留的 a 卡片是同一个 DOM 节点实例');
  assert.equal(cells[1], oldC, '保留的 c 卡片是同一个 DOM 节点实例');
  assert.equal(cells[0].querySelector('img'), oldAImg, '保留卡片内的 <img> 是同一个实例');
  assert.equal(doc.imgSrcSets, srcSets0, '保留项 <img> 未重新赋值 src / 未新建');
  assert.equal(box.querySelector('[data-cloud-meta="s:r2"]').textContent, '1 部', '库头计数同步');
  assert.equal(box.querySelector('[data-cloud-tab="r2"] b').textContent, '1', '标签页计数同步');
});

test('云端列表 patch：内容变化项替换、顺序调整正确；切视图模式完整重建', () => {
  const h = makeCloudHarness();
  const { sandbox, doc, box } = h;
  sandbox._cloudData = cdata([cbook('a', '书A'), cbook('b', '书B')], [cbook('c', '书C')]);
  sandbox.drawCloud(box);
  const before = box.querySelectorAll('.cloudcell');
  const oldA = before[0];
  const oldB = before[1];
  const oldC = before[2];
  const srcSets0 = doc.imgSrcSets;

  /* 调整顺序 b,a，并把 a 的页数改掉（内容 HTML 变化 → 只换 a 节点） */
  sandbox._cloudData = cdata([cbook('b', '书B'), cbook('a', '书A', 99)], [cbook('c', '书C')]);
  sandbox.drawCloud(box);

  assert.equal(h.listInCalls(), 1, 'patch 不重播 listIn');
  assert.equal(box.innerHTMLSets, 1, 'patch 不重写外层 innerHTML');
  assert.deepEqual(cellIds(box, '.cloudcell'), ['b', 'a', 'c'], '顺序按新数据归位');
  const after = box.querySelectorAll('.cloudcell');
  assert.equal(after[0], oldB, '未变化的 b 复用原节点');
  assert.notEqual(after[1], oldA, '内容变化的 a 替换为新节点');
  assert.equal(after[2], oldC, '未变化的 c 复用原节点');
  assert.equal(doc.imgSrcSets, srcSets0 + 1, '仅内容变化的 a 重新建了一张 <img>');

  /* 切视图模式 grid → row：完整重建 + 重播入场动画 */
  sandbox.PREF.libView = 'card';
  sandbox.drawCloud(box);
  assert.equal(h.listInCalls(), 2, '切视图模式走完整重建并重播 listIn');
  assert.equal(box.innerHTMLSets, 2, '切视图模式重写外层 innerHTML');
  assert.deepEqual(cellIds(box, '.cloudrow'), ['b', 'a', 'c']);
  assert.equal(box.querySelectorAll('.cloudcell').length, 0);

  /* 再切回 grid：完整重建 */
  sandbox.PREF.libView = 'thumb';
  sandbox.drawCloud(box);
  assert.equal(h.listInCalls(), 3);
  assert.equal(box.innerHTMLSets, 3);
  assert.deepEqual(cellIds(box, '.cloudcell'), ['b', 'a', 'c']);

  /* 外层结构变化（新增一个库）也走完整重建 */
  const next = cdata([cbook('b', '书B'), cbook('a', '书A', 99)], [cbook('c', '书C')]);
  next.stores.push({ key: 's3b', label: 'B2 桶', provider: 's3', state: 'ok', books: [cbook('d', '书D')] });
  sandbox._cloudData = next;
  sandbox.drawCloud(box);
  assert.equal(h.listInCalls(), 4, '外层分组结构变化走完整重建');
  assert.equal(box.innerHTMLSets, 4);
  assert.deepEqual(cellIds(box, '.cloudcell'), ['b', 'a', 'c', 'd']);
});

test('云端卡片/行封面走 coverImgHtml：外层 class 原样、在库书 /api/thumb 补 w=280 且不重复、外链不加 w', () => {
  const { sandbox } = makeCloudHarness();
  const inLibBook = {
    id: 'x1', title: '书X', pages: 3, bytes: 10, thumb: '',
    inLib: true, inLedger: true, importable: false, missing: false,
  };
  const cellHtml = sandbox.cloudCard(inLibBook, { key: 'r2' });
  assert.ok(cellHtml.startsWith('<div class="cloudcell inlib" data-cid="x1"><div class="ccimg">'));
  assert.ok(cellHtml.includes(
    '<img class="skel" loading="lazy" decoding="async" alt="" src="/api/thumb/x1?w=180&amp;fit=cover"'
    + ' data-src="/api/thumb/x1?w=180&amp;fit=cover"'
    + ' onerror="this.style.display=&#39;none&#39;">'));
  assert.equal((cellHtml.match(/w=180/g) || []).length, 2, 'src 与 data-src 同 URL 各一次');
  sandbox.devicePixelRatio = 2;
  const cellHi = sandbox.cloudCard(inLibBook, { key: 'r2' });
  assert.ok(cellHi.includes('src="/api/thumb/x1?w=300&amp;fit=cover"'), 'DPR2 150x200 card uses 300 bucket');
  sandbox.devicePixelRatio = 1;

  const rowHtml = sandbox.cloudRow(inLibBook, { key: 'r2' });
  assert.ok(rowHtml.startsWith('<div class="cloudrow inlib" data-cid="x1"><div class="cloudthumbwrap">'));
  assert.ok(rowHtml.includes(
    '<img class="cloudthumb skel" loading="lazy" decoding="async" alt="" src="/api/thumb/x1?w=96&amp;fit=cover"'
    + ' data-src="/api/thumb/x1?w=96&amp;fit=cover"'
    + ' onerror="this.parentNode.hidden=true">'));
  assert.equal((rowHtml.match(/w=96/g) || []).length, 2, 'src 与 data-src 同 URL 各一次');

  const ext = Object.assign({}, inLibBook, { inLib: false, thumb: 'https://img.test/x.jpg' });
  const extCell = sandbox.cloudCard(ext, { key: 'r2' });
  assert.ok(extCell.includes(
    '<img class="skel" loading="lazy" decoding="async" alt="" src="https://img.test/x.jpg"'));
  assert.equal(extCell.indexOf('w='), -1);
  assert.ok(extCell.startsWith('<div class="cloudcell" data-cid="x1"><div class="ccimg">'));
});
