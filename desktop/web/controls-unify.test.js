'use strict';
/* lane B 控件统一静态契约测试：
   1) 07-flows .csel>.csel-face 基类扁平属性与 hover 浅底；
   2) 05d 删除 #tab-set .ws-row-ctl .csel-face 特例，.dock .csel>span.csel-face 只留尺寸；
   3) 14-detail-c / 08b 的 .csel-face 去掉胶囊白底与实底边框（状态环/.risky 红边除外）；
   4) 05c 回退 button/ghost/filebtn、button.mini、cloudtab/storetab、uploadDefaultStoreBtn，
      02-library 不再保留与 05c 重复的 cloudtab/storetab 基础规则块；
   5) 08c .onbar .storetab 去 999px 胶囊，改 radius-sm+squircle、透明无阴影；
   6) B3 按钮关键契约不回归；变更 CSS 与新测试文件不含层叠强制词。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = __dirname;
const CASCADE_FORCE = '!' + 'important';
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
const ruleHasSel = (rule, sel) => splitSelector(rule.selector).some((s) => normSel(s) === normSel(sel));
const findRules = (rules, sel) => rules.filter((r) => ruleHasSel(r, sel));
const anySel = (rule, re) => splitSelector(rule.selector).some((s) => re.test(normSel(s)));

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

const noForce = (rule, label) => {
  assert.equal(rule.body.includes(CASCADE_FORCE), false, (label || rule.selector) + ' 不得使用层叠强制词');
};

test('1) 07-flows .csel>.csel-face 基类扁平透明无边框，hover 浅底', () => {
  const rules = rulesOf('css/07-flows.css');
  const base = rules.filter((r) => normSel(r.selector) === '.csel>.csel-face');
  assert.equal(base.length, 1, '07-flows 应恰好有 1 条 .csel>.csel-face 基类规则');
  const b = base[0];
  noForce(b);
  assertDecl(b, 'background', 'transparent');
  assertDecl(b, 'border', /^(?:0|none)$/);
  assertDecl(b, 'box-shadow', 'none');
  assertDecl(b, 'gap', '8px');
  assertDecl(b, 'padding', '0 8px');
  assertDecl(b, 'border-radius', '12px');
  assertDecl(b, 'corner-shape', 'squircle');
  assertDecl(b, 'min-height', '34px', '.csel>.csel-face 保留 min-height');

  const hover = rules.filter((r) => normSel(r.selector) === '.csel>.csel-face:hover');
  assert.equal(hover.length, 1, '07-flows 应恰好有 1 条 .csel>.csel-face:hover 规则');
  noForce(hover[0]);
  assert.equal(declValue(hover[0].body, 'background').replace(/\s+/g, ''), 'rgba(128,140,155,.12)',
    '.csel>.csel-face:hover 应为 rgba(128,140,155,.12)');

  const lab = rules.filter((r) => normSel(r.selector) === '.csel>.csel-face .lab');
  assert.equal(lab.length, 1, '07-flows 应恰好有 1 条 .csel>.csel-face .lab 规则');
  noForce(lab[0]);
  assertDecl(lab[0], 'flex', '0 1 auto', '.csel>.csel-face .lab 紧凑收缩');
  assertDecl(lab[0], 'min-width', '0');

  const openRing = rules.filter((r) => anySel(r, /^\.csel\.open>\.csel-face$/));
  assert.equal(openRing.length, 0, '07-flows 不得保留 .csel.open>.csel-face 打开态包边规则');

  const focusVisible = findRules(rules, '.csel>.csel-face:focus-visible');
  assert.equal(focusVisible.length, 1, '07-flows 应保留 .csel>.csel-face:focus-visible 键盘焦点环');
  noForce(focusVisible[0]);
  assert.ok(/0 0 0 2px var\(--accent-soft\)/.test(declValue(focusVisible[0].body, 'box-shadow') || ''),
    ':focus-visible 键盘焦点环应保留 box-shadow 状态环');
});

test('2) 05d 无 #tab-set .ws-row-ctl .csel-face 特例，dock 下拉只留尺寸', () => {
  const rules = rulesOf('css/05d-chrome.css');
  const legacy = rules.filter((r) => anySel(r, /^#tab-set \.ws-row-ctl \.csel-face(?:$|[:.\s])/));
  assert.equal(legacy.length, 0, '05d 不得残留 #tab-set .ws-row-ctl .csel-face 特例或 hover 覆盖');

  const dock = findRules(rules, '.dock .csel>span.csel-face');
  assert.equal(dock.length, 1, '05d 应保留 1 条 .dock .csel>span.csel-face 尺寸规则');
  const d = dock[0];
  noForce(d);
  for (const prop of ['border', 'border-color', 'border-radius', 'background', 'background-color', 'box-shadow']) {
    assert.equal(declValue(d.body, prop), null, '.dock .csel>span.csel-face 不得包含外观属性 ' + prop);
  }
  assertDecl(d, 'height', '28px');
  assertDecl(d, 'min-height', '28px');
  assertDecl(d, 'padding', '0 8px');
  assertDecl(d, 'gap', '6px');
  assertDecl(d, 'font-size', '12px');

  const wsSelect = findRules(rules, '.ws-row-ctl>select');
  assert.equal(wsSelect.length, 1, '05d 应恰好有 1 条 .ws-row-ctl>select 规则');
  assertDecl(wsSelect[0], 'min-width', '180px', '.ws-row-ctl>select 保留 180px');
  const wsCsel = findRules(rules, '.ws-row-ctl>.csel');
  assert.equal(wsCsel.length, 1, '05d 应恰好有 1 条 .ws-row-ctl>.csel 规则');
  assertDecl(wsCsel[0], 'min-width', '0', '.ws-row-ctl>.csel 紧凑宽度不再 180px');
  for (const r of rules.filter((rule) => anySel(rule, /^\.ws-row-ctl\b.*\.csel(?:$|[\s:.#>])/))) {
    assert.equal(/\bmin-width\s*:\s*180px\b/.test(r.body), false,
      '.ws-row-ctl .csel 不得残留 min-width:180px：' + r.selector);
  }
});

test('3) 14-detail-c / 08b 的 .csel-face 无胶囊白底实底边框，保留状态环与 .risky 红边', () => {
  const detail = rulesOf('css/14-detail-c.css');
  const detailFaces = detail.filter((r) => anySel(r, /\.csel-face(?![\w-])/));
  assert.ok(detailFaces.length >= 3, '14-detail-c .csel-face 规则解析异常');
  for (const r of detailFaces) {
    noForce(r);
    assert.equal(/--pill-bg|--pill-hover|var\(--btn\)/.test(r.body), false,
      '14-detail-c .csel-face 不得含胶囊底/白底：' + r.selector + ' { ' + r.body.trim() + ' }');
    assert.equal(/\bborder(?:-[a-z]+)?\s*:[^;]*\b1px\s+solid\b/.test(r.body), false,
      '14-detail-c .csel-face 不得含 1px solid 边框：' + r.selector);
  }
  const detailBase = findRules(detail, '.modal.anidetail.dl-c .dlrnav-season .csel>.csel-face');
  assert.equal(detailBase.length, 1, '缺少详情页季节下拉基类规则');
  for (const prop of ['background', 'background-color', 'border', 'border-color']) {
    assert.equal(declValue(detailBase[0].body, prop), null, '详情页季节下拉基类不得包含 ' + prop);
  }
  assertDecl(detailBase[0], 'min-height', '28px');
  assertDecl(detailBase[0], 'height', '28px');

  const inter = rulesOf('css/08b-interactions2.css');
  const interFaces = inter.filter((r) => anySel(r, /\.csel-face(?![\w-])/));
  assert.ok(interFaces.length >= 2, '08b .csel-face 规则解析异常');
  for (const r of interFaces) {
    noForce(r);
    assert.equal(/--pill-bg|--pill-hover|var\(--btn\)/.test(r.body), false,
      '08b .csel-face 不得含胶囊底/白底：' + r.selector + ' { ' + r.body.trim() + ' }');
    if (anySel(r, /\.risky/)) {
      assert.ok(/\bborder\s*:\s*1px\s+solid\s+var\(--danger-line\)/.test(r.body),
        '.risky 状态应保留 1px solid var(--danger-line) 红边：' + r.selector);
    } else {
      assert.equal(/\bborder(?:-[a-z]+)?\s*:[^;]*\b1px\s+solid\b/.test(r.body), false,
        '08b 非 .risky 的 .csel-face 不得含 1px solid 边框：' + r.selector);
    }
  }
  const interBase = findRules(inter, '.btcachebox .field .csel>.csel-face');
  assert.equal(interBase.length, 1, '08b 应保留 1 条 btcachebox .csel-face 尺寸规则');
  const ib = interBase[0];
  for (const prop of ['background', 'background-color', 'border', 'border-color', 'box-shadow']) {
    assert.equal(declValue(ib.body, prop), null, '08b .csel-face 基础规则不得包含 ' + prop);
  }
  assertDecl(ib, 'height', '32px');
  assertDecl(ib, 'min-height', '32px');
  assertDecl(ib, 'padding', '0 9px');
  assertDecl(ib, 'font-size', '12.5px');

  const risky = interFaces.filter((r) => anySel(r, /\.risky/));
  assert.ok(risky.length >= 1, '08b 应保留 .risky 红边规则');
});

test('4) 05c 按钮/标签页回退弱底无阴影，无 ID 外观覆盖，02-library 无重复规则块', () => {
  const controls = rulesOf('css/05c-controls.css');
  const WEAK = /^(?:transparent|rgba\(\s*128\s*,\s*140\s*,\s*155\s*,\s*\.14\s*\))$/;
  const tabsRe = /\.(?:cloudtab|storetab)(?![\w-])/;

  const hasAll = (r, sels) => sels.every((s) => ruleHasSel(r, s));
  const secondary = controls.filter((r) => hasAll(r, ['button', 'button.ghost', 'label.filebtn']));
  assert.ok(secondary.length >= 1, '05c 缺少 button, button.ghost, label.filebtn 共用基础规则');
  for (const r of secondary) {
    noForce(r);
    assert.equal(r.body.includes('--seg-thumb'), false,
      '05c button/ghost/filebtn 基础规则不得含 --seg-thumb：' + r.selector);
    assert.ok(WEAK.test(declValue(r.body, 'background') || ''),
      '05c button/ghost/filebtn 基础背景应为弱底或透明：' + declValue(r.body, 'background'));
    assertDecl(r, 'box-shadow', 'none');
  }
  const secondaryHover = controls.filter((r) =>
    hasAll(r, ['button:hover:not(:disabled)', 'button.ghost:hover:not(:disabled)', 'label.filebtn:hover']));
  assert.ok(secondaryHover.length >= 1, '05c 缺少 button/ghost/filebtn 共用 hover 规则');
  for (const r of secondaryHover) {
    noForce(r);
    assert.equal(r.body.includes('--seg-thumb'), false, '05c 次级按钮 hover 不得含 --seg-thumb');
    assert.ok(/^(?:rgba\(\s*128\s*,\s*140\s*,\s*155\s*,\s*\.22\s*\)|var\(--hover\)|transparent)$/.test(
      declValue(r.body, 'background') || ''),
    '05c 次级按钮 hover 应为弱 hover 底或 var(--hover)');
    assertDecl(r, 'box-shadow', 'none');
  }

  const mini = findRules(controls, 'button.mini');
  assert.equal(mini.length, 1, '05c 应恰好有 1 条 button.mini 基础规则');
  noForce(mini[0]);
  assert.equal(mini[0].body.includes('--seg-thumb'), false, 'button.mini 不得含 --seg-thumb');
  assert.ok(WEAK.test(declValue(mini[0].body, 'background') || ''),
    'button.mini 背景应为弱底或透明：' + declValue(mini[0].body, 'background'));
  assertDecl(mini[0], 'box-shadow', 'none');
  const miniHover = findRules(controls, 'button.mini:hover:not(:disabled)');
  assert.ok(miniHover.length >= 1, '缺少 button.mini:hover 规则');
  assert.equal(miniHover[0].body.includes('--seg-thumb'), false, 'button.mini:hover 不得含 --seg-thumb');

  const tabBase = controls.filter((r) => hasAll(r, ['.libhead .cloudtab', '.libhead .storetab']) &&
    !anySel(r, /:(?:hover|disabled|focus)\b/));
  assert.ok(tabBase.length >= 1, '05c 缺少 .libhead .cloudtab/.storetab 共用基础规则');
  for (const r of tabBase) {
    noForce(r);
    assert.equal(r.body.includes('--seg-thumb'), false, 'cloudtab/storetab 基础规则不得含 --seg-thumb');
    assertDecl(r, 'background', 'transparent');
    assertDecl(r, 'box-shadow', 'none');
    assertDecl(r, 'height', '32px');
    assertDecl(r, 'border-radius', 'var(--radius-sm)');
    assertDecl(r, 'corner-shape', 'squircle');
  }
  const tabHover = controls.filter((r) =>
    hasAll(r, ['.libhead .cloudtab:hover:not(.on):not(:disabled)', '.libhead .storetab:hover:not(.on):not(:disabled)']));
  assert.ok(tabHover.length >= 1, '05c 缺少 cloudtab/storetab 共用 hover 浅底规则');
  for (const r of tabHover) {
    noForce(r);
    assert.equal(r.body.includes('--seg-thumb'), false, 'cloudtab/storetab hover 不得含 --seg-thumb');
    assert.ok(/^(?:rgba\(\s*128\s*,\s*140\s*,\s*155\s*,\s*\.12\s*\)|var\(--hover\))$/.test(
      declValue(r.body, 'background') || ''), 'cloudtab/storetab hover 应为浅底');
    assertDecl(r, 'box-shadow', 'none');
  }
  const tabRules = controls.filter((r) => anySel(r, tabsRe));
  assert.ok(tabRules.length >= 3, '05c cloudtab/storetab 规则解析异常');
  for (const r of tabRules) {
    noForce(r);
    assert.equal(r.body.includes('--seg-thumb'), false,
      '05c cloudtab/storetab 规则不得残留 --seg-thumb：' + r.selector);
  }

  const upload = controls.filter((r) => anySel(r, /#uploadDefaultStoreBtn/));
  assert.equal(upload.length, 0, '05c 不得保留 #uploadDefaultStoreBtn（含 #tab-lib 前缀）的 ID 级外观覆盖');

  const libRules = rulesOf('css/02-library.css');
  const dupTabBlocks = libRules.filter((r) => anySel(r,
    /^(?:\.libhead )?\.(?:cloudtab|storetab)(?:\s+(?:svg|span))?$/));
  assert.equal(dupTabBlocks.length, 0,
    '02-library 不得再保留与 05c 重复的 .libhead .cloudtab/.storetab 基础规则块：' +
    dupTabBlocks.map((r) => r.selector).join(' | '));
  const libTabAll = libRules.filter((r) => anySel(r, tabsRe));
  for (const r of libTabAll) {
    assert.equal(/\b(?:min-height|height|border-radius|background|box-shadow)\s*:/.test(r.body), false,
      '02-library 的 cloudtab/storetab 仅可保留状态辅助，不得重复外观/尺寸：' + r.selector);
  }
});

test('5) 08c .onbar .storetab 去 999px 胶囊，统一 radius-sm+squircle 透明无阴影', () => {
  const rules = rulesOf('css/08c-online.css');
  const onStore = rules.filter((r) => anySel(r, /^\.onbar \.storetab(?:$|[\s:.#>])/));
  assert.ok(onStore.length >= 2, '08c .onbar .storetab 规则解析异常');
  for (const r of onStore) {
    noForce(r);
    assert.equal(/\b999px\b/.test(r.body), false,
      '.onbar .storetab 不得残留 999px 胶囊：' + r.selector);
    assert.equal(r.body.includes('--seg-thumb'), false,
      '.onbar .storetab 不得含 --seg-thumb：' + r.selector);
  }
  const base = findRules(rules, '.onbar .storetab');
  assert.equal(base.length, 1, '08c 应恰好有 1 条 .onbar .storetab 基础规则');
  const b = base[0];
  assertDecl(b, 'background', 'transparent');
  assertDecl(b, 'box-shadow', 'none');
  assertDecl(b, 'border-radius', 'var(--radius-sm)');
  assertDecl(b, 'corner-shape', 'squircle');
  assertDecl(b, 'height', '32px');
  const hover = findRules(rules, '.onbar .storetab:hover:not(:disabled)');
  assert.equal(hover.length, 1, '08c 应恰好有 1 条 .onbar .storetab:hover 规则');
  noForce(hover[0]);
  assert.ok(/^(?:var\(--hover\)|rgba\(128,140,155,\.12\))$/.test(
    (declValue(hover[0].body, 'background') || '').replace(/\s+/g, '')),
  '.onbar .storetab:hover 应为浅底');
  assertDecl(hover[0], 'box-shadow', 'none');
});

test('6) B3 按钮关键契约仍成立：danger 无实底红框，ghost/filebtn 与 iconbtn 无壳', () => {
  const controls = rulesOf('css/05c-controls.css');
  const chrome = read('css/05d-chrome.css');
  const inter = rulesOf('css/08b-interactions2.css');
  const rules = controls.concat(rulesOf('css/05d-chrome.css'));

  assert.equal(/\bsl-switch\b/.test(read('css/05c-controls.css') + '\n' + chrome), false,
    '05c/05d 不得混入 sl-switch');

  const globalDanger = rules.filter((r) =>
    splitSelector(r.selector).some((s) => /^button\.danger(?![A-Za-z0-9_-])/.test(normSel(s))));
  assert.ok(globalDanger.length >= 2, '应存在 button.danger 基础与 hover 规则');
  const baseDanger = globalDanger.find((r) =>
    splitSelector(r.selector).some((s) => /^button\.danger(?![A-Za-z0-9_-])$/.test(normSel(s))));
  assert.ok(baseDanger, '缺少全局 button.danger 基础规则');
  assert.ok(/color\s*:\s*var\(--danger\)/.test(baseDanger.body), 'button.danger 应为柔红文字 var(--danger)');

  const hasForbiddenDangerBg = (body) => {
    const re = /background(?:-color)?\s*:\s*([^;]+)/g;
    let m;
    while ((m = re.exec(body))) {
      const v = m[1].trim();
      if (v === 'transparent' || /^var\(--b3-/.test(v)) continue;
      if (/color-mix\(/.test(v) && /transparent/i.test(v)) continue;
      if (/var\(--danger(?:-soft)?\)|#[dD][cC]2626|\bred\b/.test(v)) return true;
    }
    return false;
  };
  for (const r of globalDanger) {
    noForce(r);
    assert.equal(hasForbiddenDangerBg(r.body), false,
      'button.danger 不得有实底/柔红底：' + r.selector + ' { ' + r.body.trim() + ' }');
    assert.equal(/\bborder(?:-[a-z]+)?\s*:[^;]*(?:var\(--danger(?:-line)?\)|#[dD][cC]2626|\bred\b)/.test(r.body), false,
      'button.danger 不得有红边框：' + r.selector + ' { ' + r.body.trim() + ' }');
  }

  const buttonRules = rules.filter((r) =>
    splitSelector(r.selector).some((s) => /\bbutton\b|label\.filebtn(?![\w-])/.test(normSel(s))));
  assert.ok(buttonRules.length >= 10, '05c/05d 按钮规则解析异常');
  for (const r of buttonRules) {
    assert.equal(/\bborder-radius\s*:\s*4px\b/.test(r.body), false, '按钮规则不得残留 4px 方角：' + r.selector);
    assert.equal(/\bcorner-shape\s*:\s*round\b/.test(r.body), false, '按钮规则不得使用 corner-shape:round：' + r.selector);
  }

  const secondarySkin = controls.filter((r) => {
    const sels = splitSelector(r.selector).map(normSel);
    return sels.includes('button.ghost') && sels.includes('label.filebtn');
  });
  assert.ok(secondarySkin.some((r) =>
    /\bheight\s*:\s*32px\b/.test(r.body) &&
    /\bborder-radius\s*:\s*var\(--radius-sm\)(?=\s*[;}\s]|$)/.test(r.body) &&
    /\bcorner-shape\s*:\s*squircle\b/.test(r.body) &&
    /\bborder\s*:\s*1px\s+solid\s+transparent\b/.test(r.body)
  ), '次级按钮皮肤应保留 32px / var(--radius-sm) / squircle / 1px solid transparent');

  const iconShell = controls.filter((r) =>
    ruleHasSel(r, '.iconbtn') && ruleHasSel(r, 'button.ghost.iconbtn'));
  assert.ok(iconShell.length >= 1, '05c 应保留 iconbtn 无壳规则（单一底座真源）');
  for (const r of iconShell) {
    assertDecl(r, 'background', 'transparent');
    assertDecl(r, 'box-shadow', 'none');
    assertDecl(r, 'border', '1px solid transparent');
  }
  const interIcon = inter.filter((r) => anySel(r, /(?:^|\s)\.iconbtn(?:$|[\s:.#>])/));
  assert.equal(interIcon.length, 0,
    '08b 不得再重复定义 .iconbtn 尺寸/皮肤（以 05c 为真源）：' +
    interIcon.map((r) => r.selector).join(' | '));
});

test('7) 审计补充：状态栏路径框/mfoot提示条/onsrc/详情开态环统一', () => {
  const chrome = rulesOf('css/05d-chrome.css');
  const pb = findRules(chrome, '.statusbar .sbpathbox')
    .find((r) => declValue(r.body, 'border-radius') !== null);
  assert.ok(pb, '05d 缺少 .statusbar .sbpathbox 外观规则');
  noForce(pb);
  /* 新 UI：一体化分段路径控件——外框走 token 底色 + 1px hair 边线 + 紧凑宽度档位（禁硬编码色值/长条旧宽度） */
  assertDecl(pb, 'background', 'var(--surface-2)');
  assertDecl(pb, 'border', '1px solid var(--hair)');
  assertDecl(pb, 'box-shadow', 'none');
  assertDecl(pb, 'border-radius', 'var(--radius-sm)');
  assertDecl(pb, 'corner-shape', 'squircle');
  assert.equal((declValue(pb.body, 'width') || '').replace(/\s+/g, ''), 'clamp(260px,28vw,360px)',
    '状态栏路径框应收敛到紧凑宽度档位 clamp(260px,28vw,360px)');
  const pbWidths = chrome.filter((r) => normSel(r.selector) === '.statusbar .sbpathbox' &&
    declValue(r.body, 'width') !== null).map((r) => declValue(r.body, 'width').replace(/\s+/g, ''));
  assert.ok(pbWidths.length >= 2, '05d 应保留窄屏宽度降档（≤1100px 第二档位）');
  assert.ok(chrome.some((r) => normSel(r.selector) === '.statusbar .sbpathbox' &&
    declValue(r.body, 'display') === 'none'), '05d 应保留 ≤880px 隐藏策略');
  const focusWithin = findRules(chrome, '.statusbar .sbpathbox:focus-within');
  assert.equal(focusWithin.length, 1, '05d 应恰好有 1 条 .statusbar .sbpathbox:focus-within 规则');
  assert.match(declValue(focusWithin[0].body, 'border-color') || '', /var\(--accent\)/,
    'focus-within 外框应以 accent token 淡描边');
  const divSep = findRules(chrome, '.statusbar .sbp-main .sbp-div');
  assert.equal(divSep.length, 1, '05d 应有 1 条 .sbp-main .sbp-div 分隔线规则');
  assertDecl(divSep[0], 'background', 'var(--hair)');
  assertDecl(divSep[0], 'width', '1px');
  for (const sel of ['.statusbar .sbpathbox .sbp-pick', '.statusbar .sbpathbox .sbp-go']) {
    const matched = findRules(chrome, sel);
    assert.equal(matched.length, 1, '05d 应恰好有 1 条 ' + sel);
    assertDecl(matched[0], 'border-radius', 'var(--radius-sm)', sel);
    assertDecl(matched[0], 'corner-shape', 'squircle', sel);
    assert.equal(/\b999px\b/.test(matched[0].body), false, sel + ' 不得残留 999px');
    assertDecl(matched[0], 'background', 'transparent', sel);
    assertDecl(matched[0], 'box-shadow', 'none', sel);
  }
  const pathRelated = chrome.filter((r) => anySel(r, /^(?:\.statusbar \.sbpathbox|\.statusbar \.sbp-main|body\.dark \.statusbar \.sbpathbox)(?:\s|:|\[|$)/));
  assert.ok(pathRelated.length >= 8, '05d 路径控件规则解析异常');
  for (const r of pathRelated) {
    noForce(r);
    assert.equal(/\b999px\b/.test(r.body), false, '状态栏路径框规则不得残留 999px：' + r.selector);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(r.body), false, '路径框规则不得写死 hex 色值：' + r.selector);
    assert.equal(/\brgba?\(/.test(r.body), false, '路径框规则不得写死 rgba/rgb 色值：' + r.selector);
    const sel = normSel(r.selector);
    if (/:active/.test(sel) && !/disabled/.test(sel)) {
      assert.equal(/\btransform\s*:/.test(r.body), false, ':active 不得写 transform：' + r.selector);
      assertDecl(r, 'background', 'var(--press-bg)', r.selector);
      assertDecl(r, 'transition-duration', '0s', r.selector);
    }
  }
  const darkBox = findRules(chrome, 'body.dark .statusbar .sbpathbox');
  assert.equal(darkBox.length, 1, '05d 应保留暗色 .sbpathbox 覆盖');
  assertDecl(darkBox[0], 'box-shadow', 'none');
  assert.equal(declValue(darkBox[0].body, 'background'), 'var(--surface-2)',
    '暗色状态栏路径框应走 token 底色而非实色');
  assert.equal((declValue(darkBox[0].body, 'background') || '').startsWith('#'), false,
    '暗色状态栏路径框不得为实白底');

  const appearance = rulesOf('css/03-appearance.css');
  const mGhost = findRules(appearance, '.modalbox .mfoot button.ghost');
  assert.equal(mGhost.length, 1, '03 应恰好有 1 条 mfoot ghost 规则');
  assert.ok(/^(?:transparent|rgba\(\s*128\s*,\s*140\s*,\s*155\s*,\s*\.14\s*\))$/.test(
    declValue(mGhost[0].body, 'background') || ''), 'mfoot ghost 应为弱底或透明');
  assertDecl(mGhost[0], 'box-shadow', 'none');
  const mGhostHover = findRules(appearance, '.modalbox .mfoot button.ghost:hover:not(:disabled)');
  assert.equal(mGhostHover.length, 1, '03 应恰好有 1 条 mfoot ghost hover 规则');
  assert.ok(/^(?:transparent|var\(--hover\)|rgba\(\s*128\s*,\s*140\s*,\s*155\s*,\s*\.22\s*\))$/.test(
    declValue(mGhostHover[0].body, 'background') || ''), 'mfoot ghost hover 应为弱 hover 底');
  const mDanger = appearance.filter((r) => anySel(r, /^\.modalbox \.mfoot button\.danger(?:$|:)/));
  assert.ok(mDanger.length >= 3, '03 缺少 mfoot danger 基础/hover/active 规则');
  for (const r of mDanger) {
    noForce(r);
    assert.equal(r.body.includes('--seg-thumb'), false, 'mfoot danger 不得含 --seg-thumb：' + r.selector);
    assertDecl(r, 'box-shadow', 'none');
    const bg = declValue(r.body, 'background') || '';
    const sel = normSel(r.selector);
    if (/:hover/.test(sel)) {
      assert.ok(/^(?:transparent|color-mix\([\s\S]*transparent[\s\S]*\))$/.test(bg),
        'mfoot danger hover 仅可为透明或柔红雾底：' + bg);
    } else if (/:active/.test(sel)) {
      assert.ok(/^(?:transparent|var\(--press-bg\)|color-mix\([\s\S]*transparent[\s\S]*\))$/.test(bg),
        'mfoot danger active 背景不合规：' + bg);
    } else {
      assert.equal(bg, 'transparent', 'mfoot danger 基础应为透明底');
      assertDecl(r, 'color', 'var(--danger)');
    }
  }

  const online = rulesOf('css/08c-online.css');
  const onSrc = online.filter((r) => anySel(r, /^\.onbar \.onsrc(?:$|[\s:.#>])/));
  assert.ok(onSrc.length >= 2, '08c .onbar .onsrc 规则解析异常');
  for (const r of onSrc) {
    noForce(r);
    assert.equal(/\b999px\b/.test(r.body), false, '.onbar .onsrc 不得残留 999px：' + r.selector);
  }
  const srcBase = findRules(online, '.onbar .onsrc').find((r) => declValue(r.body, 'border-radius') !== null);
  assert.ok(srcBase, '缺少 .onbar .onsrc 基础规则');
  assertDecl(srcBase, 'border-radius', 'var(--radius-sm)');
  assertDecl(srcBase, 'corner-shape', 'squircle');
  assertDecl(srcBase, 'box-shadow', 'none');
  const srcBg = findRules(online, '.onbar .onsrc').find((r) => declValue(r.body, 'background') !== null);
  assert.ok(srcBg, '缺少 .onbar .onsrc 背景规则');
  assertDecl(srcBg, 'background', 'transparent');
  const srcHover = findRules(online, '.onbar .onsrc:hover:not(:disabled)');
  assert.equal(srcHover.length, 1, '08c 应恰好有 1 条 .onbar .onsrc:hover 规则');
  assert.ok(/^(?:var\(--hover\)|rgba\(128,140,155,\.12\))$/.test(
    (declValue(srcHover[0].body, 'background') || '').replace(/\s+/g, '')), '.onbar .onsrc:hover 应为浅底');

  const detail = rulesOf('css/14-detail-c.css');
  const detailOpen = findRules(detail, '.modal.anidetail.dl-c .dlrnav-season .csel.open>.csel-face');
  assert.equal(detailOpen.length, 0,
    '14-detail-c 不得保留 .csel.open>.csel-face 打开态包边规则：' +
    detailOpen.map((r) => r.selector).join(' | '));
  const flows = rulesOf('css/07-flows.css');
  const flowsOpen = flows.filter((r) => anySel(r, /\.csel\.open>\.csel-face$/));
  assert.equal(flowsOpen.length, 0,
    '07-flows 不得保留 .csel.open>.csel-face 打开态包边规则（仅 .cv 旋转保留）：' +
    flowsOpen.map((r) => r.selector).join(' | '));
});

test('9) 07-flows .csel-pop 为 Catalyst 玻璃分组，选项/选中/分组为紧凑规格', () => {
  const rules = rulesOf('css/07-flows.css');
  const popRules = rules.filter((r) => anySel(r, /^\.csel-pop(?:$|[\s:.#>])/));
  assert.ok(popRules.length >= 2, '07-flows .csel-pop 规则解析异常');
  for (const r of popRules) {
    noForce(r);
    assert.equal(/rgba\(\s*24\s*,\s*25\s*,\s*29/.test(r.body), false,
      '.csel-pop 不得残留旧深色 rgba 底：' + r.selector);
  }
  const oldLight = rules.filter((r) => anySel(r, /^body:not\(\.dark\) \.csel-pop$/));
  assert.equal(oldLight.length, 0, '07-flows 不得保留已删除的 body:not(.dark) .csel-pop 覆盖');

  const pop = findRules(rules, '.csel-pop').filter((r) => declValue(r.body, 'border-radius') !== null);
  assert.equal(pop.length, 1, '07-flows 应恰好有 1 条 .csel-pop 外观基础规则');
  const p = pop[0];
  noForce(p);
  assertDecl(p, '--pop-pad', '4px');
  assertDecl(p, 'padding', 'var(--pop-pad)');
  assertDecl(p, 'gap', '2px');
  assertDecl(p, 'border-radius', 'var(--radius)');
  assertDecl(p, 'corner-shape', 'squircle');
  assert.equal((declValue(p.body, 'background') || '').replace(/\s+/g, ''),
    'color-mix(insrgb,var(--surface-3)76%,transparent)', '.csel-pop 背景应为 surface-3 76% color-mix');
  assertDecl(p, 'border', '1px solid var(--hair)');
  assertDecl(p, 'box-shadow', 'var(--shadow-float)');
  assert.equal((declValue(p.body, 'backdrop-filter') || '').replace(/\s+/g, ' '),
    'blur(24px) saturate(1.15)', '.csel-pop backdrop-filter 应为 blur(24px) saturate(1.15)');
  assert.equal((declValue(p.body, '-webkit-backdrop-filter') || '').replace(/\s+/g, ' '),
    'blur(24px) saturate(1.15)', '.csel-pop -webkit-backdrop-filter 应为 blur(24px) saturate(1.15)');

  const opt = findRules(rules, '.csel-opt');
  assert.equal(opt.length, 1, '07-flows 应恰好有 1 条 .csel-opt 基础规则');
  noForce(opt[0]);
  assertDecl(opt[0], 'height', '32px');
  assertDecl(opt[0], 'min-height', '32px');
  assertDecl(opt[0], 'padding', '0 10px');

  const sel = findRules(rules, '.csel-opt.sel');
  assert.equal(sel.length, 1, '07-flows 应恰好有 1 条 .csel-opt.sel 规则');
  noForce(sel[0]);
  assertDecl(sel[0], 'background', 'var(--row-hover)');
  assertDecl(sel[0], 'font-weight', '600');
  assert.equal(sel[0].body.includes('--nav-active-bg'), false, '.csel-opt.sel 不应再用 --nav-active-bg');

  const grp = findRules(rules, '.csel-grp');
  assert.equal(grp.length, 1, '07-flows 应恰好有 1 条 .csel-grp 规则');
  noForce(grp[0]);
  assertDecl(grp[0], 'padding', '6px 10px 4px');
  assertDecl(grp[0], 'font-size', '11px');
  assertDecl(grp[0], 'font-weight', '600');
  assertDecl(grp[0], 'color', 'var(--sub)');
  assertDecl(grp[0], 'letter-spacing', '.02em');
});

test('9) 按钮三档尺寸表（24/28/32）与焦点环 token 收敛', () => {
  const controls = rulesOf('css/05c-controls.css');
  const inter = rulesOf('css/08b-interactions2.css');
  const hasAll = (r, sels) => sels.every((s) => ruleHasSel(r, s));

  const base = controls.filter((r) => hasAll(r, ['button', 'button.ghost', 'label.filebtn']) &&
    declValue(r.body, 'height') !== null);
  assert.equal(base.length, 1, '05c 应有且仅有 1 条 button/ghost/filebtn 默认 32 档基础规则');
  noForce(base[0]);
  assertDecl(base[0], 'height', '32px', '默认档高度');
  assertDecl(base[0], 'padding', '0 13px', '默认档内边距');
  assertDecl(base[0], 'font-size', '12.5px', '默认档字号');
  assertDecl(base[0], 'font-weight', '600', '默认档字重');
  assertDecl(base[0], 'border-radius', 'var(--radius-sm)', '默认档圆角');
  assertDecl(base[0], 'corner-shape', 'squircle', '默认档 squircle');
  assertDecl(base[0], 'color', 'var(--ink)', '默认档字色');

  const small = findRules(controls, 'button.small');
  assert.equal(small.length, 1, '05c 应有且仅有 1 条 button.small 28 档规则');
  noForce(small[0]);
  assertDecl(small[0], 'height', '28px', 'small 档高度');
  assertDecl(small[0], 'padding', '0 11px', 'small 档内边距');
  assertDecl(small[0], 'font-size', '12px', 'small 档字号');
  assertDecl(small[0], 'border-radius', 'var(--radius-sm)');
  assertDecl(small[0], 'corner-shape', 'squircle');
  const wsSmall = controls.filter((r) => anySel(r, /^\.ws-row-ctl button\.small$/));
  assert.equal(wsSmall.length, 0, '.ws-row-ctl button.small 不得再写死 32px 覆盖 small 档');

  const mini = findRules(controls, 'button.mini');
  assert.equal(mini.length, 1, '05c 应有且仅有 1 条 button.mini 24 档规则');
  noForce(mini[0]);
  assertDecl(mini[0], 'height', '24px', 'mini 档高度');
  assertDecl(mini[0], 'padding', '0 9px', 'mini 档内边距');
  assertDecl(mini[0], 'font-size', '11.5px', 'mini 档字号');
  assertDecl(mini[0], 'border-radius', 'var(--radius-sm)');
  assertDecl(mini[0], 'corner-shape', 'squircle');

  const iconBase = controls.filter((r) => ruleHasSel(r, 'button.iconbtn') && ruleHasSel(r, '.iconbtn'));
  assert.equal(iconBase.length, 1, '05c 应有且仅有 1 条 iconbtn 单一底座规则');
  noForce(iconBase[0]);
  assertDecl(iconBase[0], 'width', '32px', 'iconbtn 宽度');
  assertDecl(iconBase[0], 'height', '32px', 'iconbtn 高度');
  assertDecl(iconBase[0], 'padding', '0', 'iconbtn 无横向内边距');
  assertDecl(iconBase[0], 'border-radius', 'var(--radius-sm)');
  assertDecl(iconBase[0], 'corner-shape', 'squircle');
  assertDecl(iconBase[0], 'color', 'var(--ink-2)', 'iconbtn 静止字色');

  const primaryRules = controls.filter((r) => anySel(r, /^button\.primary(?:$|:)/));
  assert.ok(primaryRules.length >= 3, '05c 应保留 primary 基础/hover/active 规则');
  for (const r of primaryRules) {
    noForce(r);
    assert.equal(/\b999px\b/.test(r.body), false, 'primary 不再使用胶囊圆角：' + r.selector);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(r.body), false, 'primary 不得写死 hex 色值：' + r.selector);
  }
  const primaryBase = findRules(controls, 'button.primary');
  assert.equal(primaryBase.length, 1, '05c 应恰好有 1 条 button.primary 基础规则');
  assertDecl(primaryBase[0], 'background', 'var(--pri-bg)');
  assertDecl(primaryBase[0], 'color', 'var(--pri-ink)');
  assertDecl(primaryBase[0], 'border-radius', 'var(--radius-sm)');
  assertDecl(primaryBase[0], 'corner-shape', 'squircle');
  const primaryActive = findRules(controls, 'button.primary:active:not(:disabled)');
  assert.equal(primaryActive.length, 1, '05c 应保留 primary 按压态');
  assertDecl(primaryActive[0], 'transition-duration', '0s');
  assert.equal(/\btransform\s*:/.test(primaryActive[0].body), false, 'primary :active 不得位移');

  const dangerBase = findRules(controls, 'button.danger');
  assert.equal(dangerBase.length, 1, '05c 应恰好有 1 条 button.danger 基础规则');
  assertDecl(dangerBase[0], 'border-radius', 'var(--radius-sm)');
  assertDecl(dangerBase[0], 'corner-shape', 'squircle');
  assertDecl(dangerBase[0], 'color', 'var(--danger)');

  const saveBarBtn = controls.filter((r) => anySel(r, /^#saveBar button$/));
  assert.equal(saveBarBtn.length, 1, '05c 应保留 #saveBar button 尺寸规则');
  assertDecl(saveBarBtn[0], 'height', '32px', '#saveBar button 收回 32 档');
  assertDecl(saveBarBtn[0], 'padding', '0 13px', '#saveBar button 与默认档一致');

  for (const sel of ['.seg button:focus-visible', '.dlm-vol:focus-visible', '.dlm-fmt:focus-visible']) {
    const focus = findRules(inter, sel);
    assert.equal(focus.length, 1, '08b 应恰好有 1 条 ' + sel);
    noForce(focus[0]);
    assertDecl(focus[0], 'box-shadow', 'var(--focus-ring)', sel + ' 焦点环');
    assert.equal(/\boutline\s*:\s*\d/.test(focus[0].body), false, sel + ' 不得自造 outline 焦点环');
  }
  const rtFocus = findRules(inter, '.rtsearch:focus-within');
  assert.equal(rtFocus.length, 1, '08b 应恰好有 1 条 .rtsearch:focus-within');
  assertDecl(rtFocus[0], 'box-shadow', 'var(--focus-ring)', '.rtsearch:focus-within 焦点环');
  for (const r of inter) {
    noForce(r);
    if (/:focus-visible/.test(r.selector)) {
      assert.equal(/\boutline\s*:\s*\d/.test(r.body), false, '08b focus-visible 不得自造 outline：' + r.selector);
    }
  }

  const tabOn = findRules(controls, '.libhead .cloudtab.on').concat(findRules(controls, '.libhead .storetab.on'));
  assert.ok(tabOn.length >= 2, '05c 应保留 cloudtab/storetab 选中态皮肤');
  for (const r of rulesOf('css/08b-interactions2.css')) {
    assert.equal(anySel(r, /^\.libhead \.(?:cloudtab|storetab)\.on$/), false,
      '08b 不得再重复定义 libhead 页签选中态皮肤：' + r.selector);
  }
});

test('8) 变更 CSS 与本测试文件均不含层叠强制词', () => {
  const changed = [
    'css/02-library.css', 'css/05c-controls.css', 'css/05d-chrome.css',
    'css/07-flows.css', 'css/08b-interactions2.css', 'css/08c-online.css',
    'css/14-detail-c.css',
  ];
  for (const rel of changed) {
    assert.equal(read(rel).includes(CASCADE_FORCE), false, rel + ' 不得含层叠强制词');
  }
  assert.equal(read('controls-unify.test.js').includes(CASCADE_FORCE), false,
    'controls-unify.test.js 不得出现层叠强制词字面量');
});
