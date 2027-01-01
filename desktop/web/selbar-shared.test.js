'use strict';

/* 漫画库 / 动画库多选悬浮栏共用骨架契约：
   1) 两栏结构、分组 class、分隔线与按钮皮肤同源，动作项全部保留；
   2) 样式只走 token、squircle、按压零位移，并按 1180/960 断点自适应；
   3) 计数渲染与点击回调保持原行为（真实模块 VM 跑）。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const html = read('index.html');
const chromeCss = read(path.join('css', '05d-chrome.css'));

function dockBlock(id) {
  const start = html.indexOf(`<div id="${id}"`);
  assert.ok(start >= 0, `missing #${id} in index.html`);
  const re = /<\/?div\b/g;
  re.lastIndex = start;
  let depth = 0;
  let m;
  while ((m = re.exec(html))) {
    if (m[0] === '<div') depth++;
    else depth--;
    if (depth === 0) return html.slice(start, m.index + 6);
  }
  throw new Error(`unclosed #${id}`);
}

test('lib/anime selbars share the same skeleton classes, count slots and separator count', () => {
  const lib = dockBlock('libBatchActs');
  const ani = dockBlock('aniBatchActs');
  for (const [name, block] of [['lib', lib], ['ani', ani]]) {
    assert.match(block, /class="dock [^"]*\bselbar\b/, `${name} dock must carry .selbar`);
    assert.ok(block.includes('class="selbar-lead"'), `${name} missing lead group`);
    assert.ok(block.includes('class="selbar-acts"'), `${name} missing acts group`);
    assert.ok(block.includes('class="selbar-tail"'), `${name} missing tail group`);
    assert.equal((block.match(/class="selbar-sep"/g) || []).length, 2, `${name} must have 2 hairline separators`);
    assert.ok(block.includes('class="dockn"'), `${name} missing count slot`);
    assert.ok(block.includes('data-unit="') === false);
  }
  assert.ok(lib.includes('id="libSelAll"') && lib.includes('id="libSelCount"'));
  assert.ok(ani.includes('id="aniSelCount"'));
  assert.ok(/已选 <b id="libSelCount">0<\/b> 本/.test(lib), 'lib count unit stays 本');
  assert.ok(/已选 <b id="aniSelCount">0<\/b> 部/.test(ani), 'anime count unit stays 部');
});

test('both selbars keep every action item and button skin', () => {
  const lib = dockBlock('libBatchActs');
  for (const op of ['batchSetMenu', 'batchCopy', 'batchDownload', 'batchDel', 'batchQueueTo', 'batchQueue']) {
    assert.ok(lib.includes(`data-libop="${op}"`), `lib dock lost action ${op}`);
  }
  assert.ok(/class="primary small"[^>]*data-libop="batchQueue"|data-libop="batchQueue"[^>]*class="primary small"/.test(lib), 'lib upload keeps primary skin');
  assert.ok(/class="danger small"[^>]*data-libop="batchDel"|data-libop="batchDel"[^>]*class="danger small"/.test(lib), 'lib delete keeps danger skin');
  assert.ok(/<button class="iconbtn" id="libClearSel"[^>]*aria-label="取消选择"/.test(lib), 'lib close stays an accessible icon button');

  const ani = dockBlock('aniBatchActs');
  for (const op of ['all', 'finishToggle', 'clear', 'block']) {
    assert.ok(ani.includes(`data-aniop="${op}"`), `anime dock lost action ${op}`);
  }
  for (const gone of ['dir', 'finish', 'unfinish']) {
    assert.ok(!ani.includes(`data-aniop="${gone}"`), `anime dock must drop old action ${gone}`);
  }
  assert.ok(ani.includes('id="aniFinishToggle"') && ani.includes('andfinbtn'), 'anime dock must reuse one 标为已看完 control');
  assert.ok(!ani.includes('打开所在目录'), 'anime dock must drop open-folder action');
  assert.ok(/class="danger small"[^>]*data-aniop="block"|data-aniop="block"[^>]*class="danger small"/.test(ani), 'anime delete keeps danger skin');
  assert.ok(ani.includes('>取消选择</button>'), 'anime keeps explicit cancel action');
});

test('selbar CSS uses tokens, glass blur token, focus ring, press-bg and 1180/960 breakpoints', () => {
  const dockRule = chromeCss.match(/\.dock\{[^}]*\}/);
  assert.ok(dockRule, '.dock base rule missing');
  assert.ok(dockRule[0].includes('var(--radius)'), 'dock radius must use --radius');
  assert.ok(dockRule[0].includes('corner-shape: squircle'), 'dock must use squircle');
  assert.ok(dockRule[0].includes('var(--surface-3)'), 'dock background must use --surface-3');
  assert.ok(dockRule[0].includes('var(--line-strong)'), 'dock border must use --line-strong');
  assert.ok(dockRule[0].includes('blur(var(--glass-blur,0px))'), 'dock blur must use --glass-blur');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(dockRule[0]), 'dock base must not hardcode colors');

  const hasBgRule = chromeCss.match(/body\.has-bg \.dock\.selbar\{[^}]*\}/);
  assert.ok(hasBgRule, 'wallpaper selbar skin rule missing');
  assert.ok(hasBgRule[0].includes('var(--glass-tint)'), 'has-bg selbar must use --glass-tint token');
  assert.ok(hasBgRule[0].includes('var(--selbar-alpha'), 'has-bg selbar must follow --selbar-alpha slider');
  assert.ok(/max\(var\(--selbar-alpha[^)]*\)\s*,\s*\.65\)/.test(hasBgRule[0]), 'has-bg selbar must clamp alpha floor');
  assert.ok(hasBgRule[0].includes('var(--hair)'), 'has-bg selbar must keep 1px --hair edge');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d/.test(hasBgRule[0]), 'has-bg selbar must not hardcode colors');

  const selbarBase = chromeCss.match(/(?:^|\n)\.dock\.selbar\{[^}]*\}/);
  assert.ok(selbarBase, 'selbar liquid glass rule missing');
  assert.ok(selbarBase[0].includes('var(--glass-tint)'), 'selbar base must use --glass-tint token');
  assert.ok(selbarBase[0].includes('var(--selbar-alpha'), 'selbar base must follow --selbar-alpha slider');
  assert.ok(/max\(var\(--selbar-alpha[^)]*\)\s*,\s*\.65\)/.test(selbarBase[0]), 'selbar base must clamp alpha floor');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d/.test(selbarBase[0]), 'selbar base must not hardcode colors');

  const dockBlockCss = chromeCss.slice(chromeCss.indexOf('.dock{'), chromeCss.indexOf('.dock-sep{'));
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d/.test(dockBlockCss), 'dock/selbar rules must not hardcode colors');
  assert.ok(chromeCss.includes('.dock .dockn{') && /\.dock \.dockn\{[^}]*var\(--pill-bg\)[^}]*var\(--hair\)/.test(chromeCss), 'count capsule must use --pill-bg and --hair');
  assert.ok(/\.dock button\.ghost:hover[^{]*\{[^}]*var\(--pill-hover\)/.test(chromeCss), 'ghost hover must use --pill-hover');
  assert.ok(/\.dock button\.iconbtn:hover[^{]*\{[^}]*var\(--pill-hover\)/.test(chromeCss), 'icon hover must use --pill-hover');

  assert.ok(chromeCss.includes('.selbar-lead,.selbar-acts,.selbar-tail{'), 'shared group layout rule missing');
  assert.ok(chromeCss.includes('.selbar-tail{margin-left:auto;}'), 'tail must stay right aligned');
  assert.ok(chromeCss.includes('.selbar-sep{'), 'hairline separator rule missing');
  assert.ok(chromeCss.includes('.dock .dockn b{') && chromeCss.includes('font-variant-numeric:tabular-nums'), 'count digits must be tabular');
  assert.ok(chromeCss.includes('.dock button.primary') && chromeCss.includes('var(--pri-bg)'), 'primary must use theme token');
  assert.ok(chromeCss.includes('var(--danger-soft)'), 'danger hover must use danger-soft token');
  assert.ok(chromeCss.includes('var(--press-bg)'), 'active must use --press-bg');
  assert.ok(!/\.dock button[^{]*:active[^{]*\{[^}]*transform\s*:/.test(chromeCss), 'dock active must not move');
  assert.ok(chromeCss.includes('.dock button:focus-visible'), 'dock must define visible focus ring');
  assert.ok(chromeCss.includes('@media (max-width:1180px)') && chromeCss.includes('@media (max-width:960px)'), '1180/960 breakpoints missing');
});

test('selbar alpha slider is registered, preset-defaulted, floor-clamped and persisted on change', () => {
  const byId = new Map();
  const input = { id: 'sldSelbarAlpha', value: '', min: '65', max: '100', style: { setProperty() {} } };
  const out = { id: 'valSelbarAlpha', textContent: '' };
  byId.set('sldSelbarAlpha', input);
  byId.set('valSelbarAlpha', out);
  const calls = { save: 0, apply: 0 };
  const sandbox = {
    console, Object, Array, String, Number, Math, JSON, Set, Map, Date, Promise,
    document: { getElementById: () => null, addEventListener() {}, removeEventListener() {} },
    $: (id) => byId.get(id) || null,
    look: null,
    bgImage: '',
    DedupD3: { paintSwatch() {} },
    saveLook() { calls.save++; },
    applyLook() { calls.apply++; },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const tail = '\n;this.__api = { SLIDERS, LOOK_DEF, RANGES, GP: GLASS_PRESETS, norm: normalizeLook,'
    + ' eff: selbarAlphaEff, SELBAR_MIN: SELBAR_ALPHA_MIN, bind: bindLook, sync: syncLookControls };';
  vm.runInContext(read('look-core.js') + '\n' + read(path.join('appearance', 'look-ui.js')) + tail, sandbox);
  const api = sandbox.__api;

  const row = api.SLIDERS.find((s) => s.sid === 'sldSelbarAlpha');
  assert.ok(row, 'SLIDERS must register sldSelbarAlpha');
  assert.equal(row.vid, 'valSelbarAlpha');
  assert.equal(row.key, 'selbarAlpha');
  assert.equal(row.scale, 0.01);
  assert.equal(api.RANGES.selbarAlpha[0], api.SELBAR_MIN, 'RANGES.selbarAlpha lower bound must equal readability floor');
  assert.equal(api.SELBAR_MIN, 0.65);
  assert.equal(api.LOOK_DEF.selbarAlpha, 0.9, 'LOOK_DEF default must be 90%');
  api.GP.forEach((p, i) => {
    assert.ok(p.look.selbarAlpha >= api.SELBAR_MIN, `preset ${i} selbarAlpha below floor`);
    assert.equal(p.look.selbarAlpha, 0.9, `preset ${i} default must be 90%`);
  });
  // 缺字段的旧数据统一回落 90%；低值仍 clamp 到可读性下限
  assert.equal(api.norm({ cardAlpha: 0.72 }).selbarAlpha, 0.9);
  assert.equal(api.norm({ cardAlpha: 0.3 }).selbarAlpha, 0.9);
  assert.equal(api.norm({}).selbarAlpha, 0.9);
  assert.equal(api.norm({ selbarAlpha: 0.1 }).selbarAlpha, 0.65);
  assert.equal(api.eff(0), 0.65);
  assert.equal(api.eff(0.8), 0.8);

  // 滑块回填 + 拖动实时写 look + applyLook，松手 saveLook 落盘
  sandbox.look = api.norm(Object.assign({}, api.GP[0].look));
  api.bind();
  api.sync();
  assert.equal(input.value, '90');
  assert.equal(out.textContent, '90%');
  input.oninput({ target: { value: '20' } });
  assert.equal(sandbox.look.selbarAlpha, 0.2);
  assert.equal(out.textContent, '20%');
  assert.equal(calls.apply, 1);
  input.onchange();
  assert.equal(calls.save, 1);
});

test('applyLook writes clamped --selbar-alpha to html and body for presets and low values', () => {
  const props = { html: {}, body: {} };
  const mkStyle = (bag) => ({ setProperty(k, v) { bag[k] = String(v); } });
  const body = { classList: { toggle() {} }, style: mkStyle(props.body) };
  const sandbox = {
    console, Object, Array, String, Number, Math, JSON, Set, Map, Date, Promise,
    document: {
      documentElement: { style: mkStyle(props.html), setAttribute() {} },
      body,
      getElementById: () => null,
      visibilityState: 'visible',
      addEventListener() {}, removeEventListener() {},
    },
    $: () => null,
    bgImage: '',
    localStorage: { getItem: () => null, setItem() {} },
    DedupD3: { paintSwatch() {} },
    window: null,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const tail = '\n;this.__api = { setLook(v) { look = v; }, apply: applyLook, norm: normalizeLook, GP: GLASS_PRESETS };';
  vm.runInContext(read('look-core.js') + '\n' + read('ui-appearance.js') + tail, sandbox);
  const api = sandbox.__api;

  api.setLook(api.norm(Object.assign({}, api.GP[0].look)));
  api.apply();
  assert.equal(props.html['--selbar-alpha'], '0.9');
  assert.equal(props.body['--selbar-alpha'], '0.9');

  api.setLook(api.norm(Object.assign({}, api.GP[5].look)));
  api.apply();
  assert.equal(props.html['--selbar-alpha'], '0.9');
  assert.equal(props.body['--selbar-alpha'], '0.9');

  // 历史/手改低值：applyLook 仍 clamp 到可读性下限
  api.setLook(Object.assign({}, api.norm(Object.assign({}, api.GP[0].look)), { selbarAlpha: 0.05 }));
  api.apply();
  assert.equal(props.html['--selbar-alpha'], '0.65');
  assert.equal(props.body['--selbar-alpha'], '0.65');
});

test('lib syncSelChrome renders count and toggles dock via dockSetShown', () => {
  const shown = [];
  const els = {
    libBatchActs: { id: 'libBatchActs', hidden: true },
    libSelCount: { id: 'libSelCount', textContent: '0' },
    libCount: { id: 'libCount', textContent: '' },
  };
  const sandbox = {
    window: null,
    document: { getElementById: (id) => els[id] || null, addEventListener() {}, removeEventListener() {} },
    console,
    get: (id) => els[id] || null,
    mustGet: (id) => els[id] || null,
    LIB: { visible: () => [], cloudMode: false },
    LIBPURE: { countText: (n) => String(n) },
    SEL: { size: 3 },
    setTimeout,
    clearTimeout,
    isFinite,
    Number,
    String,
    Object,
    Array,
    Math,
  };
  sandbox.window = sandbox;
  sandbox.window.dockSetShown = (el, on) => shown.push([el, on]);
  sandbox.window.syncDrawerLock = () => {};
  vm.createContext(sandbox);
  vm.runInContext(read(path.join('lib-view', 'render.js')), sandbox, { filename: 'lib-view/render.js' });
  sandbox.syncSelChrome();
  assert.equal(els.libSelCount.textContent, '3', 'lib count cell must render selection size');
  assert.deepEqual(shown[shown.length - 1], [els.libBatchActs, true], 'lib dock shown when SEL.size > 0');

  sandbox.SEL.size = 0;
  sandbox.syncSelChrome();
  assert.equal(els.libSelCount.textContent, '0');
  assert.deepEqual(shown[shown.length - 1], [els.libBatchActs, false], 'lib dock hidden when SEL.size = 0');
});

test('lib dock clicks still dispatch runBatch per data-libop and libSelAll toggles visible selection', () => {
  const handlers = {};
  const calls = { batch: [], toggleAll: 0 };
  const buttons = ['batchSetMenu', 'batchCopy', 'batchDownload', 'batchDel', 'batchQueueTo', 'batchQueue']
    .map((op) => ({ dataset: { libop: op }, onclick: null }));
  const libContent = {
    addEventListener() {}, removeEventListener() {}, querySelector() { return null; },
    querySelectorAll() { return []; }, innerHTML: '',
  };
  const sandbox = {
    window: null,
    document: {
      getElementById: (id) => (id === 'libContent' ? libContent : null),
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === '#libBatchActs [data-libop]' ? buttons : []),
      addEventListener() {}, removeEventListener() {}, createElement() { return {}; },
    },
    console,
    get: (id) => (id === 'libContent' ? libContent : null),
    on: (id, fn) => { handlers[id] = fn; },
    SEL: { toggleAllVisible() { calls.toggleAll++; } },
    LIB: { cloudMode: false, byId: () => null, visible: () => [] },
    DIAG: { add() {}, report: () => '' },
    runBatch: (op, anchor) => calls.batch.push({ op, anchor }),
    loadLibrary: () => {},
    alignLib: () => {},
    genMissing: () => {},
    refreshLibrary: () => {},
    toast: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.removeEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(read(path.join('lib-controller', 'bind.js')), sandbox, { filename: 'lib-controller/bind.js' });
  sandbox.initLibrary();

  assert.equal(typeof handlers.libSelAll, 'function', 'libSelAll handler must be bound');
  handlers.libSelAll();
  assert.equal(calls.toggleAll, 1, 'libSelAll must call SEL.toggleAllVisible');

  for (const btn of buttons) {
    assert.equal(typeof btn.onclick, 'function', `missing click binding for ${btn.dataset.libop}`);
    btn.onclick();
  }
  assert.deepEqual(calls.batch.map((c) => c.op), buttons.map((b) => b.dataset.libop), 'every dock action dispatches runBatch');
  calls.batch.forEach((c, i) => assert.equal(c.anchor, buttons[i], 'anchor element must be forwarded'));
});

test('batch floats: 合集 opens drawer, 下载 opens modal, triggers share style and use truthful icons/aria', () => {
  const batchJs = read(path.join('lib-actions', 'batch.js'));
  const dlJs = read(path.join('lib-actions', 'batch-download.js'));
  const lib = dockBlock('libBatchActs');
  assert.equal((lib.match(/class="ghost small selbar-trig"/g) || []).length, 2, 'both triggers share .selbar-trig');
  assert.equal((lib.match(/aria-haspopup="dialog"/g) || []).length, 2, 'both triggers declare dialog popup');
  assert.equal((lib.match(/aria-expanded="false"/g) || []).length, 2, 'both triggers track expanded state');
  assert.ok(!lib.includes('▾'), 'no misleading dropdown caret text');
  assert.ok(batchJs.includes("P.open('libsetsel'"), '合集 must open the PANEL drawer');
  assert.ok(!batchJs.includes("'dock:batchSet'"), '合集 must not be a ctx-menu dropdown');
  assert.ok(batchJs.includes('BATCH.openDownload(SEL.selectedBooks())'), '下载 must keep opening the download modal');
  assert.ok(dlJs.includes('MHUI.modalShell'), 'download panel must stay on unified modal shell');
  assert.ok(chromeCss.includes('.selbar .selbar-trig{'), 'shared trigger style missing');
  assert.ok(chromeCss.includes('.dock button.andfinbtn{'), 'single finish control style missing');
  assert.ok(html.includes('id="sldSelbarAlpha" min="65" max="100" step="1" value="90"'), 'slider HTML default must be 90');
  assert.ok(html.includes('<span class="val" id="valSelbarAlpha">90%</span>'), 'slider label default must be 90%');
});
