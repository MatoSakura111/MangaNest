'use strict';
/* 在线源单集/剧场版清晰度误判回归：`no:1080,label:"1080P"` 不能渲染成「第 1080 集」。
   用真实 dom.js（vm 载入）驱动 onsrcPaintLines，断言集号展示文案。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
  ));
}
function escAttr(s) { return String(s == null ? '' : s).replace(/"/g, '&quot;'); }

function loadDom() {
  const src = fs.readFileSync(path.join(__dirname, 'dom.js'), 'utf8');
  const window = {};
  const sandbox = {
    window,
    document: {
      createElement: () => ({
        style: {}, classList: { add() {}, remove() {}, contains() { return false; } },
        querySelector() { return null; }, appendChild() {},
      }),
    },
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  sandbox.ICON = { svg: () => '' };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return window.MH_ONSRC_DOM({ esc, escAttr });
}

function fakeEpEl() {
  return {
    innerHTML: '', hidden: false,
    querySelectorAll: () => [], querySelector: () => null,
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
  };
}

function paint(dom, st) {
  const ui = { epEl: fakeEpEl(), emptyEl: null, epN: null, wrap: null, jumpSlot: null };
  dom.onsrcPaintLines(ui, st, false);
  return ui.epEl.innerHTML;
}

function oneLine(eps) {
  return [{ key: 'chs', label: '简中', line: 1, count: eps.length, eps, vip: false }];
}

test('单集 1080P 渲染「第 1 集」，绝不出现「第 1080 集」', () => {
  const dom = loadDom();
  const ep = { no: 1080, label: '1080P' };
  const st = {
    title: '某剧场版', movie: false, cur: 1, last: 0, probe: {}, epCtrl: null,
    eps: [ep], have: { 1080: [1] }, lines: oneLine([ep]),
  };
  const html = paint(dom, st);
  assert.ok(html.indexOf('第 1 集') >= 0, '应显示第 1 集: ' + html);
  assert.ok(html.indexOf('第 1080 集') < 0, '绝不能出现第 1080 集: ' + html);
  assert.equal(dom.epLabelText(st, ep), '第 1 集');
});

test('正常多集番剧保留真实集号（第 4/8 集不被误判为分辨率）', () => {
  const dom = loadDom();
  const eps = [1, 2, 3, 4, 8].map((n) => ({ no: n, label: '第' + n + '集' }));
  const st = {
    title: '某番', movie: false, cur: 1, last: 0, probe: {}, epCtrl: null,
    eps, have: {}, lines: oneLine(eps),
  };
  const html = paint(dom, st);
  assert.ok(html.indexOf('第 1 集') >= 0);
  assert.ok(html.indexOf('第 4 集') >= 0, '第 4 集不能被误判');
  assert.ok(html.indexOf('第 8 集') >= 0, '第 8 集不能被误判');
});

test('电影折叠显示「正片」', () => {
  const dom = loadDom();
  const ep = { no: 1, label: '正片' };
  const st = {
    title: '某电影', movie: true, cur: 1, last: 0, probe: {}, epCtrl: null,
    eps: [ep], have: {}, lines: oneLine([ep]),
  };
  const html = paint(dom, st);
  assert.ok(html.indexOf('正片') >= 0);
  assert.equal(dom.epLabelText(st, ep), '正片');
});

test('isResolutionNo 不把第 4/8 集当分辨率', () => {
  const dom = loadDom();
  assert.equal(dom.isResolutionNo(4), false);
  assert.equal(dom.isResolutionNo(8), false);
  assert.equal(dom.isResolutionNo(1080), true);
  assert.equal(dom.isResolutionNo(720), true);
  assert.equal(dom.isResolutionNo(2160), true);
});

test('epNameFromLabel 循环剥离各集号前缀，不误伤真实标题', () => {
  const dom = loadDom();
  const cases = [
    ['第1集 E01 始与终的序章', '始与终的序章'],
    ['E01 始与终的序章', '始与终的序章'],
    ['e01 始与终的序章', '始与终的序章'],
    ['【E01】时间跳跃', '时间跳跃'],
    ['EP01 标题', '标题'],
    ['第01话 标题', '标题'],
    ['01 E01 标题', '标题'],
    ['E01', ''],
    ['第1集', ''],
    ['EP01', ''],
    ['第1集 E01', ''],
    ['正片', ''],
    ['86-不存在的战区', '86-不存在的战区'],
    ['', ''],
  ];
  for (const [input, expected] of cases) {
    assert.equal(dom.epNameFromLabel(input), expected, 'input=' + JSON.stringify(input));
  }
});

test('epNameFromLabel 把纯分辨率/画质/来源 token 当空集名', () => {
  const dom = loadDom();
  const bads = ['1080P', '1080p', '720P', '2160P', '1440P', '480P', '360P', '4K', '8K',
    'FHD', 'UHD', '1920x1080', '1080P 中字', 'WEB-DL 1080P', 'BDRip', '蓝光', '超清', '高清'];
  for (const b of bads) {
    assert.equal(dom.isResolutionLabel(b), true, 'isResolutionLabel 应命中: ' + b);
    assert.equal(dom.epNameFromLabel(b), '', '不应作为集名: ' + b);
  }
});

test('isResolutionLabel 不误杀真实集名', () => {
  const dom = loadDom();
  const goods = ['1080度的夏天', '86-不存在的战区', '始与终的序章', '第4集', 'SP1'];
  for (const g of goods) {
    assert.equal(dom.isResolutionLabel(g), false, '不应误判: ' + g);
  }
  assert.equal(dom.epNameFromLabel('1080度的夏天'), '1080度的夏天');
});

test('单集分辨率不显示成集名（留空，标签第 1 集）', () => {
  const dom = loadDom();
  for (const ep of [{ no: 1080, label: '1080P' }, { no: 1, label: '1080P' }]) {
    const st = {
      title: '某番', movie: false, cur: 1, last: 0, probe: {}, epCtrl: null,
      eps: [ep], have: { [ep.no]: [1] }, lines: oneLine([ep]),
    };
    const html = paint(dom, st);
    assert.ok(html.indexOf('1080P') < 0, '集行不能出现 1080P: ' + html);
    assert.ok(html.indexOf('第 1 集') >= 0, '标签应为第 1 集: ' + html);
    assert.equal(dom.epNameFromLabel(ep.label), '');
  }
});

test('剧场版单集标签「正片」，不显示分辨率', () => {
  const dom = loadDom();
  const ep = { no: 1080, label: '1080P' };
  const st = {
    title: '你的名字。', kind: '电影', cur: 1, last: 0, probe: {}, epCtrl: null,
    eps: [ep], have: { 1080: [1] }, lines: oneLine([ep]),
  };
  const html = paint(dom, st);
  assert.ok(html.indexOf('1080P') < 0, '集行不能出现分辨率: ' + html);
  assert.ok(html.indexOf('正片') >= 0, '标签应为正片: ' + html);
  assert.equal(dom.epLabelText(st, ep), '正片');
});

test('OVA 单集标签「OVA」，不显示分辨率', () => {
  const dom = loadDom();
  const ep = { no: 1, label: '720P' };
  const st = {
    title: '某作品', kind: 'OVA', cur: 1, last: 0, probe: {}, epCtrl: null,
    eps: [ep], have: { 1: [1] }, lines: oneLine([ep]),
  };
  const html = paint(dom, st);
  assert.ok(html.indexOf('720P') < 0, '集行不能出现分辨率: ' + html);
  assert.ok(html.indexOf('OVA') >= 0, '标签应为 OVA: ' + html);
  assert.equal(dom.epLabelText(st, ep), 'OVA');
});

test('单集有真实副标题照常显示，不被当分辨率', () => {
  const dom = loadDom();
  const ep = { no: 1, label: '第1集 始与终的序章' };
  const st = {
    title: '某番', movie: false, cur: 1, last: 0, probe: {}, epCtrl: null,
    eps: [ep], have: { 1: [1] }, lines: oneLine([ep]),
  };
  const html = paint(dom, st);
  assert.ok(html.indexOf('始与终的序章') >= 0, '真实副标题应显示: ' + html);
  assert.equal(dom.epLabelText(st, ep), '第 1 集');
});
