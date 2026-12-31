'use strict';

/* 按压与返回动效行为契约：
   1) 按压态（:active）下按钮/方向键的合成后 transform 与静止态完全一致（居中位移不被顶掉，零缩放零平移），但底色反馈确实切换；
   2) ANIM.floatIn({ lift: 0 }) 逐帧补间全程零纵向位移，结束后清空内联样式。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const cssDir = path.join(__dirname, 'css');

function stripComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '');
}

/* 剥掉 @keyframes 整块；展开普通 @media，去掉 prefers-reduced-motion 分支（测试默认无减少动态偏好）。 */
function preprocessCss(raw) {
  let s = stripComments(raw);
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '@') {
      const brace = s.indexOf('{', i);
      if (brace < 0) break;
      const head = s.slice(i, brace);
      let depth = 1, j = brace + 1;
      while (j < s.length && depth > 0) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}') depth--;
        j++;
      }
      const inner = s.slice(brace + 1, j - 1);
      if (/^@media/.test(head) && !/prefers-reduced-motion/.test(head)) out += inner + '\n';
      i = j;
      continue;
    }
    const nextAt = s.indexOf('@', i);
    if (nextAt < 0) { out += s.slice(i); break; }
    out += s.slice(i, nextAt);
    i = nextAt;
  }
  return out;
}

function loadOrderedRules() {
  const entry = fs.readFileSync(path.join(__dirname, 'style.css'), 'utf8');
  const imports = [...entry.matchAll(/@import\s+["']([^"']+)["']/g)].map((m) => m[1]);
  const rules = [];
  for (const rel of imports) {
    const css = preprocessCss(fs.readFileSync(path.join(__dirname, rel), 'utf8'));
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const sel = m[1].trim();
      if (!sel || sel.startsWith('@')) continue;
      const props = {};
      for (const decl of m[2].split(';')) {
        const colon = decl.indexOf(':');
        if (colon < 0) continue;
        const k = decl.slice(0, colon).trim();
        const v = decl.slice(colon + 1).trim();
        if (k && v && !v.includes('!' + 'important')) props[k] = v;
      }
      for (const single of sel.split(',').map((x) => x.trim()).filter(Boolean)) {
        rules.push({ sel: single, props, order: rules.length });
      }
    }
  }
  return rules;
}

function splitCompound(sel) {
  return sel.match(/(\*|^[a-zA-Z][\w-]*|\.[\w-]+|#[\w-]+|:not\([^)]+\)|:[a-zA-Z-]+)/g) || [];
}

function matchCompound(part, el, active) {
  for (const tok of splitCompound(part)) {
    if (tok === '*') continue;
    if (tok.startsWith('.')) { if (!el.classes.has(tok.slice(1))) return false; continue; }
    if (tok.startsWith('#')) { if (el.id !== tok.slice(1)) return false; continue; }
    if (tok === ':active') { if (!active || el.disabled) return false; continue; }
    if (tok.startsWith(':not(')) {
      const inner = tok.slice(5, -1);
      const fake = { tag: el.tag, id: el.id, classes: el.classes, disabled: el.disabled };
      if (matchCompound(inner, fake, active)) return false;
      continue;
    }
    if (tok.startsWith(':')) return false; /* :hover/:focus/:disabled 等非当前按压态 */
    if (el.tag !== tok.toLowerCase()) return false;
  }
  return true;
}

function tokenizeSelector(sel) {
  const tokens = [];
  let buf = '', depth = 0;
  for (const ch of sel.trim()) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth === 0 && /\s/.test(ch)) {
      if (buf) { tokens.push({ type: 'sel', v: buf }); buf = ''; }
      if (tokens.length && tokens[tokens.length - 1].type === 'sel') tokens.push({ type: 'ws' });
      continue;
    }
    if (depth === 0 && ch === '>') {
      if (buf) { tokens.push({ type: 'sel', v: buf }); buf = ''; }
      while (tokens.length && tokens[tokens.length - 1].type === 'ws') tokens.pop();
      tokens.push({ type: 'child' });
      continue;
    }
    buf += ch;
  }
  if (buf) tokens.push({ type: 'sel', v: buf });
  while (tokens.length && tokens[tokens.length - 1].type === 'ws') tokens.pop();
  const clean = [];
  for (const t of tokens) {
    if (t.type === 'ws' && clean.length && clean[clean.length - 1].type === 'child') continue;
    clean.push(t);
  }
  return clean;
}

function matchesSelector(sel, el, active) {
  if (/::|\[|:is\(|:where\(/.test(sel)) return false;
  const toks = tokenizeSelector(sel);
  if (!toks.length) return false;
  let i = toks.length - 1;
  function matchFrom(tokIdx, node) {
    if (tokIdx < 0) return true;
    const t = toks[tokIdx];
    if (t.type !== 'sel' || !node || !matchCompound(t.v, node, active)) return false;
    const prevIdx = tokIdx - 1;
    if (prevIdx < 0) return true;
    if (toks[prevIdx].type === 'child') {
      return matchFrom(prevIdx - 1, node.parent || null);
    }
    let p = node.parent || null;
    while (p) {
      if (matchFrom(prevIdx - 1, p)) return true;
      p = p.parent || null;
    }
    return false;
  }
  if (toks[i].type !== 'sel') return false;
  return matchFrom(i, el);
}

function specificity(sel) {
  const clean = sel.replace(/:not\(([^)]+)\)/g, '$1');
  const a = (clean.match(/#[\w-]+/g) || []).length;
  const b = (clean.match(/\.[\w-]+|:[a-zA-Z-]+/g) || []).length;
  const c = (clean.replace(/#[\w-]+|\.[\w-]+|:[a-zA-Z-]+(\([^)]*\))?/g, '').match(/[a-zA-Z]+/g) || []).length;
  return [a, b, c];
}

function computeStyle(rules, el, active) {
  const matched = [];
  for (const r of rules) {
    if (matchesSelector(r.sel, el, active)) matched.push({ ...r, spec: specificity(r.sel) });
  }
  matched.sort((x, y) => {
    for (let k = 0; k < 3; k++) if (x.spec[k] !== y.spec[k]) return x.spec[k] - y.spec[k];
    return x.order - y.order;
  });
  const out = {};
  for (const m of matched) Object.assign(out, m.props);
  return out;
}

function makeEl(tag, classes, opts) {
  return Object.assign({ tag, id: '', classes: new Set(classes || []), disabled: false, parent: null }, opts || {});
}

const allRules = loadOrderedRules();

test('按压态 :active 不覆盖按钮/方向键的居中 transform，且给出底色反馈', () => {
  const cases = [
    { name: '顶栏返回键 .railback', el: makeEl('button', ['railback']), baseTransform: 'translateY(-50%)' },
    { name: '阅读器上一页方向键 .rnav', el: makeEl('button', ['rnav'], { id: 'readerPrev' }), baseTransform: 'translateY(-50%)' },
    { name: '阅读器下一页方向键 .rnav', el: makeEl('button', ['rnav'], { id: 'readerNext' }), baseTransform: 'translateY(-50%)' },
    { name: '搜索跳转钮 .afqgo', el: makeEl('button', ['afqgo'], { parent: makeEl('div', ['afqbox'], { parent: makeEl('div', ['anifinder']) }) }), baseTransform: 'translateY(-50%)' },
    { name: '搜索清空钮 .rtclear', el: makeEl('button', ['rtclear'], { parent: makeEl('div', ['rtsearch']) }), baseTransform: 'translateY(-50%)' },
    { name: '播放器控制钮 .pdbtn', el: makeEl('button', ['pdbtn'], { parent: makeEl('div', ['pdock']) }) },
    { name: '普通按钮 button', el: makeEl('button', []) },
    { name: '文件按钮 label.filebtn', el: makeEl('label', ['filebtn']) },
  ];
  for (const c of cases) {
    const rest = computeStyle(allRules, c.el, false);
    const press = computeStyle(allRules, c.el, true);
    const tRest = rest.transform || 'none';
    const tPress = press.transform || 'none';
    if (c.baseTransform) assert.equal(tRest, c.baseTransform, `${c.name} 静止居中位移应为 ${c.baseTransform}`);
    assert.equal(tPress, tRest, `${c.name} 按压态不得改变自身位置/缩放（静止=${tRest}，按压=${tPress}）`);
  }

  for (const c of cases.slice(0, 7)) {
    const rest = computeStyle(allRules, c.el, false);
    const press = computeStyle(allRules, c.el, true);
    assert.notEqual(press.background || press['background-color'], rest.background || rest['background-color'], `${c.name} 按压底色应有反馈`);
  }
});

test('全站 button:active 通用规则不再写 transform', () => {
  const btn = makeEl('button', ['ghost']);
  const rest = computeStyle(allRules, btn, false);
  const press = computeStyle(allRules, btn, true);
  assert.equal(press.transform || 'none', rest.transform || 'none');
});

test('ANIM.floatIn({ lift: 0 }) 逐帧零纵向位移并在收尾清空内联样式', () => {
  const animJs = fs.readFileSync(path.join(__dirname, 'anim.js'), 'utf8');
  const rafQ = [];
  const timers = [];
  let now = 0;
  const el = {
    style: {
      _v: {},
      set transform(v) { this._v.transform = v; },
      get transform() { return this._v.transform || ''; },
      set opacity(v) { this._v.opacity = v; },
      get opacity() { return this._v.opacity || ''; },
      set willChange(v) { this._v.willChange = v; },
      get willChange() { return this._v.willChange || ''; },
    },
  };
  const ctx = {
    window: { matchMedia: () => ({ matches: false }) },
    document: {},
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    Math,
  };
  const tweenSrc = animJs.match(/function tween\(ms, step, done, easeFn\) \{[\s\S]*?\n  \}/)[0];
  const floatSrc = animJs.match(/ANIM\.floatIn = function \(el, opts\) \{[\s\S]*?\n  \};/)[0];
  const easeOutCubicSrc = animJs.match(/function easeOutCubic\(p\) \{[^\n]+\}/)[0];
  const easeOutQuintSrc = animJs.match(/function easeOutQuint\(p\) \{[^\n]+\}/)[0];
  const sandbox = vm.createContext(Object.assign({}, ctx, { ANIM: {}, __win: ctx.window }));
  vm.runInContext(
    'var window = this.__win;\nfunction reduced(){ return false; }\n' + tweenSrc + '\n'
    + easeOutCubicSrc + '\n' + easeOutQuintSrc + '\nANIM.tween = tween; ANIM.easeOutCubic = easeOutCubic;\n'
    + floatSrc,
    sandbox,
  );
  sandbox.ANIM.floatIn(el, { ms: 200, lift: 0 });

  let animFrames = 0;
  for (now = 0; now <= 260 && rafQ.length; now += 20) {
    const batch = rafQ.splice(0);
    for (const cb of batch) cb(now);
    if (el.style.transform !== '') {
      animFrames++;
      const m = /translateY\((-?[\d.]+)px\)/.exec(el.style.transform);
      assert.ok(m, `补间帧 transform 格式异常: ${el.style.transform}`);
      assert.equal(Number(m[1]), 0, `补间帧纵向位移必须为 0，实际 ${m[1]}px`);
    }
  }
  assert.ok(animFrames > 3, `补间应实际跑了多帧，实际 ${animFrames}`);
  assert.equal(el.style.transform, '', '结束后清空 transform');
  assert.equal(el.style.opacity, '', '结束后清空 opacity');
  assert.equal(el.style.willChange, '', '结束后清空 will-change');
});
