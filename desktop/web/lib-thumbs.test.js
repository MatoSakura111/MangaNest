'use strict';

/* lib-thumbs 自愈的两条契约（不牺牲成功率，只收敛缓存穿透）：
   · 有像素的健康图（naturalWidth > 0）任何 sweep（含每第 5 轮全量扫）都不重设 src；
   · 同一 pass 的重试按 7 张/160ms 分批错峰，34 张不会同一毫秒发出；stop() 清干净；
   · _r= 是每图有界重试序号 1..3（服务端 200 带 no-cache，失败 404 不带
     缓存头，所以 _r= 必须留，但不能全局自增把缓存全打穿）。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeImg(src, opt) {
  opt = opt || {};
  const img = {
    tagName: 'IMG',
    isConnected: opt.connected !== false,
    offsetParent: opt.hidden ? null : {},
    complete: opt.complete !== false,
    naturalWidth: opt.naturalWidth || 0,
    loading: 'lazy',
    dataset: { hretry: '', herrfixed: '' },
    parentNode: null,
    _attrs: { src: src, 'data-src': opt.dataSrc },
    _top: Number(opt.top) || 0,
    getBoundingClientRect() {
      const top = this._top;
      return { top: top, bottom: top + 100, left: 0, right: 100 };
    },
    getAttribute(k) { return this._attrs[k] == null ? null : this._attrs[k]; },
    hasAttribute(k) { return this._attrs[k] != null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
  };
  Object.defineProperty(img, 'src', {
    get() { return this._attrs.src == null ? '' : this._attrs.src; },
    set(v) { this._attrs.src = v; },
  });
  return img;
}

function makeBox(imgs) {
  return { querySelectorAll() { return imgs; }, addEventListener() {} };
}

function load(opt) {
  const clock = { now: 0, timers: [] };
  const sandbox = {
    setTimeout(fn, ms) {
      const t = { fn: fn, at: clock.now + (ms || 0), dead: false };
      clock.timers.push(t);
      return t;
    },
    clearTimeout(t) { if (t) t.dead = true; },
    document: { createElement() { return { className: '', textContent: '', title: '', setAttribute() {} }; } },
    Math: Math, String: String, Number: Number, Object: Object, Array: Array,
    window: { innerHeight: 600, innerWidth: 800 },
  };
  if (opt && opt.IntersectionObserver) sandbox.IntersectionObserver = opt.IntersectionObserver;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'lib-thumbs.js'), 'utf8'), sandbox);
  function advance(ms) {
    const end = clock.now + ms;
    for (;;) {
      clock.timers.sort((a, b) => a.at - b.at);
      const t = clock.timers.find((x) => !x.dead && x.at <= end);
      if (!t) break;
      t.dead = true;
      clock.now = t.at;
      t.fn();
    }
    clock.now = end;
  }
  return { LIBTHUMB: sandbox.LIBTHUMB, advance: advance };
}

const busted = (imgs) => imgs.filter((im) => /_r=/.test(im.src)).length;

test('有像素的健康封面在任何 sweep（含全量扫）都不重设 src', () => {
  const s = load();
  const ok = makeImg('/api/thumb/1?w=300', { naturalWidth: 300 });
  const box = makeBox([ok]);
  for (let i = 0; i < 10; i++) s.LIBTHUMB.sweep(box, 0); // 第 5、10 轮是 full 全量扫
  assert.equal(ok.src, '/api/thumb/1?w=300');
  assert.equal(ok.loading, 'lazy');
});

test('同一 pass 34 张重试按 7 张/批错峰，不在一瞬间穿透缓存', () => {
  const s = load();
  const imgs = [];
  for (let i = 0; i < 34; i++) {
    imgs.push(makeImg('/api/thumbfile?path=x' + i, { dataSrc: '/api/thumbfile?path=x' + i }));
  }
  const box = makeBox(imgs);
  s.LIBTHUMB.sweep(box, 0);
  assert.equal(busted(imgs), 7, '首批只发 7 张');
  s.advance(100);
  assert.equal(busted(imgs), 7, '100ms 内不追加');
  s.advance(700);
  assert.equal(busted(imgs), 34, '约 640ms 内 34 张全部发完');
  assert.ok(imgs.every((im) => im.loading === 'eager'));
  assert.ok(imgs.every((im) => /^\/api\/thumbfile\?path=x\d+&_r=\d+$/.test(im.src)), 'URL 干净只有一层 _r=');
});

test('stop() 清掉挂起批次并归还重试预算，旧链不泄漏不重复触发', () => {
  const s = load();
  const imgs = [];
  for (let i = 0; i < 20; i++) imgs.push(makeImg('/api/thumb/' + i));
  const box = makeBox(imgs);
  s.LIBTHUMB.sweep(box, 0);
  s.LIBTHUMB.stop();
  const before = busted(imgs);
  s.advance(3000);
  assert.equal(busted(imgs), before, 'stop 之后不再有任何批发出');
  assert.equal(before, 7);
  const cancelled = imgs.filter((im) => im.dataset.hretry === '');
  assert.equal(cancelled.length, 13, '没发出去的图允许下一轮重新入选');
  assert.ok(cancelled.every((im) => (im.__mhRetry || 0) === 0), '撤销的重试不占预算');
});

test('_r= 是每图有界重试序号 1..3，不全局自增也不叠加参数', () => {
  const s = load();
  const img = makeImg('/api/thumbfile?path=a&_r=2', { dataSrc: '/api/thumbfile?path=a' });
  const box = makeBox([img]);
  const vals = new Set();
  for (let i = 0; i < 20; i++) {
    s.LIBTHUMB.sweep(box, 0);          // 第 5/10/15/20 轮是 full 全量扫
    s.advance(300);
    const m = /_r=(\d+)/.exec(img.src);
    if (m) vals.add(m[1]);
    img.dataset.hretry = '';           // 模拟这张图又失败、允许后面再试
  }
  assert.deepEqual(Array.from(vals).sort(), ['1', '2', '3']);
  assert.equal(img.src, '/api/thumbfile?path=a&_r=3');
  assert.equal((img.src.match(/_r=/g) || []).length, 1);
});

test('排队没发出的重试图不会因 patience 轮次被换成占位（160 张一屏）', () => {
  const s = load();
  const imgs = [];
  for (let i = 0; i < 160; i++) {
    const im = makeImg('/api/cloud/thumb?id=q' + i, { dataSrc: '/api/cloud/thumb?id=q' + i });
    im.parentNode = {
      replaceChild(ph) { im._replaced = ph; im.isConnected = false; },
    };
    imgs.push(im);
  }
  const box = makeBox(imgs);
  s.LIBTHUMB.sweep(box, 0);
  assert.equal(busted(imgs), 7, '首批只发 7 张，其余排队');

  for (let round = 1; round <= 4; round++) {   // 云端图 patience=4，轮次早已越过它
    s.advance(200);
    s.LIBTHUMB.sweep(box, round);
    const queued = imgs.filter((im) => !/_r=/.test(im.src));
    assert.ok(queued.length > 100, '第 ' + round + ' 轮仍有大量图排队未发出');
    assert.equal(
      queued.filter((im) => im._replaced).length, 0,
      '排队没发出的图绝不因排队轮次到 patience 被换成占位'
    );
  }

  s.advance(10000);
  assert.equal(busted(imgs), 160, '160 张最终全部发出 _r= 请求');
  assert.ok(
    imgs.filter((im) => !im._replaced).every((im) => /_r=/.test(im.src)),
    '没被占位的图都真的发出过 src'
  );
});

test('频繁重渲染（每 200ms watch 一次）不丢排队中的封面', () => {
  const s = load();
  const imgs = [];
  for (let i = 0; i < 40; i++) imgs.push(makeImg('/api/thumb/' + i));
  const box = makeBox(imgs);
  s.LIBTHUMB.sweep(box, 0);                     // 40 张入选，泵只发出 7 张
  assert.equal(busted(imgs), 7);
  for (let i = 0; i < 5; i++) {
    s.advance(200);                             // 每 200ms 一次重渲染（watch 重启）
    s.LIBTHUMB.watch(box);
  }
  s.advance(3000);
  assert.equal(busted(imgs), 40, '反复 watch 之后队列尾部的封面也全部发出');
});


test('MEM-04 离屏封面释放：滚到底后仅近屏保留 src，远屏清空且滚回可回填', () => {
  const viewport = 600, cardH = 100, total = 500, margin = 300;
  let scrollY = 0;
  const state = { io: null };
  class FakeIO {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.targets = []; state.io = this; }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; this.dead = true; }
    fire() {
      const lo = scrollY - margin, hi = scrollY + viewport + margin;
      const entries = this.targets.map((img) => {
        const m = /\/api\/thumb\/(\d+)/.exec(img.getAttribute('data-rel-src') || img.getAttribute('data-src') || img.getAttribute('src') || '');
        const i = m ? Number(m[1]) : 0;
        const top = i * cardH;
        return { target: img, isIntersecting: top < hi && top + cardH > lo };
      });
      this.cb(entries);
    }
  }
  const s = load({ IntersectionObserver: FakeIO });
  const imgs = [];
  for (let i = 0; i < total; i++) {
    const im = makeImg('/api/thumb/' + i + '?w=300');
    im.setAttribute('width', '300');
    im.setAttribute('height', '400');
    imgs.push(im);
  }
  const box = makeBox(imgs);
  s.LIBTHUMB.watch(box);
  assert.ok(state.io, 'watch 后应创建离屏观察器');
  state.io.fire();
  scrollY = total * cardH - viewport;
  state.io.fire();
  const cap2 = Math.ceil(viewport / cardH) * 2;
  const withSrc = imgs.filter((im) => String(im.getAttribute('src') || '') !== '');
  assert.ok(withSrc.length <= cap2, '近屏保留数 ' + withSrc.length + ' 应 <= ' + cap2);
  assert.equal(imgs[0].src, '', '远屏封面 src 清空释放解码位图');
  assert.equal(imgs[0].getAttribute('data-rel-src'), '/api/thumb/0?w=300', '原地址存进独立 data-rel-src');
  assert.equal(imgs[0].getAttribute('data-src'), null, '不写入/不覆盖渲染器 data-src');
  assert.equal(imgs[499].src, '/api/thumb/499?w=300', '视口内封面保留');
  assert.equal(imgs[0].getAttribute('width'), '300', '占位尺寸保留不跳动');
  scrollY = 0;
  state.io.fire();
  assert.equal(imgs[0].src, '/api/thumb/0?w=300', '滚回视口按 data-rel-src 恢复');
  assert.equal(imgs[0].getAttribute('data-rel-src'), '/api/thumb/0?w=300', '恢复后保留 data-rel-src 供下次释放');
  s.LIBTHUMB.stop();
  assert.equal(state.io.dead, true, 'stop 时断开观察器');
});

test('离屏释放不覆盖 data-src；回填优先 data-rel-src，可回退 data-src；sweep 救回可见空 src', () => {
  const state = { io: null, created: 0 };
  class FakeIO {
    constructor(cb) { this.cb = cb; this.targets = []; this.dead = false; state.io = this; state.created++; }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; this.dead = true; }
  }
  const s = load({ IntersectionObserver: FakeIO });
  const im = makeImg('/api/thumb/7?w=300&_r=1', { dataSrc: '/api/thumb/7?w=300' });
  const box = makeBox([im]);
  s.LIBTHUMB.wireRelease(box);
  state.io.cb([{ target: im, isIntersecting: false }]);
  assert.equal(im.src, '');
  assert.equal(im.getAttribute('data-src'), '/api/thumb/7?w=300', '渲染器 data-src 原样保留');
  assert.equal(im.getAttribute('data-rel-src'), '/api/thumb/7?w=300&_r=1');
  s.LIBTHUMB.sweep(box, 0);
  assert.equal(im.src, '/api/thumb/7?w=300&_r=1', '可见空 src 由 sweep 从 data-rel-src 回填');
  assert.equal(im.getAttribute('data-src'), '/api/thumb/7?w=300');
  assert.equal(im.getAttribute('data-rel-src'), '/api/thumb/7?w=300&_r=1', '恢复后 data-rel-src 保留');
  /* 兼容旧数据：没有 data-rel-src 时回退 data-src */
  const old = makeImg('', { dataSrc: '/api/thumb/8?w=300' });
  const oldBox = makeBox([old]);
  s.LIBTHUMB.wireRelease(oldBox);
  state.io.cb([{ target: old, isIntersecting: true }]);
  assert.equal(old.src, '/api/thumb/8?w=300', '无 data-rel-src 时回退 data-src 恢复');
  /* 同一容器重复 wireRelease 复用观察器，只 observe 新增 img */
  const im2 = makeImg('/api/thumb/9?w=300');
  const box2 = makeBox([im, im2]);
  s.LIBTHUMB.wireRelease(box2);
  const createdAfterFirst = state.created;
  s.LIBTHUMB.wireRelease(box2);
  assert.equal(state.created, createdAfterFirst, '同容器重复接入不重建观察器');
  assert.ok(!state.io.dead, '不反复 disconnect');
  assert.equal(state.io.targets.filter((x) => x === im2).length, 1, '新增 img 只 observe 一次');
  s.LIBTHUMB.stop();
});


test('网页版 getAttribute(src) 深兜底：真实 src 已清空时回填不被误判已有 src', () => {
  const state = { io: null };
  class FakeIO {
    constructor(cb) { this.cb = cb; this.targets = []; state.io = this; }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; }
  }
  const s = load({ IntersectionObserver: FakeIO });
  const im = makeImg('/api/thumb/12?w=300', { dataSrc: '/api/thumb/12?w=300' });
  im.dataset.mhVsrc = '/api/thumb/12?w=300';
  const origGet = im.getAttribute.bind(im);
  im.getAttribute = function (k) {
    if (k === 'src' && !im.hasAttribute('src') && im.dataset.mhVsrc) return im.dataset.mhVsrc;
    return origGet(k);
  };
  s.LIBTHUMB.wireRelease(makeBox([im]));
  state.io.cb([{ target: im, isIntersecting: false }]);
  assert.equal(im.hasAttribute('src'), false, '释放后真实 src 属性已清空');
  assert.equal(im.getAttribute('src'), '/api/thumb/12?w=300', '网页版 getAttribute 仍兜底返回虚拟地址');
  state.io.cb([{ target: im, isIntersecting: true }]);
  assert.equal(im.src, '/api/thumb/12?w=300', '切回页面必须按 data-rel-src 回填');
  assert.equal(im.hasAttribute('src'), true, '回填后真实 src 属性恢复');
  s.LIBTHUMB.stop();
});

test('多次 release/restore 循环仍可恢复：data-rel-src 保留原值不被覆盖，data-src 兜底保留', () => {
  const state = { io: null, created: 0 };
  class FakeIO {
    constructor(cb) { this.cb = cb; this.targets = []; state.io = this; state.created++; }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; this.dead = true; }
  }
  const s = load({ IntersectionObserver: FakeIO });
  const im = makeImg('/api/thumb/11?w=300', { dataSrc: '/api/thumb/11?w=300' });
  const box = makeBox([im]);
  s.LIBTHUMB.wireRelease(box);
  const io = state.io;
  for (let i = 0; i < 3; i++) {
    io.cb([{ target: im, isIntersecting: false }]);
    assert.equal(im.src, '', '第 ' + (i + 1) + ' 次释放清空 src');
    assert.equal(im.getAttribute('data-rel-src'), '/api/thumb/11?w=300', '保留原始地址');
    assert.equal(im.getAttribute('data-src'), '/api/thumb/11?w=300');
    io.cb([{ target: im, isIntersecting: true }]);
    assert.equal(im.src, '/api/thumb/11?w=300', '第 ' + (i + 1) + ' 次恢复成功');
    assert.equal(im.getAttribute('data-rel-src'), '/api/thumb/11?w=300', '恢复后不删 data-rel-src');
  }
  im.setAttribute('src', '/api/thumb/11?w=300&_r=2');
  io.cb([{ target: im, isIntersecting: false }]);
  assert.equal(im.getAttribute('data-rel-src'), '/api/thumb/11?w=300', '再次释放不覆盖已有 data-rel-src');
  io.cb([{ target: im, isIntersecting: true }]);
  assert.equal(im.src, '/api/thumb/11?w=300', '仍能恢复回原始地址');
  s.LIBTHUMB.stop();
});

test('多容器 wireRelease 共用唯一观察器：新容器不清空旧容器、不重建不 disconnect', () => {
  const state = { io: null, created: 0 };
  class FakeIO {
    constructor(cb) { this.cb = cb; this.targets = []; state.io = this; state.created++; }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; this.dead = true; }
  }
  const s = load({ IntersectionObserver: FakeIO });
  const mangaImgs = [makeImg('/api/thumb/1?w=300'), makeImg('/api/thumb/2?w=300')];
  const animeImgs = [makeImg('/api/anime/cover?dir=x&w=240'), makeImg('/api/anime/cover?dir=y&w=240')];
  const mangaBox = makeBox(mangaImgs);
  const animeBox = makeBox(animeImgs);
  s.LIBTHUMB.wireRelease(mangaBox);
  const io = state.io;
  s.LIBTHUMB.wireRelease(animeBox);
  assert.equal(state.created, 1, '全局只创建一个观察器');
  assert.equal(io.dead, undefined, '换容器不 disconnect 旧观察器');
  assert.ok(mangaImgs.every((im) => io.targets.indexOf(im) >= 0), '旧漫画容器观察保持有效');
  assert.ok(animeImgs.every((im) => io.targets.indexOf(im) >= 0), '新动画容器已纳入同一观察器');
  s.LIBTHUMB.wireRelease(mangaBox);
  assert.equal(io.targets.filter((x) => x === mangaImgs[0]).length, 1, '重复 wireRelease 不重复 observe');
  s.LIBTHUMB.stop();
  assert.equal(io.dead, true, '只有显式 stop 才 disconnect');
});

const VIEW_SRC = fs.readFileSync(path.join(__dirname, 'lib-view.js'), 'utf8');
function loadSlideSetSrc() {
  const a = VIEW_SRC.indexOf('function slideSetSrc(');
  const b = VIEW_SRC.indexOf('function slideTick(');
  assert.ok(a > 0 && b > a, 'lib-view.js 里找不到 slideSetSrc');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(VIEW_SRC.slice(a, b), sandbox);
  return sandbox.slideSetSrc;
}

test('轮播复用 img 换封面后 data-src/data-rel-src 同步：释放回填、sweep 救回、失败重试都指向当前封面', () => {
  const state = { io: null };
  class FakeIO {
    constructor(cb) { this.cb = cb; this.targets = []; state.io = this; }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; }
  }
  const s = load({ IntersectionObserver: FakeIO });
  const slideSetSrc = loadSlideSetSrc();
  const A = '/api/thumb/a?w=300', B = '/api/thumb/b?w=300';
  const im = makeImg(A, { dataSrc: A });
  im.setAttribute('data-rel-src', A);
  const box = makeBox([im]);
  s.LIBTHUMB.wireRelease(box);
  assert.equal(slideSetSrc(im, B), true);
  assert.equal(im.getAttribute('data-src'), B, 'data-src 跟着换');
  assert.equal(im.getAttribute('data-rel-src'), B, 'data-rel-src 跟着换');
  /* 离屏释放 → 回填：必须是当前轮播封面 B，不是旧封面 A */
  state.io.cb([{ target: im, isIntersecting: false }]);
  assert.equal(im.src, '', '离屏释放清空 src');
  assert.equal(im.getAttribute('data-rel-src'), B);
  state.io.cb([{ target: im, isIntersecting: true }]);
  assert.equal(im.src, B, '回填当前封面');
  /* 再次释放 → sweep 救回：同样指向 B */
  state.io.cb([{ target: im, isIntersecting: false }]);
  s.LIBTHUMB.sweep(box, 0);
  assert.equal(im.src, B, 'sweep 救回当前封面');
  s.LIBTHUMB.stop();
  /* 失败重试：data-src 已同步，apply 打的是 B 而不是 A */
  const im2 = makeImg(A, { dataSrc: A });
  im2.setAttribute('data-rel-src', A);
  assert.equal(slideSetSrc(im2, B), true);
  const box2 = makeBox([im2]);
  s.LIBTHUMB.sweep(box2, 0);
  assert.equal(im2.src, B + '&_r=1', '失败重试请求当前封面');
  assert.ok(!im2.src.includes('/api/thumb/a'), '绝不回退到旧封面');
});

test('sweep 只回填真实视口内空 src 图，不把离屏图回填造成 IO 拉锯', () => {
  const s = load();
  const visible = makeImg('', { dataSrc: '/api/thumb/v?w=300', top: 10 });
  visible.setAttribute('data-rel-src', '/api/thumb/v?w=300');
  const offscreen = makeImg('', { dataSrc: '/api/thumb/o?w=300', top: 5000 });
  offscreen.setAttribute('data-rel-src', '/api/thumb/o?w=300');
  const box = makeBox([visible, offscreen]);
  const hit = s.LIBTHUMB.sweep(box, 0);
  assert.equal(hit, 1);
  assert.equal(visible.src, '/api/thumb/v?w=300', '视口内封面被回填');
  assert.equal(offscreen.src, '', '离屏封面保持空 src，不被定时 sweep 回填');
  assert.equal(offscreen.getAttribute('data-rel-src'), '/api/thumb/o?w=300', '离屏图原始地址仍保留');
});
