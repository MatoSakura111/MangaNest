'use strict';
/* 回归：播放器退出按钮 (#pdClose) 回到顶栏左侧、改用返回箭头图标；样式中性；
 * 详情/标签页关闭按钮 title 明确化。只读源码 + vm 挂载 dom-bind.js 验证 build().innerHTML。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function buildDockHtml() {
  const src = read('player/dom-bind.js');
  const node = { innerHTML: '', className: '', id: '' };
  const document = {
    createElement: () => node,
    getElementById: () => null,
    querySelectorAll: () => [],
    body: { appendChild() {} }
  };
  const window = {};
  const ctx = { window, document, console };
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: 'player/dom-bind.js' });
  assert.equal(typeof window.MHPD_DOM, 'function', 'dom-bind.js 应定义 window.MHPD_DOM 工厂');

  const ICON = {
    list: '', spark: '', back: '<svg data-ic="back"></svg>', close: '<svg data-ic="close"></svg>',
    chev: '', play: '', pause: '', vol: '', mute: '', full: '', exit: '', prev: '', next: '',
    subs: '', audio: '', dm: '', check: '', upload: '', info: '', globe: '', off: '', ff: '', rew: ''
  };
  const C = {
    S: {}, ICON, $: () => null, A: null, ANIM_MS: 0, VOL_SCALE: 2, DOTS: '', ANIM: {}
  };
  const api = window.MHPD_DOM(C);
  assert.equal(typeof api.build, 'function', '工厂应导出 build()');
  const root = api.build();
  assert.equal(typeof root.innerHTML, 'string');
  return root.innerHTML;
}

test('1) #pdClose 位于 .pdtop-lead 最前、pddot 之前，且不再在 .pdtop-actions 内', () => {
  const html = buildDockHtml();
  const closeIdx = html.indexOf('id="pdClose"');
  assert.ok(closeIdx >= 0, '应存在 id="pdClose"');

  const leadIdx = html.indexOf('pdtop-lead');
  const actionsIdx = html.indexOf('pdtop-actions');
  const dotIdx = html.indexOf('pddot');
  assert.ok(leadIdx >= 0 && actionsIdx > leadIdx, '应存在 pdtop-lead 与 pdtop-actions');
  assert.ok(dotIdx >= 0, '应存在 pddot');
  assert.ok(closeIdx > leadIdx, '#pdClose 应在 pdtop-lead 段内');
  assert.ok(closeIdx < dotIdx, '#pdClose 应在 pddot 之前');
  assert.ok(closeIdx < actionsIdx, '#pdClose 不应在 pdtop-actions 内');

  const actionsSeg = html.slice(actionsIdx, html.indexOf('pdbody', actionsIdx));
  assert.equal(actionsSeg.indexOf('pdClose'), -1, '.pdtop-actions 段内不应再包含 pdClose');

  const btn = html.match(/<button[^>]*\bid="pdClose"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(btn, '应能匹配到 #pdClose 按钮标签');
  const tag = btn[0];
  assert.ok(/class="pdbtn pdclose"/.test(tag), 'class 应为 "pdbtn pdclose"');
  assert.ok(tag.includes('title="退出播放（Esc）"'), 'title 应为 退出播放（Esc）');
  assert.ok(tag.includes('aria-label="退出播放"'), 'aria-label 应为 退出播放');
  assert.ok(tag.includes('data-ic="back"'), '按钮图标应使用 ICON.back 的 svg 标记');
  assert.ok(!tag.includes('data-ic="close"'), '按钮不应再使用 ICON.close');
});

test('2) player-dock.js 有 back 图标定义与 #pdClose 绑定（dom-bind 模块等义绑定）且仍调用 C.close()', () => {
  const dock = read('player-dock.js');
  const dom = read('player/dom-bind.js');
  assert.ok(/back\s*:\s*['"]<svg[\s\S]*?<\/svg>['"]/.test(dock), 'player-dock.js 的 ICON 应有 back 图标定义');

  const iconRe = /icon\(\s*\$\('pdClose'\)\s*,\s*ICON\.back\s*\)/;
  assert.ok(iconRe.test(dock) || iconRe.test(dom), '应有 icon($(\'pdClose\'), ICON.back) 等义绑定');
  assert.ok(!/icon\(\s*\$\('pdClose'\)\s*,\s*ICON\.close\s*\)/.test(dock + '\n' + dom),
    '#pdClose 不应再绑定 ICON.close');

  const clickRe = /\$\('pdClose'\)\.onclick\s*=\s*(?:function\s*\(\s*\)\s*\{|\(\s*\)\s*=>\s*\{?)\s*C\.close\(\)/;
  assert.ok(clickRe.test(dock) || clickRe.test(dom), '$(\'pdClose\').onclick 应仍调用 C.close()');
});

test('3) 12b-player-menu.css 的 button.pdclose 改为中性 30px hover，无红色、无 !important', () => {
  const css = read('css/12b-player-menu.css');
  const blocks = css.match(/button\.pdclose[^{}]*\{[^}]*\}/g) || [];
  assert.ok(blocks.length >= 2, '应能匹配到 button.pdclose 规则块');
  const joined = blocks.join('\n');
  const hover = blocks.filter((b) => /:hover/.test(b)).join('\n');
  assert.ok(hover.length > 0, '应存在 button.pdclose:hover 规则');
  assert.ok(!joined.includes('rgba(210,48,42'), 'button.pdclose 规则不应再含红色 rgba(210,48,42');
  assert.ok(/width\s*:\s*30px/.test(joined), 'button.pdclose 应含 width:30px');
  assert.ok(hover.includes('rgba(255,255,255,.12)'), 'button.pdclose:hover 应含 rgba(255,255,255,.12)');
  assert.ok(!joined.includes('!important'), 'button.pdclose 规则不应含 !important');
});

test('4) 详情/标签页/搜索页统一为左上「返回」按钮（data-a="detback"/"tagback"/"backhome"）', () => {
  const card = read('detail/card.js');
  const tagpick = read('detail/tagpick.js');
  const finder = read('anime-finder.js');

  assert.ok(card.includes('data-a="detback"'), 'detail/card.js 应含 data-a="detback"');
  assert.ok(card.includes('返回（Esc）'), 'detail/card.js 应含 返回（Esc）');
  assert.ok(!card.includes('ICON.btn(\'close\''), 'detail/card.js 不应再含 ICON.btn(\'close\'');

  assert.ok(tagpick.includes('返回（Esc）'), 'detail/tagpick.js 应含 返回（Esc）');
  assert.ok(tagpick.includes('data-a="tagback"'), 'detail/tagpick.js 应含 data-a="tagback"');
  assert.ok(!tagpick.includes('tagclose'), 'detail/tagpick.js 不应再含 tagclose');
  assert.ok(!tagpick.includes('shutAll'), 'detail/tagpick.js 不应再含 shutAll');

  const backBtn = finder.match(/<button[^>]*data-a="backhome"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(backBtn, 'anime-finder.js 应渲染 data-a="backhome" 按钮');
  assert.ok(!/\bhidden\b/.test(backBtn[0]), 'anime-finder.js 的 backhome 按钮不应带 hidden');
  assert.ok(!finder.includes('afheads'), 'anime-finder.js 不应含 afheads');
  assert.ok(!finder.includes('af-exit'), 'anime-finder.js 不应含 af-exit');
  assert.ok(!finder.includes('data-a="close"'), 'anime-finder.js 不应含 data-a="close"');
});
