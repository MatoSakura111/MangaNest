'use strict';

/* F2 票：动画详情底栏左侧块归位（.andfootlinks 靠左 / .andfootacts 靠右）。
   真机现象：底栏左侧的站外链接（Bangumi / IMDb / 萌娘百科，.andfootlinks）被挤到右侧、
   紧贴「标为已看完 / 打开所在目录 / 继续看」。根因：03-appearance.css 的
   .modalbox .mfoot 用 justify-content:flex-end，B1-2 只给 .mfoot-lead/.muted 补了
   margin-right:auto，漏了 .andfootlinks。本测试锁定：
     ① CSS 给 .andfootlinks 明确 margin-right:auto（靠左、把动作组推右）；
     ② 底栏基础仍是 flex-end（只是给左侧块补 auto 外边距，不整体反转布局）；
     ③ card.js 底栏 DOM 顺序为 .andfootlinks 在 .andfootacts 之前（链接左、动作右）。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/* ---------------- 极简 CSS 规则解析（与 controls-unify.test.js 同款口径） ---------------- */
function cssRules(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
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
const normSel = (s) => s.replace(/\s+/g, ' ').trim().replace(/\s*([>+~])\s*/g, '$1');
const splitSelector = (sel) => sel.split(',').map((s) => s.trim()).filter(Boolean);
const ruleHasSel = (rule, sel) => splitSelector(rule.selector).some((s) => normSel(s) === normSel(sel));
function declValue(body, prop) {
  const e = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('(?:^|;)\\s*' + e + '\\s*:\\s*([^;}]*)').exec(body);
  return m ? m[1].trim() : null;
}

test('F2 底栏左侧链接 .andfootlinks 有 margin-right:auto（不被 flex-end 挤到右侧）', () => {
  const rules = cssRules(read('css/03-appearance.css'));
  const rule = rules.find((r) => ruleHasSel(r, '.modalbox .mfoot > .andfootlinks'));
  assert.ok(rule, '03-appearance.css 缺少 .modalbox .mfoot > .andfootlinks 规则');
  assert.equal(declValue(rule.body, 'margin-right'), 'auto',
    '.andfootlinks 应 margin-right:auto 才能靠左、把动作组推右');
});

test('F2 底栏基础仍为 justify-content:flex-end（只补左侧 auto 外边距，不整体改布局）', () => {
  const rules = cssRules(read('css/03-appearance.css'));
  const base = rules.find((r) => ruleHasSel(r, '.modalbox .mfoot'));
  assert.ok(base, '缺少 .modalbox .mfoot 基础规则');
  assert.equal(declValue(base.body, 'justify-content'), 'flex-end',
    '底栏动作默认靠右布局应保持 flex-end');
});

test('F2 动画详情底栏 DOM：.andfootlinks 在 .andfootacts 之前（链接左、动作右）', () => {
  const src = read('detail/card.js');
  const start = src.indexOf('<div class="mfoot">');
  assert.ok(start >= 0, 'card.js 未找到 .mfoot 底栏模板');
  const seg = src.slice(start);          // 底栏模板及其后（andfootlinks/andfootacts 各只出现一次）
  const iLinks = seg.indexOf('<span class="andfootlinks">');
  const iActs = seg.indexOf('<span class="andfootacts">');
  assert.ok(iLinks >= 0, '底栏缺少 .andfootlinks（站外链接块）');
  assert.ok(iActs >= 0, '底栏缺少 .andfootacts（动作块）');
  assert.ok(iLinks < iActs, '.andfootlinks 应排在 .andfootacts 之前（左侧链接在左、动作在右）');
  assert.ok(seg.indexOf('data-a="play"') > iActs, '播放按钮应在 .andfootacts 动作块内');
});
