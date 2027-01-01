'use strict';

/* 动画卡「封面裁切 + 遮罩圆角 + 勾选态」契约（与漫画卡同源）。

   漫画卡：封面 `<img>` 自己不带圆角，由 `.thumbcell` 的
   `border-radius:22px; corner-shape:squircle; overflow:hidden` 统一裁。
   动画卡曾给 `.anicov` / `img` 写 `border-radius:inherit`，拿到的是 22px **正圆角**
   （`corner-shape` 不继承，外层是 squircle），封面角比外框角少一块；再叠加
   `.thumbcell.sel .tchover{opacity:0}` 把勾选卡的遮罩收掉，上两角就露出底。

   本测试不用源码 `includes`，而是把 `style.css` 的 @import 全量解析成规则表，
   按「选择器匹配 + 优先级 + 文件顺序」真解析每个属性的胜出值。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;

function stripComments(s) { return s.replace(/\/\*[\s\S]*?\*\//g, ''); }

function parseDecls(body) {
  const out = [];
  let depth = 0;
  let cur = '';
  const push = (chunk) => {
    const i = chunk.indexOf(':');
    if (i < 0) return;
    const k = chunk.slice(0, i).trim().toLowerCase();
    const v = chunk.slice(i + 1).trim();
    if (k && v) out.push([k, v.toLowerCase().replace(/\s+/g, '')]);
  };
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ';' && depth === 0) { push(cur); cur = ''; } else cur += ch;
  }
  push(cur);
  return out;
}

function parseCss(text) {
  const rules = [];
  const walk = (src) => {
    let idx = 0;
    for (;;) {
      const open = src.indexOf('{', idx);
      if (open < 0) return;
      const prelude = src.slice(idx, open).trim();
      let depth = 1;
      let j = open + 1;
      for (; j < src.length && depth > 0; j++) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}') depth--;
      }
      const body = src.slice(open + 1, j - 1);
      if (prelude.startsWith('@')) {
        /* @media 里的规则照常参与层叠（桌面端 hover:hover 视为成立） */
        if (/^@(media|supports|layer)/i.test(prelude)) walk(body);
      } else if (prelude) {
        rules.push({ sel: prelude.replace(/\s+/g, ' '), decls: parseDecls(body) });
      }
      idx = j;
    }
  };
  walk(stripComments(text));
  return rules;
}

/* style.css 的 @import 顺序 = 真实层叠顺序 */
const RULES = (() => {
  const entry = stripComments(fs.readFileSync(path.join(WEB, 'style.css'), 'utf8'));
  const files = [...entry.matchAll(/@import\s+"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(files.length > 10, 'style.css @import 列表缺失');
  const all = [];
  let order = 0;
  for (const rel of files) {
    for (const r of parseCss(fs.readFileSync(path.join(WEB, rel), 'utf8'))) all.push({ ...r, order: order++ });
  }
  return all;
})();

const splitSelector = (sel) => sel.replace(/\s*>\s*/g, ' > ').trim().split(/\s+/);

function compoundSpec(c) {
  let spec = 0;
  spec += 100 * (c.match(/#[\w-]+/g) || []).length;
  spec += 10 * (c.match(/\.[\w-]+/g) || []).length;
  spec += 10 * (c.match(/\[[^\]]*\]/g) || []).length;
  spec += 10 * (c.match(/::?[\w-]+/g) || []).length;
  const tag = /^([a-zA-Z][\w-]*)/.exec(c);
  if (tag && tag[1].toLowerCase() !== 'not') spec += 1;
  return spec;
}

const specOf = (sel) => splitSelector(sel).reduce((n, t) => (t === '>' ? n : n + compoundSpec(t)), 0);

function matchCompound(el, c) {
  const bare = c.replace(/:(?:not|has)\([^)]*\)/g, '');
  for (const m of bare.matchAll(/:([\w-]+)/g)) {
    const p = m[1].toLowerCase();
    if (p === 'hover') { if (!el.hover) return false; }
    else if (p === 'focus-within') { if (!el.focusWithin) return false; }
    else if (p === 'active' || p === 'focus' || p === 'focus-visible') return false;
  }
  const tag = /^([a-zA-Z][\w-]*)/.exec(bare);
  if (tag && tag[1].toLowerCase() !== el.tag) return false;
  for (const m of bare.matchAll(/#([\w-]+)/g)) if (el.id !== m[1]) return false;
  for (const m of bare.matchAll(/\.([\w-]+)/g)) {
    if (!el.classes || el.classes.indexOf(m[1]) < 0) return false;
  }
  return true;
}

function matchSelector(sel, chain, idx) {
  /* 伪元素（`::-webkit-scrollbar-thumb` 之类）不参与元素自身的层叠 */
  if (sel.indexOf('::') >= 0) return false;
  const parts = splitSelector(sel);
  if (!matchCompound(chain[idx], parts[parts.length - 1])) return false;
  let i = idx - 1;
  for (let p = parts.length - 2; p >= 0; p--) {
    if (parts[p] === '>') {
      if (i < 0 || !matchCompound(chain[i], parts[p - 1])) return false;
      i--; p--;
      continue;
    }
    let hit = false;
    for (; i >= 0; i--) {
      if (matchCompound(chain[i], parts[p])) { hit = true; i--; break; }
    }
    if (!hit) return false;
  }
  return true;
}

/** 按真实层叠（同优先级后者胜、异优先级高者胜）取胜出值；未声明返回 ''。 */
function declFor(chain, idx, prop) {
  let best = null;
  for (const r of RULES) {
    let spec = -1;
    for (const sel of r.sel.split(',')) {
      const s = sel.trim();
      if (s && matchSelector(s, chain, idx)) spec = Math.max(spec, specOf(s));
    }
    if (spec < 0) continue;
    for (const [k, v] of r.decls) {
      if (k !== prop) continue;
      if (!best || spec > best.spec || (spec === best.spec && r.order >= best.order)) {
        best = { spec, order: r.order, value: v };
      }
    }
  }
  return best ? best.value : '';
}

/** 动画卡的 DOM 链：body > #tab-anime > .thumbgrid > .thumbcell.anicell > … */
function chain(cellCls, leaf) {
  const out = [
    { tag: 'body', classes: [] },
    { tag: 'div', id: 'tab-anime', classes: [] },
    { tag: 'div', classes: ['thumbgrid'] },
    { tag: 'div', classes: cellCls, hover: cellCls.indexOf('hovered') >= 0 },
  ];
  out[3].classes = out[3].classes.filter((c) => c !== 'hovered');
  if (leaf) out.push(leaf);
  return out;
}
const CELL = ['thumbcell', 'anicell'];
const CARD = chain(CELL);
const COVER = chain(CELL, { tag: 'div', classes: ['anicov', 'has-img'] });
const IMG = chain(CELL, { tag: 'div', classes: ['anicov', 'has-img'], });
IMG.push({ tag: 'img', classes: [] });
const MASK = chain(CELL, { tag: 'div', classes: ['tchover'] });
const CHK = chain(CELL, { tag: 'label', classes: ['check', 'chk', 'cellchk'] });

test('卡片外框是唯一的裁切源：22px + squircle + overflow:hidden', () => {
  const i = CARD.length - 1;
  assert.equal(declFor(CARD, i, 'border-radius'), '22px');
  assert.equal(declFor(CARD, i, 'corner-shape'), 'squircle');
  assert.equal(declFor(CARD, i, 'overflow'), 'hidden');
});

test('封面与漫画卡同源：不自带圆角，交给卡片裁（否则正圆角与外层 squircle 错位）', () => {
  assert.equal(declFor(COVER, COVER.length - 1, 'border-radius'), '',
    '.anicov 不得自带 border-radius：应像漫画卡封面一样由 .thumbcell 裁 squircle');
  assert.equal(declFor(COVER, COVER.length - 1, 'corner-shape'), '',
    '.anicov 不得自带 corner-shape');
  assert.equal(declFor(IMG, IMG.length - 1, 'border-radius'), '',
    '.anicov img 不得自带 border-radius');
  /* 封面仍铺满整张卡 */
  assert.equal(declFor(COVER, COVER.length - 1, 'width'), '100%');
  assert.equal(declFor(COVER, COVER.length - 1, 'height'), '100%');
});

test('遮罩与外卡同形：border-radius / corner-shape 双 inherit + inset:0', () => {
  const i = MASK.length - 1;
  assert.equal(declFor(MASK, i, 'border-radius'), 'inherit');
  assert.equal(declFor(MASK, i, 'corner-shape'), 'inherit');
  assert.equal(declFor(MASK, i, 'position'), 'absolute');
  assert.equal(declFor(MASK, i, 'inset'), '0');
});

test('层级：封面 1 < 遮罩 2 < 勾选框 3（数字真比较，不认字符串）', () => {
  const z = (ch, idx) => Number(declFor(ch, idx, 'z-index'));
  const imgZ = z(IMG, IMG.length - 1);
  const maskZ = z(MASK, MASK.length - 1);
  const chkZ = z(CHK, CHK.length - 1);
  for (const [name, v] of [['封面', imgZ], ['遮罩', maskZ], ['勾选框', chkZ]]) {
    assert.ok(Number.isFinite(v) && v > 0, `${name} 缺 z-index`);
  }
  assert.ok(imgZ < maskZ && maskZ < chkZ, `层级不符：${imgZ} < ${maskZ} < ${chkZ}`);
});

test('勾选态与未勾选 hover 行为一致：勾选的卡悬停照样出遮罩', () => {
  const hoverCell = (cls) => {
    const ch = chain(cls.concat(['hovered']));
    ch[3].hover = true;
    ch.push({ tag: 'div', classes: ['tchover'] });
    return ch;
  };
  const plain = hoverCell(CELL);
  const sel = hoverCell(CELL.concat(['sel']));
  assert.equal(declFor(plain, plain.length - 1, 'opacity'), '1', '未勾选 hover 应显示遮罩');
  assert.equal(declFor(sel, sel.length - 1, 'opacity'), '1', '勾选后 hover 仍应显示遮罩');
  assert.equal(declFor(sel, sel.length - 1, 'pointer-events'), 'auto', '勾选后遮罩按钮仍可点');

  const idle = chain(CELL);
  idle.push({ tag: 'div', classes: ['tchover'] });
  assert.equal(declFor(idle, idle.length - 1, 'opacity'), '0', '未悬停时遮罩应隐藏');
});

test('几何：同半径 squircle 比正圆角更贴角点，封面自带正圆角就会在上角漏底', () => {
  const r = 22;
  const roundDiag = Math.SQRT2 * (r - r / Math.SQRT2);      // 正圆角在 45° 方向距角点
  const squircleDiag = Math.SQRT2 * (r - r / Math.pow(2, 1 / 4)); // 超椭圆 n=4
  const gap = roundDiag - squircleDiag;
  assert.ok(gap > 2, `差值应肉眼可辨（约 4px），实测 ${gap.toFixed(2)}px`);
  /* 本契约的解法：封面不自带圆角 → 差值由外框裁切吞掉，上两角零露底 */
  assert.equal(declFor(COVER, COVER.length - 1, 'border-radius'), '');
});

test('动画卡 DOM 骨架：.cellchk → .anicov(img) → .tcname → .tchover 三层按钮', () => {
  const sandbox = {
    window: {},
    document: { hidden: false },
    Math, Number, String, Object, Array, JSON,
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    fmtBytes: (n) => Number(n || 0) + ' B',
    mhAnimeCoverSrc: (u) => String(u || ''),
  };
  vm.createContext(sandbox);
  sandbox.window.safeImgUrl = (function () {
    const sb = {}; sb.window = sb; vm.createContext(sb);
    const s = fs.readFileSync(path.join(WEB, 'core.js'), 'utf8');
    vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb);
    return sb.window.safeImgUrl;
  })();
  vm.runInContext(fs.readFileSync(path.join(WEB, 'anime', 'cards.js'), 'utf8'), sandbox);
  const AC = {
    SELSET: {}, body: null, sum: null,
    getOnlineWatch: () => null,
    data: () => ({ seen: {}, series: [] }),
    completionInfo: () => ({ done: false }),
    labelOf: () => '第 1 集',
    view: () => 'grid',
    sort: () => 'recent',
    filter: () => '',
    iconText: (name, label) => '<svg data-i="' + name + '"></svg>' + label,
  };
  const C = sandbox.window.MHANIME_CARDS(AC);
  const html = C.cardOf({
    name: '测试番', dir: 'D:/anime/demo', count: 2, bytes: 1024,
    eps: [{ path: 'D:/anime/demo/01.mkv' }], online: false, score: 8.1,
  });

  const at = (needle) => {
    const i = html.indexOf(needle);
    assert.ok(i >= 0, '缺少 ' + needle);
    return i;
  };
  const order = [
    at('<div class="thumbcell anicell'),
    at('<label class="check chk cellchk"'),
    at('<div class="anicov has-img">'),
    at('<img '),
    at('<div class="tcname"'),
    at('<div class="tchover">'),
  ];
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i - 1] < order[i], '卡片子节点顺序不符（遮罩必须压在封面之上）');
  }
  const acts = [...html.matchAll(/data-aniact="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(acts, ['play', 'detail', 'more'], '遮罩三键应为 立即播放 / 查看 / 更多');
  assert.ok(/class="primary"[^>]*data-aniact="play"/.test(html), '立即播放应为主按钮');
  /* 长标题：网格卡 tcname 带完整书名 title（截断后仍可悬停看全名） */
  assert.match(html, /<div class="tcname" title="测试番">/, '.tcname 应带完整书名 title');
});
