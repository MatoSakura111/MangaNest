'use strict';

/* 动效行为契约（用户最新口径：「按压克制不动、转场灵动有界」）——全部跑真函数/事件逐帧采样，不查源码字符串：
   1) paneIn 有真实方向位移且单调无超调，外部夸张 dist/ms/from 被限幅（floor ≥0.78），axis:'none' 不写 transform；
   2) floatIn 默认有浮起，显式 lift:0 仍严格零纵向位移；
   3) listIn 前排轻错峰、起始透明度 ≥0.6、封顶 30 项不碰后续项、重入清旧批无内联残留；
   4) viewSwap 保持 ≥0.82 高谷值单次换内容并带收放，结束清空内联样式；
   5) switchTab 有/无壁纸统一零重叠：旧页同帧让位（摘 active、清内联样式，不写 absolute/zIndex 覆盖层，不挂 anim-out/anim-host），新页只写 transform 零 opacity 写入且方向位移单调收敛，连点不空白不串台；
   6) 顶栏 .railtabs-ind 指示条首帧无过渡落位、切页滑动、无选中文字页签时隐藏；
   7) 共享 cubic-bezier(.16,1,.3,1) 求解器同输入同输出、单调无过冲，tween 与兼容别名共用同一条曲线。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = __dirname;
const animJs = fs.readFileSync(path.join(root, 'anim.js'), 'utf8');
const tabfadeJs = fs.readFileSync(path.join(root, 'anim', 'tabfade.js'), 'utf8');
const topbarJs = fs.readFileSync(path.join(root, 'topbar.js'), 'utf8');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cs) => cs.forEach((c) => set.add(c)),
    remove: (...cs) => cs.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
    _set: set,
  };
}

function makeStyleEl(classes = []) {
  const opWrites = [];
  const tfWrites = [];
  const store = {};
  const style = {};
  for (const k of ['opacity', 'transform', 'willChange', 'transition', 'position', 'left', 'top', 'width', 'right', 'bottom', 'zIndex', 'pointerEvents', 'transformOrigin', 'minHeight']) {
    Object.defineProperty(style, k, {
      configurable: true,
      get() { return store[k] === undefined ? '' : store[k]; },
      set(v) {
        store[k] = v;
        if (k === 'opacity' && v !== '') opWrites.push(Number(v));
        if (k === 'transform' && v !== '') tfWrites.push(String(v));
      },
    });
  }
  return {
    style,
    opWrites,
    tfWrites,
    classList: makeClassList(classes),
    parentNode: {},
    addEventListener() {},
  };
}

function txOf(transform) {
  const m = /translateX\((-?[\d.]+)px\)/.exec(transform || '');
  return m ? Number(m[1]) : null;
}

function tyOf(transform) {
  const m = /translateY\((-?[\d.]+)px\)/.exec(transform || '');
  return m ? Number(m[1]) : null;
}

function buildAnimSandbox({ reduced = false, hasBg = false } = {}) {
  const rafQ = [];
  const timers = [];
  const events = [];
  const ctx = {
    window: {
      matchMedia: () => ({ matches: reduced }),
      dispatchEvent: (ev) => { events.push(ev.type); return true; },
    },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => { throw new Error('switchTab must not clone DOM veil nodes'); },
      readyState: 'loading',
      addEventListener: () => {},
      body: { classList: { contains: (c) => (c === 'has-bg' ? hasBg : false) } },
    },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    MutationObserver: undefined,
    Event: function (type) { this.type = type; },
    Math,
  };
  vm.createContext(ctx);
  vm.runInContext(animJs, ctx, { filename: 'anim.js' });
  vm.runInContext(tabfadeJs, ctx, { filename: 'tabfade.js' });

  let now = 0;
  function pump(frames, stepMs = 16) {
    for (let f = 0; f < (frames || 60) && rafQ.length; f++) {
      now += stepMs;
      const batch = rafQ.splice(0);
      for (const cb of batch) cb(now);
    }
  }
  return { ANIM: ctx.window.ANIM, pump, rafQ, events, ctx };
}

test('paneIn：方向滑入可感知、单调无超调，外部夸张参数被限幅，axis:none 不写 transform', () => {
  const { ANIM, pump } = buildAnimSandbox();

  const el = makeStyleEl();
  ANIM.paneIn(el, { axis: 'x', dir: 1 });
  assert.equal(txOf(el.style.transform), 24, 'paneIn x 默认起点为 +24px（dir=1 从右侧滑入）');
  const op0 = Number(el.style.opacity);
  assert.ok(op0 >= 0.78 && op0 < 1, `paneIn 起始透明度应在 [0.78,1) 内，实际 ${op0}`);

  const xs = [];
  const ops = [];
  for (let i = 0; i < 40 && (el.style.opacity !== '' || el.style.transform !== ''); i++) {
    pump(1);
    const x = txOf(el.style.transform);
    if (x !== null) xs.push(x);
    if (el.style.opacity !== '') ops.push(Number(el.style.opacity));
  }
  assert.ok(xs.length >= 5, `paneIn 应补间多帧，实际 ${xs.length} 帧`);
  for (let i = 0; i < xs.length; i++) {
    assert.ok(xs[i] >= -0.001 && xs[i] <= 24.01, `dir=1 位移不得越过终点产生负向超调，第 ${i} 帧 ${xs[i]}`);
    if (i > 0) assert.ok(xs[i] <= xs[i - 1] + 0.01, `位移应单调收拢，第 ${i} 帧 ${xs[i]} > ${xs[i - 1]}`);
  }
  for (let i = 1; i < ops.length; i++) assert.ok(ops[i] >= ops[i - 1] - 1e-6, 'paneIn 透明度应单调上升');
  assert.equal(el.style.opacity, '');
  assert.equal(el.style.transform, '');
  assert.equal(el.style.willChange, '');

  const rev = makeStyleEl();
  ANIM.paneIn(rev, { axis: 'y', dir: -1, dist: 120, ms: 1500, from: 0.05 });
  const y0 = tyOf(rev.style.transform);
  assert.ok(y0 < 0 && Math.abs(y0) <= 32.01, `dir=-1 应从上方滑入且 dist 被限幅 ≤32px，实际 ${y0}`);
  assert.ok(Number(rev.style.opacity) >= 0.78, `from 下限保护应 ≥0.78，实际 ${rev.style.opacity}`);
  for (let i = 0; i < 20; i++) pump(1); // 320ms 内必须已收尾（1500ms 未被采纳）
  assert.equal(rev.style.opacity, '', '夸张 ms:1500 不得把动画拉长到 320ms 仍未结束');
  assert.equal(rev.style.transform, '');

  const pure = makeStyleEl();
  ANIM.paneIn(pure, { axis: 'none', dir: 1 });
  for (let i = 0; i < 30; i++) pump(1);
  assert.equal(pure.tfWrites.length, 0, `axis:'none' 不得写任何 transform，实际写入 ${pure.tfWrites.join(',')}`);
  assert.ok(pure.opWrites.length >= 3, 'axis:none 仍应有多帧淡化');
  assert.equal(pure.style.opacity, '');
});

test('共享 cubic-bezier(.16,1,.3,1) 求解器：同输入同输出、单调无过冲，tween 与兼容别名共用同一条曲线', () => {
  const { ANIM, pump } = buildAnimSandbox();
  const f = ANIM.easeOutBezier;
  assert.equal(typeof f, 'function', '应导出共享 cubic-bezier 求解器 ANIM.easeOutBezier');
  assert.equal(f(0), 0);
  assert.equal(f(1), 1);
  let prev = -1;
  for (let i = 0; i <= 100; i++) {
    const p = i / 100;
    const y = f(p);
    assert.ok(Number.isFinite(y), `曲线输出必须有限，f(${p})=${y}`);
    assert.ok(y >= -1e-9 && y <= 1 + 1e-9, `不得过冲/回弹，f(${p})=${y}`);
    assert.ok(y >= prev - 1e-9, `曲线必须单调递增，f(${p})=${y} < 前值 ${prev}`);
    prev = y;
  }
  for (const p of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
    assert.equal(f(p), f(p), `同输入同输出，p=${p}`);
    assert.equal(ANIM.easeOutCubic(p), f(p), 'easeOutCubic 兼容别名必须指向同一求解器');
    assert.equal(ANIM.easeOutQuint(p), f(p), 'easeOutQuint 兼容别名必须指向同一求解器');
  }
  assert.ok(f(0.25) > 0.25, 'ease-out 应领先线性进度');
  assert.ok(f(0.5) > 0.9 && f(0.5) < 1, `ease-out 前半程应快速进入收尾段，f(0.5)=${f(0.5)}`);

  const vals = [];
  ANIM.tween(100, (e) => vals.push(e));
  pump(1);
  pump(1);
  assert.ok(vals.length >= 2, 'tween 应逐帧回调');
  assert.equal(vals[1], f(0.16), `tween 默认曲线应等于共享求解器，got ${vals[1]} want ${f(0.16)}`);
});

test('floatIn：默认带浮起，显式 lift:0 全程零位移，reduced-motion 瞬时清空', () => {
  const { ANIM, pump } = buildAnimSandbox();
  const el = makeStyleEl();
  ANIM.floatIn(el);
  const op0 = Number(el.style.opacity);
  assert.ok(op0 >= 0.78 && op0 < 1, `floatIn 起始透明度应 ≥0.78 防透底，实际 ${op0}`);
  const ys = [];
  for (let i = 0; i < 40 && (el.style.opacity !== '' || el.style.transform !== ''); i++) {
    pump(1);
    const y = tyOf(el.style.transform);
    if (y !== null) ys.push(y);
  }
  assert.ok(ys.length >= 5, 'floatIn 默认应跑多帧补间');
  assert.ok(ys[0] >= 10 && ys[0] <= 16, `floatIn 默认浮起幅度应在 10~16px，实际 ${ys[0]}`);
  for (const y of ys) assert.ok(y >= -0.001, `floatIn 不得过冲为负值，实际 ${y}`);

  const zero = makeStyleEl();
  ANIM.floatIn(zero, { lift: 0, ms: 200 });
  assert.ok(Number(zero.style.opacity) >= 0.78, `floatIn lift:0 起始透明度仍应 ≥0.78，实际 ${zero.style.opacity}`);
  for (let i = 0; i < 30 && (zero.style.opacity !== '' || zero.style.transform !== ''); i++) {
    pump(1);
    if (zero.style.transform !== '') assert.equal(tyOf(zero.style.transform), 0, '显式 lift:0 必须零纵向位移');
  }
  assert.ok(zero.tfWrites.length >= 4, 'lift:0 仍应跑多帧淡化');
  assert.equal(zero.style.opacity, '');
  assert.equal(zero.style.transform, '');
  assert.equal(zero.style.willChange, '');

  const rm = buildAnimSandbox({ reduced: true });
  const rel = makeStyleEl();
  rm.ANIM.floatIn(rel);
  assert.equal(rel.style.opacity, '');
  assert.equal(rel.style.transform, '');
});

test('listIn：前排轻错峰、30 项封顶不碰后排、重入清旧批无残留、未 arm 不播', () => {
  const { ANIM, pump } = buildAnimSandbox();
  const items = Array.from({ length: 40 }, () => makeStyleEl());
  const box = { querySelectorAll: () => items };

  ANIM.listIn(box, '.librow');
  pump(10);
  for (const it of items) assert.equal(it.opWrites.length, 0, '未 armList 时 listIn 不得改样式');

  ANIM.armList();
  ANIM.listIn(box, '.librow');
  for (let i = 0; i < 30; i++) {
    assert.equal(items[i].style.transform, 'translateY(12px)', `前 30 项第 ${i} 项初始浮起 12px`);
    const op = Number(items[i].style.opacity);
    assert.ok(op >= 0.6 && op < 1, `listIn 起始透明度应 ≥0.6 防透底，第 ${i} 项 ${op}`);
  }
  for (let i = 30; i < 40; i++) {
    assert.equal(items[i].style.opacity, '', `第 ${i} 项超出封顶不得写 opacity`);
    assert.equal(items[i].style.transform, '', `第 ${i} 项超出封顶不得写 transform`);
  }
  pump(2); // 首帧建立 t0 基准，第 2 帧推进 16ms：第 0 项已起步，第 20 项延迟 160ms 尚未起步
  assert.ok(Number(items[0].style.opacity) > Number(items[20].style.opacity) + 0.05,
    `错峰应让前排先于后排淡入，item0=${items[0].style.opacity} item20=${items[20].style.opacity}`);

  // 中途换一批新节点重入：旧批内联样式立即清干净
  const nextItems = Array.from({ length: 12 }, () => makeStyleEl());
  ANIM.armList();
  ANIM.listIn({ querySelectorAll: () => nextItems }, '.librow');
  for (const it of nextItems) {
    const op = Number(it.style.opacity);
    assert.ok(op >= 0.6 && op < 1, `listIn 重入批次起始透明度应 ≥0.6，实际 ${op}`);
  }
  for (const it of items) {
    assert.equal(it.style.opacity, '', '重入后旧批 opacity 不得残留');
    assert.equal(it.style.transform, '', '重入后旧批 transform 不得残留');
  }
  for (let f = 0; f < 40; f++) {
    pump(1);
    for (const it of nextItems) {
      if (it.style.opacity !== '') {
        assert.ok(Number(it.style.opacity) >= 0.6, `listIn 补间中透明度不得低于 0.6，实际 ${it.style.opacity}`);
      }
      if (it.style.transform) {
        const y = tyOf(it.style.transform);
        assert.ok(y !== null && y >= -0.001 && y <= 12.01, `listIn 位移应在 [0,12] 内，实际 ${y}`);
      }
    }
  }
  for (const it of nextItems) {
    assert.equal(it.style.opacity, '');
    assert.equal(it.style.transform, '');
    assert.equal(it.style.willChange, '');
  }
});

test('viewSwap：≥0.82 高谷值单次换内容 + 收放轨迹 + 结束清空内联样式', () => {
  const { ANIM, pump } = buildAnimSandbox();
  const box = makeStyleEl();
  let calls = 0;
  let opAtSwap = null;
  ANIM.viewSwap(box, () => { calls++; opAtSwap = box.style.opacity; });
  pump(50);
  assert.equal(calls, 1, 'viewSwap 应恰好调用一次 swap');
  assert.ok(Number(opAtSwap) >= 0.82 && Number(opAtSwap) <= 0.86,
    `swap 必须发生在 ~0.84 高谷值帧（不露近白画布），实际 ${opAtSwap}`);
  const minOp = Math.min(...box.opWrites);
  assert.ok(minOp >= 0.82 && minOp <= 0.86, `谷值不得低于 0.82 防闪白，实际 ${minOp}`);
  assert.ok(box.tfWrites.some((t) => /scale\(0\.98[6-9]/.test(t)), 'viewSwap 应有可感知的收放过程');
  assert.equal(box.style.opacity, '');
  assert.equal(box.style.transform, '');
  assert.equal(box.style.willChange, '');
});

function buildTabMain(ctx, hasBg) {
  const mainCls = makeClassList();
  const sections = [makeStyleEl(['active']), makeStyleEl(), makeStyleEl()];
  const ids = ['tab-lib', 'tab-anime', 'tab-set'];
  sections.forEach((s, i) => { s.id = ids[i]; });
  const main = {
    style: {},
    scrollTop: 100,
    classList: mainCls,
    getBoundingClientRect: () => ({ left: 80, top: 50, width: 1000, height: 800 }),
  };
  for (const s of sections) {
    s.parentNode = main;
    s.getBoundingClientRect = () => ({ left: 80, top: 50 - main.scrollTop, width: 1000, height: 600 });
  }
  main.querySelectorAll = (sel) => (sel === 'section' ? sections : []);
  ctx.document.querySelector = (sel) => (sel === 'main' ? main : null);
  return { main, sections, mainCls };
}

test('switchTab 壁纸模式：旧页同帧让位零覆盖层、新页 opacity 零写入只做方向滑入、连点不空白不串台、不建壁纸替身', () => {
  const { ANIM, pump, events, ctx } = buildAnimSandbox({ hasBg: true });
  const { main, sections, mainCls } = buildTabMain(ctx, true);
  const [sLib, sAni, sSet] = sections;

  assert.equal(ANIM.switchTab(sAni, { dir: 1, scrollTop: 0 }), true);
  assert.equal(mainCls.contains('anim-host'), false, '壁纸切页不得再挂 anim-host 覆盖宿主态');
  assert.equal(sAni.classList.contains('active'), true, '壁纸新页应进流 active');
  assert.equal(sLib.classList.contains('active'), false, '旧页必须同帧摘 active 让位（不得叠在新页上方）');
  assert.equal(sLib.classList.contains('anim-out'), false, '旧页不得挂 anim-out 覆盖层');
  assert.equal(sLib.style.position, '', '旧页不得冻结为 absolute 覆盖层');
  assert.equal(sLib.style.zIndex, '', '旧页不得写 zIndex 覆盖层');
  assert.equal(sLib.style.transform, '', '旧页让位后不得保留位移内联样式');
  assert.equal(sAni.style.transform, 'translateX(40px)', 'dir=1 新页从 +40px 方向起点滑入');
  assert.equal(sAni.style.opacity, '', '壁纸模式新页起始不得写 opacity');

  const xs = [];
  for (let f = 0; f < 40 && sAni.style.transform !== ''; f++) {
    pump(1);
    assert.equal(sAni.style.opacity, '', `壁纸模式新页任何一帧都不得写 opacity（玻璃亮度保护），第 ${f} 帧写了 ${sAni.style.opacity}`);
    assert.equal(sLib.style.opacity, '', `旧页让位不得写 opacity，第 ${f} 帧写了 ${sLib.style.opacity}`);
    assert.equal(sLib.classList.contains('active'), false, `旧页全程不得重新 active，第 ${f} 帧`);
    assert.equal(sLib.classList.contains('anim-out'), false, `旧页全程不得成为 anim-out 覆盖层，第 ${f} 帧`);
    assert.equal(sLib.style.position, '', `旧页全程不得写 position 覆盖层，第 ${f} 帧`);
    assert.equal(sLib.style.zIndex, '', `旧页全程不得写 zIndex 覆盖层，第 ${f} 帧`);
    const x = txOf(sAni.style.transform);
    if (x !== null) xs.push(x);
  }
  assert.ok(xs.length >= 8, `新页应有足够多帧滑入，实际 ${xs.length}`);
  assert.equal(sAni.opWrites.length, 0, '壁纸切页新页 opacity 零写入');
  assert.equal(sLib.opWrites.length, 0, '壁纸切页旧页 opacity 零写入');
  assert.equal(sLib.tfWrites.length, 0, '壁纸切页旧页不得做覆盖层位移动画');
  assert.ok(xs[0] >= 35 && xs[0] <= 40.01, `dir=1 新页应从右侧 +40px 附近滑入，实际 ${xs[0]}`);
  for (let i = 0; i < xs.length; i++) {
    assert.ok(xs[i] >= -0.001, `新页位移不得越过终点超调，第 ${i} 帧 ${xs[i]}`);
    if (i > 0) assert.ok(xs[i] <= xs[i - 1] + 0.01, '新页位移应单调收拢');
  }
  assert.equal(sLib.classList.contains('active'), false, '收尾后旧页必须保持非 active');
  assert.equal(sAni.classList.contains('active'), true, '收尾后新页保持 active');
  assert.equal(mainCls.contains('anim-host'), false);
  for (const s of sections) {
    assert.equal(s.style.opacity, '', '收尾后所有 section opacity 必须清空');
    assert.equal(s.style.transform, '', '收尾后所有 section transform 必须清空');
    assert.equal(s.style.willChange, '', '收尾后所有 section willChange 必须清空');
    assert.equal(s.style.position, '', '收尾后所有 section position 必须清空');
    assert.equal(s.style.zIndex, '', '收尾后所有 section zIndex 必须清空');
    assert.equal(s.classList.contains('anim-out'), false, '收尾后所有 section 不得残留 anim-out');
  }
  assert.equal(events.filter((t) => t === 'anim:tab').length, 1, '完成一次切页只派发一次 anim:tab');

  // 反向切换：dir=-1 新页从左侧负向滑入，旧页同样同帧让位
  ANIM.switchTab(sLib, { dir: -1, scrollTop: 0 });
  assert.ok(txOf(sLib.style.transform) < -30, `dir=-1 应从左侧负向滑入，实际 ${sLib.style.transform}`);
  assert.equal(sAni.classList.contains('active'), false, '反向切换旧页同样同帧让位');
  assert.equal(sAni.style.position, '', '反向切换旧页不得保留覆盖层定位');
  pump(40);
  assert.equal(sLib.classList.contains('active'), true);

  // 极限连点 A → B → C → A（中途只泵 3 帧）
  ANIM.switchTab(sAni, { dir: 1, scrollTop: 0 }); pump(3);
  ANIM.switchTab(sSet, { dir: 1, scrollTop: 0 }); pump(3);
  ANIM.switchTab(sLib, { dir: -1, scrollTop: 0 }); pump(40);

  const active = sections.filter((s) => s.classList.contains('active'));
  assert.deepEqual(active.map((s) => s.id), ['tab-lib'], '连点后必须恰好停在最后点击的页，绝不空白或双页');
  assert.equal(mainCls.contains('anim-host'), false);
  for (const s of sections) {
    assert.equal(s.style.opacity, '');
    assert.equal(s.style.transform, '');
    assert.equal(s.style.transition, '');
    assert.equal(s.style.willChange, '');
    assert.equal(s.style.position, '');
    assert.equal(s.style.zIndex, '');
    assert.equal(s.classList.contains('anim-out'), false);
  }
});

test('switchTab 无壁纸模式：纯方向位移、零 opacity 写入且新旧页零重叠可见', () => {
  for (const dir of [1, -1]) {
    const { ANIM, pump, ctx } = buildAnimSandbox({ hasBg: false });
    const { main, sections } = buildTabMain(ctx, false);
    const [s1, s2] = sections;
    main.scrollTop = 0;
    assert.equal(ANIM.switchTab(s2, { dir, scrollTop: 0 }), true);
    const startX = txOf(s2.style.transform);
    assert.ok(startX !== null && (dir === 1 ? startX > 20 : startX < -20), `dir=${dir} 起点位移方向不符：${s2.style.transform}`);
    assert.equal(s2.style.opacity, '', '无壁纸新页起始不得写 opacity');
    const xs = [];
    let overlap = 0;
    for (let f = 0; f < 30; f++) {
      pump(1);
      const o1 = s1.classList.contains('active') ? Number(s1.style.opacity || 1) : 0;
      const o2 = s2.classList.contains('active') ? Number(s2.style.opacity || 1) : 0;
      if (o1 > 0.01 && o2 > 0.01) overlap++;
      assert.equal(s2.style.opacity, '', `无壁纸新页任何一帧不得写 opacity，第 ${f} 帧`);
      const x = txOf(s2.style.transform);
      if (x !== null) xs.push(x);
    }
    assert.equal(overlap, 0, '无壁纸切页全程不得两页同时可见重叠');
    assert.ok(xs.length >= 4, `无壁纸滑入应跑多帧，实际 ${xs.length}`);
    for (let i = 0; i < xs.length; i++) {
      if (dir === 1) assert.ok(xs[i] >= -0.001 && (i === 0 || xs[i] <= xs[i - 1] + 0.01), `dir=1 位移应单调收拢不超调，第 ${i} 帧 ${xs[i]}`);
      else assert.ok(xs[i] <= 0.001 && (i === 0 || xs[i] >= xs[i - 1] - 0.01), `dir=-1 位移应单调收拢不超调，第 ${i} 帧 ${xs[i]}`);
    }
    assert.equal(s2.opWrites.length, 0, '无壁纸切页全程 opacity 零写入');
    assert.equal(s1.classList.contains('active'), false);
    assert.equal(s2.classList.contains('active'), true);
    assert.equal(s2.style.opacity, '');
    assert.equal(s2.style.transform, '');
  }
});

test('prefers-reduced-motion 下 switchTab 瞬时落位不残留内联样式', () => {
  const { ANIM, pump, ctx } = buildAnimSandbox({ reduced: true, hasBg: true });
  const { main, sections, mainCls } = buildTabMain(ctx, true);
  assert.equal(ANIM.switchTab(sections[1], { dir: 1, scrollTop: 50 }), true);
  pump(5);
  assert.equal(sections[1].classList.contains('active'), true);
  assert.equal(sections[0].classList.contains('active'), false);
  assert.equal(mainCls.contains('anim-host'), false);
  assert.equal(main.scrollTop, 50);
  for (const s of sections) {
    assert.equal(s.style.opacity, '');
    assert.equal(s.style.transform, '');
    assert.equal(s.style.position, '');
    assert.equal(s.style.zIndex, '');
    assert.equal(s.classList.contains('anim-out'), false);
  }

  // instant 选项与 reduced 同路：有壁纸也立即落位，不建覆盖层、不写位移/透明度
  const inst = buildAnimSandbox({ hasBg: true });
  const im = buildTabMain(inst.ctx, true);
  assert.equal(inst.ANIM.switchTab(im.sections[1], { dir: 1, instant: true, scrollTop: 0 }), true);
  assert.equal(im.sections[0].classList.contains('active'), false, 'instant 旧页立即让位');
  assert.equal(im.sections[1].classList.contains('active'), true, 'instant 新页立即 active');
  assert.equal(im.mainCls.contains('anim-host'), false, 'instant 不得挂 anim-host');
  for (const s of im.sections) {
    assert.equal(s.style.opacity, '');
    assert.equal(s.style.transform, '');
    assert.equal(s.style.position, '');
    assert.equal(s.classList.contains('anim-out'), false);
  }
});

test('顶栏 .railtabs-ind：跑真 topbar.js，首帧无过渡落位、切页滑动、离开文字页签隐藏', () => {
  const winListeners = {};
  const rafQ = [];
  function fakeEl(tag) {
    return {
      tagName: (tag || 'div').toUpperCase(),
      style: { transition: '' },
      className: '',
      attrs: {},
      children: [],
      offsetWidth: 0,
      offsetLeft: 0,
      firstChild: null,
      classList: makeClassList(),
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      addEventListener() {},
      insertBefore(node) { this.children.unshift(node); this.firstChild = this.children[0] || null; return node; },
    };
  }

  const tabDefs = [
    { tab: 'lib', left: 0, width: 52, active: true },
    { tab: 'anime', left: 54, width: 52, active: false },
    { tab: 'look', left: 108, width: 52, active: false },
  ];
  const buttons = tabDefs.map((d) => {
    const b = fakeEl('button');
    b.offsetLeft = d.left;
    b.offsetWidth = d.width;
    b.dataset = { tab: d.tab };
    if (d.active) b.classList.add('active');
    return b;
  });

  const nav = fakeEl('nav');
  nav.classList.add('railtabs');
  nav.offsetWidth = 164;
  nav.firstChild = buttons[0];
  nav.querySelector = (sel) => {
    if (sel === '.railtabs-ind') return nav.children.find((c) => c.className === 'railtabs-ind') || null;
    if (sel === 'button.active') return buttons.find((b) => b.classList.contains('active')) || null;
    return null;
  };

  const rail = fakeEl('aside');
  const main = fakeEl('main');
  main.scrollTop = 0;
  const body = fakeEl('body');
  body.dataset = { tab: 'lib' };

  const doc = {
    readyState: 'complete',
    body,
    documentElement: fakeEl('html'),
    getElementById: (id) => (id === 'topNavMain' ? nav : null),
    querySelector: (sel) => (sel === '.rail' ? rail : (sel === 'main' ? main : null)),
    querySelectorAll: () => [],
    createElement: (tag) => fakeEl(tag),
    addEventListener() {},
  };
  const win = {
    addEventListener: (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    matchMedia: () => ({ matches: false }),
  };

  const ctx = {
    window: win,
    document: doc,
    requestAnimationFrame: win.requestAnimationFrame,
    setTimeout: () => 1,
    clearTimeout: () => {},
    Math,
  };
  vm.createContext(ctx);
  vm.runInContext(topbarJs, ctx, { filename: 'topbar.js' });

  const ind = nav.children.find((c) => c.className === 'railtabs-ind');
  assert.ok(ind, 'topbar.js 应在 .railtabs 内插入 .railtabs-ind 指示节点');
  assert.equal(ind.attrs['aria-hidden'], 'true', '指示节点对无障碍树隐藏');
  assert.equal(nav.classList.contains('has-ind'), true, '挂载后应标 has-ind 关掉静态 ::after 下划线');
  assert.equal(ind.style.transform, 'translateX(6px)', `首帧应与原 left:6px 对齐，实际 ${ind.style.transform}`);
  assert.equal(ind.style.width, '40px', `首帧宽度应为 offsetWidth-12 = 40px，实际 ${ind.style.width}`);
  assert.equal(ind.style.opacity, '1');
  assert.equal(ind.style.transition, '', '首帧写完位置后必须恢复 transition 供后续滑动使用');

  // 切到「外观」（offsetLeft=108）：经真实 mh:tabchange 事件触发滑动
  buttons.forEach((b, i) => b.classList.toggle('active', i === 2));
  body.dataset.tab = 'look';
  (winListeners['mh:tabchange'] || []).forEach((fn) => fn({ type: 'mh:tabchange' }));
  assert.equal(ind.style.transform, 'translateX(6px)', '指示条更新应在 rAF 合并执行，不在事件里抢写');
  while (rafQ.length) rafQ.splice(0).forEach((cb) => cb(16));
  assert.equal(ind.style.transform, 'translateX(114px)', `切到外观后指示条应滑到 108+6=114，实际 ${ind.style.transform}`);
  assert.equal(ind.style.opacity, '1');

  // 切到设置（顶栏图标，不在 .railtabs 内 → 无 active 文字按钮）：指示条淡出
  buttons.forEach((b) => b.classList.remove('active'));
  body.dataset.tab = 'set';
  (winListeners['mh:tabchange'] || []).forEach((fn) => fn({ type: 'mh:tabchange' }));
  while (rafQ.length) rafQ.splice(0).forEach((cb) => cb(32));
  assert.equal(ind.style.opacity, '0', '离开文字页签时滑动下划线应收起');
});

function translatePair(transform) {
  const m = /translate\((-?[\d.]+)px,(-?[\d.]+)px\)/.exec(transform || '');
  return m ? [Number(m[1]), Number(m[2])] : null;
}

test('FLIP flipMove：从差值纯位移单调无超调归位，存活项 opacity 零写入并清空内联样式', () => {
  const { ANIM, pump } = buildAnimSandbox();
  const el = makeStyleEl();
  ANIM.flipMove([{ el, dx: 120, dy: -60 }], { ms: 280 });
  const p0 = translatePair(el.style.transform);
  assert.ok(p0 && Math.abs(p0[0] - 120) < 0.01 && Math.abs(p0[1] + 60) < 0.01, `初始应落在旧位差值 (120,-60)，实际 ${el.style.transform}`);

  const xs = [];
  for (let f = 0; f < 40 && el.style.transform !== ''; f++) {
    pump(1);
    const p = translatePair(el.style.transform);
    if (p) xs.push(p[0]);
    assert.equal(el.style.opacity, '', 'FLIP 飞行不得写 opacity（保护壁纸玻璃亮度）');
  }
  assert.ok(xs.length >= 5, `flipMove 应有足够多帧补间，实际 ${xs.length}`);
  for (let i = 0; i < xs.length; i++) {
    assert.ok(xs[i] >= -0.001, `easeOutQuint 不得越过终点超调成负位移，第 ${i} 帧 ${xs[i]}`);
    if (i > 0) assert.ok(xs[i] <= xs[i - 1] + 1e-6, `位移应向 0 单调收拢，第 ${i} 帧 ${xs[i]} > ${xs[i - 1]}`);
  }
  assert.equal(el.style.transform, '', '结束后必须清空 transform');
  assert.equal(el.style.willChange, '', '结束后必须清空 willChange');

  const rm = buildAnimSandbox({ reduced: true });
  const rel = makeStyleEl();
  rm.ANIM.flipMove([{ el: rel, dx: 120, dy: 40 }]);
  rm.pump(5);
  assert.equal(rel.style.transform, '');
  assert.equal(rel.style.opacity, '');
});

test('FLIP flipChildren：只给位置变化的存活项飞行，新卡轻淡入，reduced-motion 只重排不动画', () => {
  const { ANIM, pump } = buildAnimSandbox();
  function card(id) {
    const el = makeStyleEl();
    el.nodeType = 1;
    el.attrs = { 'data-id': id };
    el.getAttribute = (k) => (k in el.attrs ? el.attrs[k] : null);
    el.getBoundingClientRect = () => {
      const idx = host.children.indexOf(el);
      return { left: idx * 200, top: 0, width: 180, height: 240 };
    };
    return el;
  }
  const a = card('a'), b = card('b'), c = card('c');
  const host = { children: [a, b, c], querySelectorAll: () => host.children };
  const d = card('d');

  ANIM.flipChildren(host, () => {
    host.children = [c, a, d, b];
  }, { ms: 280, enterMax: 36 });

  const pa = translatePair(a.style.transform);
  const pc = translatePair(c.style.transform);
  assert.ok(pa && pa[0] === -200, `a 从第0位到第1位，补偿位移应为 -200px，实际 ${a.style.transform}`);
  assert.ok(pc && pc[0] === 400, `c 从第2位到第0位，补偿位移应为 +400px，实际 ${c.style.transform}`);
  assert.equal(a.style.opacity, '', '存活飞行卡不得改 opacity');
  assert.equal(d.style.opacity !== '' || d.style.transform !== '', true, '新出现的 d 卡应跑轻浮入');

  pump(40);
  for (const el of [a, b, c, d]) {
    assert.equal(el.style.transform, '', '落位后所有卡 transform 必须清空');
    assert.equal(el.style.opacity, '', '落位后所有卡 opacity 必须清空');
    assert.equal(el.style.willChange, '', '落位后 willChange 必须清空');
  }

  const rm = buildAnimSandbox({ reduced: true });
  let ranMutate = false;
  const host2 = { children: [makeStyleEl(), makeStyleEl()], querySelectorAll: () => host2.children };
  host2.children.forEach((e, i) => {
    e.nodeType = 1;
    e.getAttribute = () => String(i);
    e.getBoundingClientRect = () => ({ left: i * 100, top: 0 });
  });
  rm.ANIM.flipChildren(host2, () => {
    ranMutate = true;
    host2.children.reverse();
  });
  assert.equal(ranMutate, true, 'reduced-motion 也必须执行真实 DOM 重排');
  for (const e of host2.children) assert.equal(e.style.transform, '', 'reduced-motion 不得写 transform');
});

/* ---------------- 数字微滚动 / 按钮加载与复制反馈 / 菜单原点（真函数 + 可控时钟） ---------------- */
function buildWidgetSandbox({ reduced = false } = {}) {
  let now = 0, seq = 1;
  const timers = new Map();
  function setTimer(fn, ms) {
    const id = seq++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn });
    return id;
  }
  function clearTimer(id) { timers.delete(id); }
  function advance(ms) {
    const target = now + ms;
    for (let guard = 0; guard < 5000; guard++) {
      let bestId = 0, best = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!best || t.at < best.at || (t.at === best.at && id < bestId))) {
          best = t; bestId = id;
        }
      }
      if (!best) break;
      timers.delete(bestId);
      now = best.at;
      best.fn();
    }
    now = target;
  }

  function makeNode(tag) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      nodeType: 1,
      childNodes: [],
      parentNode: null,
      attrs: {},
      style: {},
      classList: null,
      _cls: new Set(),
      _text: '',
    };
    el.classList = {
      add: (...cs) => cs.forEach((c) => { if (c) el._cls.add(c); }),
      remove: (...cs) => cs.forEach((c) => el._cls.delete(c)),
      contains: (c) => el._cls.has(c),
      toggle: (c, f) => {
        const on = f === undefined ? !el._cls.has(c) : !!f;
        if (on) el._cls.add(c); else el._cls.delete(c);
        return on;
      },
    };
    Object.defineProperty(el, 'className', {
      get() { return Array.from(el._cls).join(' '); },
      set(v) {
        el._cls.clear();
        String(v || '').split(/\s+/).forEach((c) => { if (c) el._cls.add(c); });
      },
    });
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html || ''; },
      set(v) { el._html = String(v); },
    });
    Object.defineProperty(el, 'firstChild', { get() { return el.childNodes[0] || null; } });
    Object.defineProperty(el, 'textContent', {
      get() {
        if (el.childNodes.length) {
          return el.childNodes.map((c) => (c.nodeType === 3 ? c.data : c.textContent)).join('');
        }
        return el._text || '';
      },
      set(v) {
        el.childNodes.slice().forEach((c) => { c.parentNode = null; });
        el.childNodes = [];
        el._html = '';
        el._text = String(v == null ? '' : v);
        if (el._text) {
          const tn = { nodeType: 3, data: el._text, parentNode: el };
          el.childNodes.push(tn);
        }
      },
    });
    el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
    el.getAttribute = (k) => (k in el.attrs ? el.attrs[k] : null);
    el.removeAttribute = (k) => { delete el.attrs[k]; };
    el.appendChild = (node) => {
      if (node.nodeType === 11) {
        el.childNodes.slice.call ? null : null;
        const kids = node.childNodes.slice();
        node.childNodes = [];
        kids.forEach((k) => el.appendChild(k));
        return node;
      }
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = el;
      el._text = '';
      el.childNodes.push(node);
      return node;
    };
    el.insertBefore = (node, ref) => {
      if (!ref) return el.appendChild(node);
      if (node.parentNode) node.parentNode.removeChild(node);
      const idx = el.childNodes.indexOf(ref);
      node.parentNode = el;
      if (idx < 0) el.childNodes.push(node); else el.childNodes.splice(idx, 0, node);
      return node;
    };
    el.removeChild = (node) => {
      const idx = el.childNodes.indexOf(node);
      if (idx >= 0) el.childNodes.splice(idx, 1);
      node.parentNode = null;
      return node;
    };
    el.getBoundingClientRect = () => el._rect || { left: 100, top: 50, width: 120, height: 32, right: 220, bottom: 82 };
    return el;
  }

  const document = {
    readyState: 'loading',
    createElement: (tag) => makeNode(tag),
    createTextNode: (txt) => ({ nodeType: 3, data: String(txt), parentNode: null }),
    createDocumentFragment: () => {
      const f = makeNode('#fragment');
      f.nodeType = 11;
      return f;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: () => {},
    body: makeNode('body'),
  };
  const ctx = {
    window: {
      matchMedia: () => ({ matches: reduced }),
      getComputedStyle: () => ({ position: 'static' }),
      addEventListener: () => {},
      dispatchEvent: () => true,
    },
    document,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    MutationObserver: undefined,
    Promise,
    Number,
    Math,
    isFinite,
    isNaN,
    String,
    Array,
    Object,
    Event: function (type) { this.type = type; },
  };
  ctx.window.ANIM = undefined;
  vm.createContext(ctx);
  vm.runInContext(animJs, ctx, { filename: 'anim.js' });
  return { ANIM: ctx.window.ANIM, document, advance, setTimer, makeNode };
}

test('numRoll：首帧直接落字不播，增大时只滚变化位且向上，减小向下，结束后 textContent 纯净', () => {
  const { ANIM, advance } = buildWidgetSandbox();
  const el = ANIM && (function () { return null; })();
  void el;
  const sb = buildWidgetSandbox();
  const n = sb.document.createElement('span');
  sb.ANIM.numRoll(n, 1208);
  assert.equal(n.textContent, '1208', '首次渲染必须直接落字');
  assert.equal(n.childNodes.filter((c) => c.nodeType === 1).length, 0, '首次渲染不应包滚动节点');

  sb.ANIM.numRoll(n, 1209);
  const wraps = n.childNodes.filter((c) => c.nodeType === 1);
  assert.equal(wraps.length, 1, `1208→1209 只有个位 8→9 变化，包装数=${wraps.length}`);
  assert.equal(wraps[0].classList.contains('mh-num-dn'), false, '增大必须向上滚');
  assert.equal(n.getAttribute('aria-label'), '1209');

  sb.advance(250);
  assert.equal(n.textContent, '1209', '动画收尾清掉旧位后 textContent 必须等于新值');

  sb.ANIM.numRoll(n, 1009);
  const wraps2 = n.childNodes.filter((c) => c.nodeType === 1);
  assert.equal(wraps2.length, 1, '1209→1009 只有百位 2→0 变化');
  assert.equal(wraps2[0].classList.contains('mh-num-dn'), true, '减小必须带 mh-num-dn 向下滚');
  sb.advance(250);
  assert.equal(n.textContent, '1009');

  const rm = buildWidgetSandbox({ reduced: true });
  const rn = rm.document.createElement('span');
  rm.ANIM.numRoll(rn, 50);
  rm.ANIM.numRoll(rn, 88);
  assert.equal(rn.textContent, '88');
  assert.equal(rn.childNodes.filter((c) => c.nodeType === 1).length, 0, 'reduced-motion 不生成滚动节点');
});

test('buttonLoading：快任务 pending 直达成不闪 spinner；慢任务最短 spin 后亮勾再自动回 idle 解锁宽度', () => {
  const sb = buildWidgetSandbox();
  const btn = sb.document.createElement('button');
  btn.appendChild(sb.document.createTextNode('刷新书库'));
  btn._rect = { left: 0, top: 0, width: 96.4, height: 32 };
  btn.style.minWidth = '40px';

  // 快任务：loading 后 50ms 就 done（spinDelay 默认 200ms）——不进入 spin 闪圈
  sb.ANIM.buttonLoading(btn, 'loading');
  assert.equal(btn.getAttribute('data-mh-phase'), 'pending');
  assert.equal(btn.getAttribute('aria-busy'), 'true');
  assert.equal(btn.style.minWidth, '97px', '进入 loading 必须锁住当前宽度防跳动');
  sb.advance(50);
  sb.ANIM.buttonLoading(btn, 'done');
  assert.equal(btn.getAttribute('data-mh-phase'), 'done', 'pending 阶段完成应直接亮勾不闪 spinner');
  assert.equal(btn.getAttribute('data-mh-state'), 'done');
  assert.equal(btn.getAttribute('aria-busy'), null);
  sb.advance(800);
  assert.equal(btn.getAttribute('data-mh-state'), 'idle', 'done 停留后必须自动回 idle');
  assert.equal(btn.style.minWidth, '40px', '回 idle 必须恢复原内联 minWidth');

  // 慢任务：超过 spinDelay 进入 spin，50ms 后完成也要等满最短 spin 才亮勾
  sb.ANIM.buttonLoading(btn, 'loading');
  sb.advance(200);
  assert.equal(btn.getAttribute('data-mh-phase'), 'spin', '超过延迟阈值必须进入 spin');
  sb.advance(50);
  sb.ANIM.buttonLoading(btn, 'done');
  assert.equal(btn.getAttribute('data-mh-phase'), 'spin', '最短 spin 未满前不得提前亮勾');
  sb.advance(400);
  assert.equal(btn.getAttribute('data-mh-phase'), 'done', '最短 spin 满后必须切到 done');

  // 连点串台防护：done 后立刻重新 loading，旧 doneHold 定时器不得把新 loading 打断
  sb.ANIM.buttonLoading(btn, 'loading');
  sb.advance(800);
  assert.equal(btn.getAttribute('data-mh-phase'), 'spin', '重入 loading 后旧定时器不得覆盖新状态');
});

test('copyFeedback：成功原位亮勾 1400ms 自恢复且不改文案结构；ok=false 不动按钮返回 false', () => {
  const sb = buildWidgetSandbox();
  const btn = sb.document.createElement('button');
  btn.appendChild(sb.document.createTextNode('复制路径'));
  assert.equal(sb.ANIM.copyFeedback(btn, true), true);
  assert.equal(btn.classList.contains('mh-cp-on'), true);
  assert.equal(btn.getAttribute('data-copied'), 'true');
  assert.equal(btn.classList.contains('mh-cp-b'), true);
  sb.advance(1450);
  assert.equal(btn.classList.contains('mh-cp-on'), false);
  assert.equal(btn.getAttribute('data-copied'), null);
  assert.equal(btn.textContent, '复制路径', '原位反馈恢复后原按钮文字必须原样保留');

  assert.equal(sb.ANIM.copyFeedback(btn, false), false);
  assert.equal(btn.classList.contains('mh-cp-on'), false);
});

test('tabPageIn：壁纸模式只动 transform 零 opacity 写入，无壁纸纯方向位移零 opacity 写入，skipOut 不叠旧页，reduced 瞬时清空', () => {
  // 1) 壁纸模式：opacity 零写入 + 方向位移单调收拢 + 结束清空内联样式
  const bg = buildAnimSandbox({ hasBg: true });
  const box = makeStyleEl();
  assert.equal(bg.ANIM.tabPageIn(box, { dir: 1 }), true);
  assert.equal(txOf(box.style.transform), 40, '壁纸模式 dir=1 起点应为 +40px');
  for (let f = 0; f < 40 && box.style.transform !== ''; f++) {
    bg.pump(1);
    assert.equal(box.style.opacity, '', '壁纸模式 tabPageIn 绝不得写 opacity');
  }
  assert.equal(box.style.transform, '');
  assert.equal(box.style.willChange, '');

  // 反向滑入
  assert.equal(bg.ANIM.tabPageIn(box, { dir: -1 }), true);
  assert.equal(txOf(box.style.transform), -40, '壁纸模式 dir=-1 起点应为 -40px');
  bg.pump(40);
  assert.equal(box.style.transform, '');

  // 2) 无壁纸模式：同样只做 34px 方向位移滑入、opacity 零写入（消除透底白光）
  const plain = buildAnimSandbox({ hasBg: false });
  const pbox = makeStyleEl();
  assert.equal(plain.ANIM.tabPageIn(pbox, { dir: 1 }), true);
  assert.equal(txOf(pbox.style.transform), 34, '无壁纸模式 dir=1 起点应为 +34px');
  assert.equal(pbox.style.opacity, '', '无壁纸模式起始不得写 opacity');
  const plainXs = [];
  for (let f = 0; f < 40 && pbox.style.transform !== ''; f++) {
    plain.pump(1);
    assert.equal(pbox.style.opacity, '', `无壁纸 tabPageIn 不得 opacity 淡入，第 ${f} 帧`);
    const x = txOf(pbox.style.transform);
    if (x !== null) plainXs.push(x);
  }
  assert.ok(plainXs.length >= 4, `无壁纸模式仍保留多帧方向滑入，实际 ${plainXs.length}`);
  for (let i = 1; i < plainXs.length; i++) {
    assert.ok(plainXs[i] <= plainXs[i - 1] + 0.01, `无壁纸位移应单调收拢，第 ${i} 帧 ${plainXs[i]}`);
  }
  assert.equal(pbox.opWrites.length, 0, '无壁纸 tabPageIn 全程 opacity 零写入');
  assert.equal(pbox.style.opacity, '');
  assert.equal(pbox.style.transform, '');

  // 3) switchTab skipOut：旧页同帧让位、无 anim-out/anim-host，仅新页滑入且不写 opacity
  const { main, sections, mainCls } = buildTabMain(bg.ctx, true);
  const [s1, s2] = sections;
  main.scrollTop = 0;
  assert.equal(bg.ANIM.switchTab(s2, { dir: 1, skipOut: true, scrollTop: 0 }), true);
  assert.equal(mainCls.contains('anim-host'), false, 'skipOut 不应进入旧页覆盖宿主态');
  assert.equal(s1.classList.contains('active'), false, 'skipOut 旧根页应同帧让位');
  assert.equal(s1.classList.contains('anim-out'), false, 'skipOut 旧根页不得挂 anim-out');
  assert.equal(s1.style.position, '');
  assert.equal(s2.style.opacity, '', 'skipOut 壁纸模式新页仍不得写 opacity');
  assert.equal(txOf(s2.style.transform), 40);
  bg.pump(40);
  assert.equal(s2.style.transform, '');

  // 4) reduced-motion：瞬时落位不残留
  const rm = buildAnimSandbox({ reduced: true, hasBg: false });
  const rbox = makeStyleEl();
  assert.equal(rm.ANIM.tabPageIn(rbox, { dir: 1 }), true);
  assert.equal(rbox.style.opacity, '');
  assert.equal(rbox.style.transform, '');
});

test('菜单原点：menuIn 在微任务里按锚点算 transform-origin 并 clamp 进菜单矩形，无锚点回退居中顶边', async () => {
  const sb = buildWidgetSandbox();
  const m = sb.document.createElement('div');
  m._rect = { left: 200, top: 300, width: 220, height: 260 };
  sb.ANIM.menuIn(m);
  m.style.left = '190px'; // 模拟调用方 showMenu 之后才写 left/top
  m._rect.left = 190;
  m.__menuAnchor = { x: 210, y: 320 };
  assert.equal(m.style.transformOrigin || '', '', '首帧同步阶段不得抢写未定位的原点');
  await Promise.resolve();
  assert.equal(m.style.transformOrigin, '20px 20px', '原点必须落在光标相对菜单的位置 (210-190=20, 320-300=20)');

  // 锚点超出菜单左边界 → clamp 到 0
  const m2 = sb.document.createElement('div');
  m2._rect = { left: 100, top: 100, width: 200, height: 200 };
  m2.__menuAnchor = { x: 40, y: 90 };
  sb.ANIM.menuIn(m2);
  await Promise.resolve();
  assert.equal(m2.style.transformOrigin, '0px 0px');
});
