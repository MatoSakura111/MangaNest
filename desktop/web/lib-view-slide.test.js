'use strict';

/* 书架卡片封面轮播（slideTick）的节点池合约。
 *
 * 挂机时每 2.8s 一拍：**不再新建/插入 img 节点、不再改写 dataset.covers**，
 * 只复用固定 3 张 img 换 src + 换 class（CSS 靠 `.tcslide>img.on` / `.prev`
 * 的 opacity 过渡做交叉淡入，DOM 顺序决定谁在上）。
 *
 * 断言口径：
 *   ① 跑 10 拍后 `box.querySelectorAll('img').length` 不增长（池只建一次）；
 *   ② `dataset.covers` 一个字节都不变，其它 dataset 键也不被写（只有 data-i）；
 *   ③ 轮播游标照常推进、按序走完所有封面并回到第一张；
 *   ④ 外部重写 dataset.covers 能被感知并重置游标；
 *   ⑤ 视觉/跳过条件（hidden / pause / n<2 / 视口门控）与「整圈同一张图就不动」保持。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'lib-view.js'), 'utf8');

/* 只把轮播那一段（imgSig / samePic / 池化 slideTick / startSlide）塞进沙箱：
   整份 lib-view.js 还牵扯 LIB / SETVIEW / 渲染主流程，与本合约无关。 */
function slideCode() {
  const a = SRC.indexOf('function imgSig(img) {');
  const b = SRC.indexOf('function thumbCell(b) {');
  assert.ok(a > 0 && b > a, 'lib-view.js 里找不到轮播段（imgSig .. thumbCell）');
  return SRC.slice(a, b);
}

/* ---------------- 极简假 DOM ---------------- */
function mkEl(tag, doc) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    parentNode: null,
    isConnected: true,
    complete: true,
    naturalWidth: 0,
    _attrs: Object.create(null),
    _cls: new Set(),
    _srcWrites: 0,
    _dsWrites: [],
  };
  el._dsWrites = [];
  el.classList = {
    add: (c) => { el._cls.add(c); },
    remove: (c) => { el._cls.delete(c); },
    contains: (c) => el._cls.has(c),
    toggle: (c, on) => {
      const want = on === undefined ? !el._cls.has(c) : !!on;
      if (want) el._cls.add(c); else el._cls.delete(c);
    },
  };
  Object.defineProperty(el, 'className', {
    get: () => Array.from(el._cls).join(' '),
    set: (v) => { el._cls = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  Object.defineProperty(el, 'lastElementChild', {
    get: () => el.children[el.children.length - 1] || null,
  });
  Object.defineProperty(el, 'src', {
    get: () => el._attrs.src || '',
    set: (v) => {
      el._attrs.src = String(v);
      el._srcWrites++;
      el.naturalWidth = 0;   // 真实浏览器：赋 src 后要等解码，这里也留一拍
      el.complete = false;
    },
  });
  el.setAttribute = (k, v) => { el._attrs[k] = String(v); };
  el.getAttribute = (k) => (k in el._attrs ? el._attrs[k] : null);
  el.appendChild = (c) => {
    if (c.parentNode) {
      const i = c.parentNode.children.indexOf(c);
      if (i >= 0) c.parentNode.children.splice(i, 1);
    }
    c.parentNode = el;
    el.children.push(c);
    return c;
  };
  el.getContext = () => (doc && doc._canvas ? doc._canvas() : null);
  const ds = {};
  el.dataset = new Proxy(ds, {
    set(t, k, v) { el._dsWrites.push(String(k)); t[k] = v; return true; },
    deleteProperty(t, k) { el._dsWrites.push('-' + String(k)); return delete t[k]; },
  });
  return el;
}

/** canvas: 'plain' → getContext 返回 null（imgSig 算不出指纹，samePic 恒 false，等于每张都不同）
 *          'same'  → 每张图画出来都一样（模拟「几卷封面是同一张图」）。 */
function makeDoc(boxes, canvas) {
  const doc = {
    hidden: false,
    created: 0,
    _boxes: boxes,
    _canvas: canvas === 'same'
      ? () => ({ drawImage() {}, getImageData() { return { data: new Uint8Array(8 * 8 * 4).fill(140) }; } })
      : null,
    createElement: (tag) => {
      if (String(tag).toLowerCase() === 'img') doc.created++;
      return mkEl(tag, doc);
    },
    querySelectorAll: (sel) => (sel === '.tcslide' ? doc._boxes.slice() : []),
    addEventListener: () => {},
  };
  return doc;
}

function load(boxes, opts) {
  const doc = makeDoc(boxes, opts && opts.canvas);
  const sandbox = {
    document: doc,
    window: { IntersectionObserver: function () {}, addEventListener: () => {} },
    currentTab: () => 'lib',
    Number, String, Boolean, Array, Object, Math, JSON, Uint8Array, console,
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(slideCode(), sandbox);
  return { s: sandbox, doc };
}

/** 一张合集卡：.tcslide 里先放一张「正在显」的封面，其余封面在 dataset.covers。 */
function mkBox(doc, covers, n, opts) {
  const box = mkEl('div', doc);
  box.className = 'tcslide';
  const img = mkEl('img', doc);
  img.className = 'skel on';
  img.setAttribute('data-act', 'img');
  img.src = 'https://cdn/0.jpg';
  img.naturalWidth = 300;
  img.complete = true;
  img._srcWrites = 0;
  box.appendChild(img);
  box.dataset.n = String(n);
  box.dataset.i = '0';
  box.dataset.covers = JSON.stringify(covers);
  if (opts && opts.pause) box.dataset.pause = '1';
  if (opts && opts.invis) box._slideVis = false;
  box._dsWrites.length = 0;
  return box;
}

/** 假浏览器里「图片解码完成」。 */
function flush(box) {
  box.children.forEach((c) => {
    if (c.tagName === 'IMG' && c.getAttribute('src')) {
      c.naturalWidth = 300;
      c.complete = true;
    }
  });
}

function onImg(box) {
  const hits = box.children.filter((c) => c.tagName === 'IMG' && c.classList.contains('on'));
  assert.equal(hits.length, 1, '任何时刻只能有一张 .on');
  return hits[0];
}

function tick(s, box) {
  s.slideTick();
  flush(box);
}

/* ---------------- ① 池化：节点不增长 / dataset 不改写 / 游标推进 ---------------- */
test('slideTick 复用固定 3 张 img：10 拍不新建节点、不改写 dataset.covers', () => {
  const covers = ['https://cdn/1.jpg', 'https://cdn/2.jpg', 'https://cdn/3.jpg'];
  const { s, doc } = load([], { canvas: 'plain' });
  const box = mkBox(doc, covers, 4);
  doc._boxes = [box];

  const coversBefore = box.dataset.covers;
  const createdBefore = doc.created;
  assert.equal(box.children.length, 1, '初始只由 markup 给一张封面图');

  const seen = [];
  for (let i = 0; i < 10; i++) {
    tick(s, box);
    assert.equal(box.children.length, 3, '池固定 3 张（当前 / prev / 待播）');
    seen.push(onImg(box).src);
    assert.deepEqual(
      box._dsWrites.filter((k) => k !== 'i'),
      [],
      '除 data-i 外不写任何 dataset 键（covers 既不 stringify 也不 delete）'
    );
  }

  assert.equal(doc.created - createdBefore, 2, '只在第一拍把池补到 3 张，之后不再 createElement');
  assert.equal(box.children.filter((c) => c.tagName === 'IMG').length, 3);
  assert.equal(box.dataset.covers, coversBefore, 'dataset.covers 保持原样，外部随时可读');
  assert.equal(box.dataset.n, '4');

  /* 轮播照常推进：走遍 4 张不同的封面，并且回到了第一张。 */
  assert.equal(new Set(seen).size, 4, '10 拍里应该走遍全部封面');
  const order = [];
  for (const u of seen) if (order[order.length - 1] !== u) order.push(u);
  assert.deepEqual(
    order.slice(0, 5),
    ['https://cdn/0.jpg', 'https://cdn/1.jpg', 'https://cdn/2.jpg', 'https://cdn/3.jpg', 'https://cdn/0.jpg'],
    '按封面顺序轮播并循环'
  );
});

/* ---------------- ② 外部重写 dataset.covers 能被感知并重置游标 ---------------- */
test('slideTick 感知外部重写 dataset.covers 并重置游标', () => {
  const { s, doc } = load([], { canvas: 'plain' });
  const box = mkBox(doc, ['https://cdn/1.jpg', 'https://cdn/2.jpg'], 3);
  doc._boxes = [box];
  for (let i = 0; i < 4; i++) tick(s, box);

  box.dataset.covers = JSON.stringify(['https://cdn/x1.jpg', 'https://cdn/x2.jpg']);
  const shown = [];
  for (let i = 0; i < 6; i++) {
    tick(s, box);
    shown.push(onImg(box).src);
  }
  assert.ok(shown.includes('https://cdn/x1.jpg'), '新列表的第一张会被轮到');
  assert.ok(shown.includes('https://cdn/x2.jpg'), '新列表的第二张也会被轮到');
  assert.equal(box.children.length, 3, '换列表也不新建节点');
  assert.equal(box.dataset.covers, JSON.stringify(['https://cdn/x1.jpg', 'https://cdn/x2.jpg']));
});

/* ---------------- ②b 外部把 covers 换成不含当前封面的新列表：旧封面绝不重播 ---------------- */
test('外部重写 covers 为不含旧 cur 的新列表后，轮到的只可能是新列表封面', () => {
  const A = 'https://cdn/a.jpg', B = 'https://cdn/b.jpg', C = 'https://cdn/c.jpg';
  const X = 'https://cdn/x.jpg', Y = 'https://cdn/y.jpg';
  const { s, doc } = load([], { canvas: 'plain' });
  const box = mkBox(doc, [A, B, C], 4);
  doc._boxes = [box];

  for (let i = 0; i < 4; i++) tick(s, box);              // 0 → a → b → c
  assert.equal(onImg(box).src, C, '先播到 c');

  box.dataset.covers = JSON.stringify([X, Y]);
  const shown = [];
  for (let i = 0; i < 10; i++) {
    tick(s, box);
    shown.push(onImg(box).src);
  }
  /* 第一拍还是旧 cur（新图要先赋 src 备好，不空帧淡入），此后绝不能再见到旧封面。 */
  const tail = shown.slice(1);
  assert.ok(
    tail.every((u) => u === X || u === Y),
    '切换后轮到的 src 只来自新列表（旧封面 c 绝不再播）：' + shown.join(',')
  );
  assert.equal(shown[0], C, '切换当拍画面保持旧图不闪切');
  assert.ok(tail.includes(X) && tail.includes(Y), '新列表两张都照常轮到');
  assert.equal(box.children.length, 3, '换列表也不新建节点');
});

/* ---------------- ③ 视觉/跳过条件一字不改 ---------------- */
test('slideTick 的跳过条件（hidden / pause / n<2 / 视口门控）保持原样', () => {
  const { s, doc } = load([], { canvas: 'plain' });
  const paused = mkBox(doc, ['https://cdn/1.jpg'], 2, { pause: true });
  const single = mkBox(doc, ['https://cdn/1.jpg'], 1);
  const invis = mkBox(doc, ['https://cdn/1.jpg'], 2, { invis: true });
  const normal = mkBox(doc, ['https://cdn/1.jpg'], 2);
  doc._boxes = [paused, single, invis, normal];

  for (let i = 0; i < 4; i++) s.slideTick();
  for (const gated of [paused, single, invis]) {
    assert.equal(gated.children.length, 1, '被跳过的卡连池都不建（零开销）');
    assert.equal(gated.children[0]._srcWrites, 0);
    assert.deepEqual(gated._dsWrites, []);
  }

  document_hidden(doc);
  const before = normal.children.length;
  const writes = normal.children.filter((c) => c.tagName === 'IMG').map((c) => c._srcWrites);
  s.slideTick();
  assert.equal(normal.children.length, before, 'document.hidden 时不干活');
  assert.deepEqual(normal.children.filter((c) => c.tagName === 'IMG').map((c) => c._srcWrites), writes);

  function document_hidden(d) { d.hidden = true; }
});

/* ---------------- ③b 复用节点换 src 必须清干净「跟着上一张图走」的台账 ----------------
   池里只有 3 个节点、会反复换 src。若不清理，lib-thumbs 的 __mhRetry 会一路涨到 3 让
   新封面永不重试、data-hretry='1' 会直接跳过它、herrfixed 会把它钉成一次性失败、imgSig
   的 _sig 会让 samePic 拿旧指纹误判「同一张图」。 */
test('slideSetSrc 换 src 时清空 lib-thumbs 台账与指纹（src 不变则原样保留）', () => {
  const { s, doc } = load([], { canvas: 'plain' });
  const im = mkEl('img', doc);
  im.setAttribute('data-act', 'img');
  im.setAttribute('data-src', 'https://cdn/old.jpg');
  im.setAttribute('data-rel-src', 'https://cdn/old.jpg');
  im.src = 'https://cdn/old.jpg';
  im.naturalWidth = 300;
  im.complete = true;

  /* 模拟这节点已经走过 3 轮失败重试 + 一次 error 自愈 + 算过指纹。 */
  im.__mhRetry = 3;
  im.__mhSeen = 9;
  im._sig = '1010';
  im._sigc = [1, 2, 3];
  im.dataset.hretry = '1';
  im.dataset.herrfixed = '1';

  assert.equal(s.slideSetSrc(im, 'https://cdn/old.jpg'), false, 'src 未变：不动节点、不清台账');
  assert.equal(im.__mhRetry, 3);
  assert.equal(im.getAttribute('data-src'), 'https://cdn/old.jpg', 'src 未变：data-src 不动');

  assert.equal(s.slideSetSrc(im, 'https://cdn/new.jpg'), true, 'src 变了：换图且清台账');
  assert.equal(im.getAttribute('src'), 'https://cdn/new.jpg');
  assert.equal(im.getAttribute('data-src'), 'https://cdn/new.jpg', 'data-src 同步到当前封面');
  assert.equal(im.getAttribute('data-rel-src'), 'https://cdn/new.jpg', 'data-rel-src 同步到当前封面，释放回填不回旧图');
  assert.equal(im.__mhRetry, 0, '新封面重新拿到 3 次重试预算');
  assert.equal(im.__mhSeen, 0);
  assert.equal(im._sig, null, '指纹作废');
  assert.equal(im._sigc, null);
  assert.equal(im.dataset.hretry, undefined, 'data-hretry 不残留');
  assert.equal(im.dataset.herrfixed, undefined, 'data-herrfixed 不残留');
});

/* ---------------- ④ 整圈封面都是同一张图：保持不动，且不每拍白改 src ---------------- */
test('slideTick 遇到整圈同一张图就彻底不动（不再每拍改 src）', () => {
  const { s, doc } = load([], { canvas: 'same' });
  const box = mkBox(doc, ['https://cdn/1.jpg', 'https://cdn/2.jpg'], 3);
  doc._boxes = [box];

  for (let i = 0; i < 8; i++) tick(s, box);
  const snapshot = () => ({
    on: onImg(box).src,
    writes: box.children.reduce((n, c) => n + (c._srcWrites || 0), 0),
  });
  const a = snapshot();
  for (let i = 0; i < 6; i++) tick(s, box);
  const b = snapshot();
  assert.deepEqual(b, a, '画面一样就不切，也不再反复改 src');
  assert.equal(box.children.length, 3);
});
