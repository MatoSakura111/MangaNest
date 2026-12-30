'use strict';
/* Shoelace sl-switch + B3 按钮改造专项静态契约测试。
   覆盖：
   1) index.html 12 个静态开关已全部替换为 <sl-switch>，且原本默认 checked 的 4 个保留 checked；
   2) 多选方框（#cacheAll / .rowchk / .qPick / .cellchk）仍为原生 <input type="checkbox">；
   3) 离线组件 vendor/shoelace-switch.js 接入、体积、无 import.meta、事件桥/label 防双击、语法可解析；
   4) 05e-shoelace.css S3 皮肤（::part(control)/::part(thumb)/--sl-* token、禁用层叠强制词）与 style.css 导入完整性；
   5) 按钮契约：05c/05d 不含 sl-switch、button.danger 无实心红底红框、按钮无 4px/round 方角残留、ghost/filebtn 统一 32px/var(--radius-sm)/squircle 细边规则。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WEB = __dirname;
// 与规则闸门同义：分片拼出层叠强制词，避免测试文件自身出现该字面量。
const CASCADE_FORCE = '!' + 'important';
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

const SWITCH_IDS = [
  'autoAccent', 'pdNextCard', 'pdMiniSw', 'pdPeekSw',
  'shellChk', 'advFrame', 'advSuper', 'wsOsEnabled',
  'wsBtFrameGen', 'wsBtSuperRes', 'verifyUploads', 'importCopy',
];
// 依据改造前 index.html（git HEAD）确认：仅这 4 个自带 checked，其余默认未勾选。
const DEFAULT_CHECKED = ['autoAccent', 'pdNextCard', 'pdMiniSw', 'pdPeekSw'];

function findOpenTag(html, tag, id) {
  const re = new RegExp('<' + tag + '\\b[^>]*\\bid=["\']' + id + '["\'][^>]*>', 'g');
  return Array.from(html.matchAll(re), (m) => m[0]);
}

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

test('1) index.html 12 个静态开关均为 <sl-switch> 且闭合、默认 checked 未丢', () => {
  const index = read('index.html');

  for (const id of SWITCH_IDS) {
    const switches = findOpenTag(index, 'sl-switch', id);
    assert.equal(switches.length, 1, '应恰好有 1 个 <sl-switch id="' + id + '">');
    const open = switches[0];
    assert.ok(/^<sl-switch\b/.test(open), id + ' 必须是 sl-switch 标签：' + open);
    assert.equal(findOpenTag(index, 'input', id).length, 0, id + ' 不得残留原生 <input>');

    const pos = index.indexOf(open);
    const closePos = index.indexOf('</sl-switch>', pos);
    assert.ok(closePos > pos, id + ' 缺少 </sl-switch> 闭合');

    const shouldChecked = DEFAULT_CHECKED.includes(id);
    const hasChecked = /\schecked(?:\s|=|>)/.test(open);
    if (shouldChecked) {
      assert.ok(hasChecked, id + ' 原本默认 checked，属性不得丢失：' + open);
    } else {
      assert.equal(hasChecked, false, id + ' 原本默认未勾选，不应凭空加 checked：' + open);
    }
  }

  const openCount = (index.match(/<sl-switch\b/g) || []).length;
  const closeCount = (index.match(/<\/sl-switch>/g) || []).length;
  assert.equal(openCount, closeCount, 'index.html 中 <sl-switch> 开闭标签总数应相等');
});

test('2) 多选/全选方框红线：缓存全选、行选择、队列、卡片勾选仍是原生 checkbox', () => {
  const index = read('index.html');
  const cacheAll = index.match(/<input\b[^>]*\bid=["']cacheAll["'][^>]*>/g) || [];
  assert.equal(cacheAll.length, 1, '#cacheAll 应仍是 1 个原生 <input>');
  assert.ok(/^<input\b/.test(cacheAll[0]), '#cacheAll 标签必须仍是 input');
  assert.ok(/\btype=["']checkbox["']/.test(cacheAll[0]), '#cacheAll 必须保留 type="checkbox"');

  const manage = read('lib-actions/manage.js');
  const rowchk = manage.match(/class=["'][^"']*\browchk\b[^"']*["'][\s\S]{0,200}?<input\b[^>]*type=["']checkbox["']/);
  assert.ok(rowchk, 'lib-actions/manage.js 的 .rowchk 模板仍应是 <input type="checkbox">');
  const rowIdx = manage.search(/\browchk\b/);
  assert.equal(manage.slice(rowIdx, rowIdx + 220).includes('sl-switch'), false, '.rowchk 多选不得替换成 sl-switch');

  const queue = read('ui-queue.js');
  const qPickInput = queue.match(/<input\b[^>]*\bclass=["'][^"']*\bqPick\b[^"']*["'][^>]*>/);
  assert.ok(qPickInput, 'ui-queue.js 的 .qPick 仍应是原生 <input>');
  assert.ok(/\btype=["']checkbox["']/.test(qPickInput[0]), '.qPick 必须保留 type="checkbox"');

  const libView = read('lib-view.js');
  const cellchk = libView.match(/class=["'][^"']*\bcellchk\b[^"']*["'][\s\S]{0,200}?<input\b[^>]*type=["']checkbox["']/);
  assert.ok(cellchk, 'lib-view.js 的 .cellchk 模板仍应是 <input type="checkbox">');
});

test('3) 离线组件接入：vendor 文件体积/无 import.meta/桥接与 label/preventDefault/经典脚本语法正确', () => {
  const vendorPath = path.join(WEB, 'vendor', 'shoelace-switch.js');
  assert.ok(fs.existsSync(vendorPath), 'vendor/shoelace-switch.js 必须存在');
  const size = fs.statSync(vendorPath).size;
  assert.ok(size > 20 * 1024, 'vendor/shoelace-switch.js 应 >20KB，当前 ' + size);

  const index = read('index.html');
  const scriptTags = index.match(/<script\b[^>]*\bsrc=["']\/vendor\/shoelace-switch\.js["'][^>]*>\s*<\/script>/g) || [];
  assert.equal(scriptTags.length, 1, 'index.html 应恰好引入 1 次 /vendor/shoelace-switch.js');

  const vendor = read('vendor/shoelace-switch.js');
  assert.equal(vendor.includes('import.meta'), false, 'vendor 必须为 classic script，不得包含 import.meta');
  assert.ok(vendor.includes('sl-change'), 'vendor 应含 sl-change 事件');
  assert.ok(/addEventListener\(\s*['"]sl-change['"]/.test(vendor), 'vendor 应监听 sl-change');
  assert.ok(/mirror\(\s*['"]sl-change['"]\s*,\s*['"]change['"]\s*\)/.test(vendor), 'vendor 应含 sl-change -> change 桥接');
  assert.ok(/['"]label['"]/.test(vendor) && /closest\(/.test(vendor), 'vendor 应含外层 label 点击处理');
  assert.ok(/preventDefault\(\)/.test(vendor), 'vendor 应含 label 防双击 preventDefault()');

  const res = spawnSync(process.execPath, ['--check', vendorPath], {
    encoding: 'utf8',
    timeout: 15000,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  assert.equal(res.error, undefined, 'node --check 启动失败：' + (res.error && res.error.message));
  assert.equal(res.signal, null, 'node --check 被信号终止：' + res.signal);
  assert.equal(res.status, 0, 'vendor/shoelace-switch.js 语法检查失败：' + (res.stderr || ''));
});

test('4) 05e-shoelace.css S3 皮肤与 style.css 导入完整性', () => {
  const cssPath = path.join(WEB, 'css', '05e-shoelace.css');
  assert.ok(fs.existsSync(cssPath), 'css/05e-shoelace.css 必须存在');
  const css = read('css/05e-shoelace.css');

  assert.ok(/\bsl-switch\s*\{/.test(css), '05e 应包含 sl-switch 宿主规则');
  assert.ok(/sl-switch[^{}]*::part\(control\)\s*\{/.test(css), '05e 应包含 sl-switch::part(control) 规则');
  assert.ok(/sl-switch[^{}]*::part\(thumb\)\s*\{/.test(css), '05e 应包含 sl-switch::part(thumb) 规则');
  assert.ok(/--sl-color-primary-600\s*:/.test(css), '05e 应定义 --sl-color-primary-600 token');
  assert.ok(/--sl-input-border-width\s*:/.test(css), '05e 应定义 --sl-input-border-width token');
  assert.equal(css.includes(CASCADE_FORCE), false, '05e-shoelace.css 全文件不得包含层叠强制词');

  const style = read('style.css');
  const importRe = /@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?\s*;/g;
  const imports = Array.from(style.matchAll(importRe), (m) => m[1]);
  assert.ok(imports.length > 0, 'style.css 应包含 @import');
  assert.equal(imports.filter((p) => p === 'css/05e-shoelace.css').length, 1, 'style.css 应恰好导入一次 css/05e-shoelace.css');
  for (const rel of imports) {
    assert.ok(fs.existsSync(path.join(WEB, rel)), 'style.css 导入的 CSS 不存在：' + rel);
  }
});

test('5) B3 按钮契约：05c/05d 不含 sl-switch，danger 无红底红框，ghost/filebtn 统一 B3 规格', () => {
  const controls = read('css/05c-controls.css');
  const chrome = read('css/05d-chrome.css');
  const combined = controls + '\n' + chrome;

  assert.equal(/\bsl-switch\b/.test(combined), false, 'sl-switch 皮肤只允许在 05e-shoelace.css，不得混入 05c/05d');
  const rules = cssRules(combined);
  assert.ok(rules.length > 20, '05c/05d 规则解析异常（规则数过少）');

  // 仅约束全局 button.danger（排除 .ctxmenu 等带作用域前缀的局部覆盖）
  const globalDanger = rules.filter((r) =>
    splitSelector(r.selector).some((s) => /^button\.danger(?![A-Za-z0-9_-])/.test(s))
  );
  assert.ok(globalDanger.length >= 2, '应存在 button.danger 基础与 hover 覆盖规则');

  const baseDanger = globalDanger.find((r) =>
    splitSelector(r.selector).some((s) => /^button\.danger(?![A-Za-z0-9_-])$/.test(s))
  );
  assert.ok(baseDanger, '缺少全局 button.danger 基础规则');
  assert.ok(/color\s*:\s*var\(--danger\)/.test(baseDanger.body), 'button.danger 应为柔红文字色 var(--danger)');

  const hoverDanger = globalDanger.filter((r) =>
    splitSelector(r.selector).some((s) => /^button\.danger[^,]*:hover/.test(s))
  );
  assert.ok(hoverDanger.length >= 1, '缺少全局 button.danger:hover 规则');

  const hasForbiddenDangerBg = (body) => {
    const re = /background(?:-color)?\s*:\s*([^;]+)/g;
    let m;
    while ((m = re.exec(body))) {
      const v = m[1].trim();
      // 允许 transparent 与柔雾按压（color-mix(... transparent)）以及 B3 变量封装
      if (v === 'transparent' || /^var\(--b3-/.test(v)) continue;
      if (/color-mix\(/.test(v) && /transparent/i.test(v)) continue;
      if (/var\(--danger(?:-soft)?\)|#[dD][cC]2626|\bred\b/.test(v)) return true;
    }
    return false;
  };

  for (const r of globalDanger) {
    assert.equal(r.body.includes(CASCADE_FORCE), false, 'button.danger 规则不得使用层叠强制词：' + r.selector);
    assert.equal(
      hasForbiddenDangerBg(r.body),
      false,
      'button.danger 不得有实心/柔红底：' + r.selector + ' { ' + r.body.trim() + ' }'
    );
    assert.equal(
      /border(?:-[a-z]+)?\s*:[^;]*(?:var\(--danger(?:-line)?\)|#[dD][cC]2626|\bred\b)/.test(r.body),
      false,
      'button.danger 不得有红边框：' + r.selector + ' { ' + r.body.trim() + ' }'
    );
  }

  // 圆角契约：按钮规则不得残留 4px 方角或 corner-shape:round，统一 squircle 体系
  const buttonRules = rules.filter((r) =>
    splitSelector(r.selector).some((s) => /\bbutton\b|label\.filebtn(?![\w-])/.test(s))
  );
  assert.ok(buttonRules.length >= 10, '05c/05d 按钮规则解析异常（规则数过少）');
  for (const r of buttonRules) {
    assert.equal(
      /\bborder-radius\s*:\s*4px\b/.test(r.body),
      false,
      '按钮规则不得残留 border-radius:4px：' + r.selector + ' { ' + r.body.trim() + ' }'
    );
    assert.equal(
      /\bcorner-shape\s*:\s*round\b/.test(r.body),
      false,
      '按钮规则不得使用 corner-shape:round：' + r.selector + ' { ' + r.body.trim() + ' }'
    );
  }

  const secondarySkin = rules.filter((r) => {
    const sels = splitSelector(r.selector);
    return sels.some((s) => /^button\.ghost(?![\w-])$/.test(s)) &&
      sels.some((s) => /^label\.filebtn(?![\w-])$/.test(s));
  });
  assert.ok(secondarySkin.length >= 1, '缺少 button.ghost / label.filebtn 共用的次级按钮皮肤基础规则');
  assert.ok(secondarySkin.some((r) =>
    /\bheight\s*:\s*32px\b/.test(r.body) &&
    /\bborder-radius\s*:\s*var\(--radius-sm\)(?=\s*[;}\s]|$)/.test(r.body) &&
    /\bcorner-shape\s*:\s*squircle\b/.test(r.body) &&
    /\bborder\s*:\s*1px\s+solid\s+transparent\b/.test(r.body)
  ), '次级按钮皮肤应为 32px / var(--radius-sm) / corner-shape:squircle / 1px solid transparent');

  for (const name of ['button.primary', 'button.mini', 'button.iconbtn']) {
    const re = new RegExp('^' + name.replace('.', '\\.') + '(?![\\w-])$');
    const matched = rules.filter((r) => splitSelector(r.selector).some((s) => re.test(s)));
    assert.ok(matched.length >= 1, name + ' 基础规则必须存在');
    for (const r of matched) {
      assert.ok(/\bborder-radius\s*:\s*(?:var\(--radius-sm\)|999px)(?=\s*[;}\s]|$)/.test(r.body),
        name + ' 规则应使用 var(--radius-sm) 或 999px 胶囊圆角：' + r.selector);
      assert.equal(/\bborder-radius\s*:\s*4px\b/.test(r.body), false, name + ' 不得为 4px 方角');
      assert.equal(/\bcorner-shape\s*:\s*round\b/.test(r.body), false, name + ' 不得为 corner-shape:round');
      assert.ok(/\bborder\s*:\s*1px\s+solid\b/.test(r.body), name + ' 应保留 1px solid 基础边框结构');
    }
  }
});
