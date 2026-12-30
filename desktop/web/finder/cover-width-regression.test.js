'use strict';

/* 搜索页封面宽度契约：顶条请求 200 档、模块卡片固定 320 档。
   高分屏以前会把卡片抬到 800 档（落进 480 缓存），一页 250 张卡解码内存暴涨。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function loadTopic(dpr) {
  const listEl = { innerHTML: '', hidden: false, querySelector() { return null; } };
  const items = Array.from({ length: 6 }, (_, i) => ({
    name: '番' + i, cover: 'https://lain.bgm.tv/pic/cover/l/a/' + i + '.jpg', score: 8,
  }));
  const shelf = {
    quartersOn: false, fail: '',
    top: { items, quarters: [], years: [] },
  };
  const sandbox = {
    window: null,
    devicePixelRatio: dpr,
    encodeURIComponent,
    Number, String, Boolean, Math, Object, Array,
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    mhAnimeCoverSrc: (u, w) => '/api/anime/pic?u=' + encodeURIComponent(u) + '&w=' + w,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('finder/topic.js'), sandbox);
  const C = {
    esc: sandbox.esc, escAttr: sandbox.escAttr,
    listEl, mbodyEl: null, backHomeBtn: null, filtersEl: null,
    S: { VIEW: { mode: 'home', mod: '' }, TOPIC_STASH: null },
    home: {
      shelf: () => shelf,
      modOf: () => ({ title: '评分排行', desc: '' }),
      stashHomeShelf() {},
    },
  };
  const api = sandbox.MHFINDER_TOPIC(C);
  api.showGroup('top');
  return listEl.innerHTML;
}

test('topic module cards request 320px covers even on 2x displays', () => {
  const html = loadTopic(2);
  const widths = [...html.matchAll(/api\/anime\/pic\?u=[^"]*&w=(\d+)/g)].map((m) => Number(m[1]));
  assert.equal(widths.length, 6, 'should render one cover per item');
  assert.ok(widths.every((w) => w === 320), 'all cards must use the 320 tier: ' + widths.join(','));
  assert.ok(!/&w=(400|480|800)\b/.test(html));
});

test('home strip covers request the 200px tier', () => {
  const src = read('finder/home.js');
  assert.match(src, /mhAnimeCoverSrc\(job\.url,\s*200\)/);
  assert.ok(!/mhAnimeCoverSrc\(job\.url,\s*dprH/.test(src), 'strip must not scale width by DPR');
});

test('动画小位置缩略图不再硬编 400/200：tagpick/suggest 用 LIB_W_ROW(96)，onsrc 默认 240、osslim 按 DPR 取档', () => {
  const tagpick = read('detail/tagpick.js');
  assert.ok(!/data-w="400"/.test(tagpick), 'tagpick 不应再写死 data-w=400');
  assert.match(tagpick, /typeof LIB_W_ROW === 'number'[\s\S]*?LIB_W_ROW : 96/);
  assert.match(tagpick, /mhAnimeCoverSrc\(it\.cover,\s*coverW\)/);
  assert.match(tagpick, /data-w="' \+ coverW \+ '"/);
  const suggest = read('finder/suggest.js');
  assert.ok(!/mhAnimeCoverSrc\(it\.cover,\s*200\)/.test(suggest), 'suggest 不应再写死 200');
  assert.match(suggest, /mhAnimeCoverSrc\(it\.cover,\s*sugCoverW\)/);
  const dom = read('onsrc/dom.js');
  assert.match(dom, /function onsrcCover\(u,\s*slim\)/);
  assert.match(dom, /libCoverFitWidth\(240\)/);
  assert.match(dom, /onsrcCover\(o\.cover,\s*!!\(embed && o\.keepable && !o\.compact\)\)/);
});
