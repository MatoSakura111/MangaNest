'use strict';
/* 回归：播放器 #pdClose 已删除（退出只走顶栏全局返回/Esc/小窗）；导航子页卡片同样无页内 ×。 */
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

test('1) 播放器顶栏无自带关闭键（#pdClose 已删除，退出只走全局返回/Esc/小窗）', () => {
  const html = buildDockHtml();
  assert.equal(html.indexOf('id="pdClose"'), -1, '不应再存在 id="pdClose"');
  assert.equal(html.indexOf('pdclose'), -1, '不应再存在 pdclose 按钮');

  const leadIdx = html.indexOf('pdtop-lead');
  const actionsIdx = html.indexOf('pdtop-actions');
  const dotIdx = html.indexOf('pddot');
  assert.ok(leadIdx >= 0 && actionsIdx > leadIdx, '应存在 pdtop-lead 与 pdtop-actions');
  assert.ok(dotIdx > leadIdx, 'pdtop-lead 应保留并直接以 pddot 开头');
  const leadSeg = html.slice(leadIdx, actionsIdx);
  assert.equal(leadSeg.indexOf('<button'), -1, '.pdtop-lead 内不应再有任何关闭按钮');
});

test('2) 播放器无 #pdClose 绑定，退出入口仍导出 close/escape', () => {
  const dock = read('player-dock.js');
  const dom = read('player/dom-bind.js');
  assert.equal(dock.indexOf('pdClose'), -1, 'player-dock.js 不应再引用 pdClose');
  assert.equal(dom.indexOf('pdClose'), -1, 'player/dom-bind.js 不应再引用 pdClose');
  assert.ok(!/icon\(\s*\$\('pdClose'\)/.test(dock + '\n' + dom), '不应再有 pdClose 图标绑定');
  assert.ok(/\bclose\s*:\s*close\b/.test(dock), 'MHPLAYER 应仍导出 close');
  assert.ok(/\bescape\s*:\s*esc\b/.test(dock), 'MHPLAYER 应仍导出 escape');
});

test('3) 12b-player-menu.css 不再保留已删除的 button.pdclose 规则', () => {
  const css = read('css/12b-player-menu.css');
  const blocks = css.match(/button\.pdclose[^{}]*\{[^}]*\}/g) || [];
  assert.equal(blocks.length, 0, 'button.pdclose 规则应随 #pdClose 一并删除');
});

test('4) 导航子页卡片：无页内返回/关闭 ×，保留左页收起键，选集留白不依赖已删按钮', () => {
  const card = read('detail/card.js');
  const tagpick = read('detail/tagpick.js');
  const finder = read('anime-finder.js');
  const shellCss = read('css/10-shell.css');

  const index = read('index.html');
  assert.ok(index.includes('id="railBack"'), 'index.html 应有顶栏全局返回键 #railBack');
  assert.ok(index.includes('返回（Esc）'), '全局返回键 title 应为 返回（Esc）');
  assert.ok(/\.railbrand\{[^}]*width\s*:\s*140px/.test(shellCss), '品牌/返回/首页槽位固定宽 140px，tabs 不挪位');

  for (const [name, src] of [['detail/card.js', card], ['detail/tagpick.js', tagpick], ['anime-finder.js', finder]]) {
    assert.ok(!src.includes('data-a="detback"'), name + ' 不应再有 detback');
    assert.ok(!src.includes('data-a="tagback"'), name + ' 不应再有 tagback');
    assert.ok(!src.includes('data-a="backhome"'), name + ' 不应再有 backhome');
    assert.ok(!src.includes('data-a="close"'), name + ' 不应再有页内关闭按钮 data-a="close"');
    assert.ok(src.includes('data-a="peektog"'), name + ' 应有左页收起/展开键 data-a="peektog"');
  }
  const detail = read('anime-detail.js');
  for (const [name, src] of [['anime-detail.js', detail], ['detail/tagpick.js', tagpick], ['anime-finder.js', finder]]) {
    assert.ok(src.includes('MHUNDO.push'), name + ' 撤回仍走 MHUNDO.push');
    assert.ok(!src.includes('querySelector(\'[data-a="close"]\')') && !src.includes("querySelector('.mhead [data-a=\"close\"]')"),
      name + ' 不再绑定已删除的页内 close 按钮');
  }
  const eplist = read('anime-eplist.js');
  assert.ok(!eplist.includes('[data-a="close"]'), 'anime-eplist 顶部留白不再查询被删 close 按钮');
  assert.ok(eplist.includes("card.querySelector('.mhead')"), 'anime-eplist 改为测量 .mhead 实际占位');
  /* 非导航弹层不受影响：批量下载弹窗仍保留自己的关闭键 */
  assert.ok(read('lib-actions/batch-download.js').includes('data-a="close"'), '批量下载弹窗 close 键不误删');
  assert.ok(!finder.includes('afheads'), 'anime-finder.js 不应含 afheads');
  assert.ok(!finder.includes('af-exit'), 'anime-finder.js 不应含 af-exit');
});
