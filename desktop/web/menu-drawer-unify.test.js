'use strict';
/* B2-2 菜单 / 下拉 / 更多抽屉统一静态契约：
   1) 「更多」抽屉（openLibMore / openAnimeMore）保留原有 .anmlist/.anmgt/.anmrow 结构与 data-a/data-am 动作项，
      分组标题不再写内联 margin-top，间距交给 CSS；
   2) .anmgt 与下拉分组标题 .csel-grp 用同一套紧凑分组标题规格（字号/字重/字距/内边距/字色）；
   3) .catpanel 并入 .rtfly/.ctxmenu 同源体系：玻璃边线/圆角 squircle/浮层阴影，进出走 --t-fast/--ease-out token，
      项高与菜单项对齐，选中态走 nav-active token；
   4) .csel-pop 进出统一 --t-fast/--ease-out 且由 JS 按触发面写锚点 transform-origin。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}
function cssRules(css) {
  const clean = stripCssComments(css);
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean))) {
    const selector = m[1].trim();
    const body = m[2];
    if (!selector || selector.startsWith('@')) continue;
    rules.push({ selector, body });
  }
  return rules;
}
const splitSelector = (selector) => selector.split(',').map((s) => s.trim()).filter(Boolean);
const normSel = (s) => s.replace(/\s+/g, ' ').trim().replace(/\s*([>+~])\s*/g, '$1');
const rulesOf = (rel) => cssRules(read(rel));
const findRules = (rules, sel) => rules.filter((r) => splitSelector(r.selector).some((s) => normSel(s) === normSel(sel)));

function declValue(body, prop) {
  const esc = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('(?:^|;)\\s*' + esc + '\\s*:\\s*([^;}]*)').exec(body);
  return m ? m[1].trim() : null;
}
function assertDecl(rule, prop, expected, label) {
  const actual = declValue(rule.body, prop);
  const ok = expected instanceof RegExp ? expected.test(actual || '') : actual === expected;
  assert.ok(ok, (label || rule.selector) + ' 的 ' + prop + ' 应为 ' + String(expected) + '，实际 ' + actual);
}

test('1) 「更多」抽屉保留 .anmlist/.anmgt/.anmrow 结构与动作项，分组不再内联 margin', () => {
  const menuJs = read('lib-actions/menu.js');
  const eventsJs = read('anime/events.js');

  const libStart = menuJs.indexOf('function openLibMore(');
  assert.ok(libStart >= 0, 'openLibMore 未找到');
  const libEnd = menuJs.indexOf('\nfunction ', libStart + 1);
  const libBlock = menuJs.slice(libStart, libEnd > libStart ? libEnd : undefined);
  assert.ok(libBlock.includes('class="anmlist"'), 'openLibMore 应保留 .anmlist 容器');
  assert.ok(libBlock.includes('class="anmgt"'), 'openLibMore 应保留 .anmgt 分组标题');
  assert.ok(libBlock.includes('class="anmrow"'), 'openLibMore 应保留 .anmrow 行');
  assert.ok(libBlock.includes('data-a="'), 'openLibMore 行应保留 data-a 动作属性');
  for (const g of ['入库', '上传', '统计', '检查']) {
    assert.ok(libBlock.includes(g), 'openLibMore 应保留分组标题：' + g);
  }
  assert.equal(/style\s*=\s*"margin-top:14px"/.test(libBlock), false,
    'openLibMore 分组标题不得再写内联 margin-top（间距归 CSS）');

  const evStart = eventsJs.indexOf('anmlist');
  const evBlock = eventsJs.slice(Math.max(0, evStart - 200), evStart + 900);
  assert.ok(evBlock.includes('class="anmlist"'), 'anime 更多抽屉应保留 .anmlist');
  assert.ok(evBlock.includes('class="anmrow"'), 'anime 更多抽屉应保留 .anmrow');
  assert.ok(evBlock.includes('data-am="'), 'anime 更多抽屉应保留 data-am 动作属性');
  assert.equal(/style\s*=\s*"margin-top:14px"/.test(eventsJs), false,
    'anime 更多抽屉分组标题不得再写内联 margin-top');
});

test('2) .anmgt 与 .csel-grp 共用同一套分组标题规格', () => {
  const rules = rulesOf('css/07-flows.css');
  const grp = findRules(rules, '.csel-grp');
  const anmgt = findRules(rules, '.anmgt');
  assert.equal(grp.length, 1, '07-flows 应恰好有 1 条 .csel-grp 规则');
  assert.equal(anmgt.length, 1, '07-flows 应恰好有 1 条 .anmgt 基础规则');
  for (const prop of ['font-size', 'font-weight', 'letter-spacing', 'padding', 'color']) {
    assert.equal(declValue(anmgt[0].body, prop), declValue(grp[0].body, prop),
      '.anmgt 的 ' + prop + ' 应与 .csel-grp 一致');
  }
  // 抽屉内相邻分组靠 CSS 拉开距离，而非行内样式
  const gapRule = rules.filter((r) => normSel(r.selector) === '.anmlist .anmgt:not(:first-child)');
  assert.equal(gapRule.length, 1, '应有 1 条 .anmlist .anmgt:not(:first-child) 分组间距规则');
  assert.ok(declValue(gapRule[0].body, 'margin-top'), '分组间距规则应设置 margin-top');
});

test('3) .catpanel 并入 .rtfly/.ctxmenu 同源体系（玻璃/圆角/阴影/项高/token 动效/选中态）', () => {
  const rules = rulesOf('css/03-appearance.css');
  const base = findRules(rules, '.catpanel');
  assert.equal(base.length, 1, '03-appearance 应恰好有 1 条 .catpanel 基础规则');
  const b = base[0];
  assertDecl(b, 'border', '1px solid var(--hair)');
  assertDecl(b, 'border-radius', '22px');
  assertDecl(b, 'corner-shape', 'squircle');
  const shadow = declValue(b.body, 'box-shadow') || '';
  assert.ok(/var\(--shadow-float\)/.test(shadow), '.catpanel 阴影应复用 var(--shadow-float)');
  const blur = (declValue(b.body, 'backdrop-filter') || '').replace(/\s+/g, ' ');
  assert.equal(blur, 'blur(24px) saturate(1.4)', '.catpanel 玻璃模糊应与 rtfly/ctxmenu 同值');

  const open = findRules(rules, '.catpanel.open');
  assert.equal(open.length, 1, '03-appearance 应恰好有 1 条 .catpanel.open 规则');
  const anim = declValue(open[0].body, 'animation') || '';
  assert.ok(anim.includes('var(--t-fast)'), '.catpanel.open 动画时长走 var(--t-fast)');
  assert.ok(anim.includes('var(--ease-out)'), '.catpanel.open 动画曲线走 var(--ease-out)');
  assert.equal(anim.includes('.12s'), false, '.catpanel.open 不得残留写死 .12s 时长');

  const btn = findRules(rules, '.catpanel button');
  assert.equal(btn.length, 1, '03-appearance 应恰好有 1 条 .catpanel button 规则');
  assertDecl(btn[0], 'min-height', '32px', '.catpanel 项高与菜单项 32px 对齐');

  const on = findRules(rules, '.catpanel button.on');
  assert.equal(on.length, 1, '03-appearance 应恰好有 1 条 .catpanel button.on 选中态规则');
  assertDecl(on[0], 'background', 'var(--nav-active-bg)');
  assertDecl(on[0], 'border-color', 'var(--nav-active-edge)');
});

test('4) .csel-pop 进出统一 token，锚点 transform-origin 由 JS 按触发面写入', () => {
  const rules = rulesOf('css/07-flows.css');
  const pop = findRules(rules, '.csel-pop').find((r) => declValue(r.body, 'transition') !== null);
  assert.ok(pop, '缺少 .csel-pop 过渡规则');
  const tr = declValue(pop.body, 'transition') || '';
  assert.ok(tr.includes('var(--t-fast)'), '.csel-pop 过渡时长走 var(--t-fast)');
  assert.ok(tr.includes('var(--ease-out)'), '.csel-pop 过渡曲线走 var(--ease-out)');
  assert.ok(declValue(pop.body, 'transform-origin') !== null, '.csel-pop 应声明默认 transform-origin（JS 再按触发面覆写）');

  const uiSelect = read('ui-select.js');
  assert.ok(uiSelect.includes('pop.style.transformOrigin'), 'ui-select 打开时应按触发面写 transform-origin 锚点');
});
