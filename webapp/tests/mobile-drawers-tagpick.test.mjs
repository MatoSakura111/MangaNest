import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const CSS_DRAWERS = path.join(
  repoRoot, 'webapp', 'web-shim', 'mobile', 'css', '02b-controls-drawers.css',
);
const CSS_PAGES = path.join(
  repoRoot, 'webapp', 'web-shim', 'mobile', 'css', '04-pages.css',
);
const MARKER_DRAWERS = '/* Queue drawer #qdrawer / floating queue ball .qball (mobile)';
const MARKER_TAGPICK = '/* ---------- Tag pick page (.modal.tagpick): phone layout';

const read = (p) => fs.readFileSync(p, 'utf8');

function sectionAfter(text, marker, file) {
  const i = text.indexOf(marker);
  assert.ok(i >= 0, `${path.basename(file)} 缺少锚点注释：${marker}`);
  return text.slice(i);
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function assertBracesBalanced(css, file) {
  const s = stripComments(css);
  let depth = 0;
  for (const ch of s) {
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      assert.ok(depth >= 0, `${path.basename(file)} 括号提前闭合`);
    }
  }
  assert.equal(depth, 0, `${path.basename(file)} 花括号未配对`);
}

function normSelector(sel) {
  return sel.replace(/\s+/g, ' ').trim();
}

// Returns selector blocks from a CSS snippet (ignores comments; skips @-rule headers).
function cssBlocks(snippet) {
  const s = stripComments(snippet);
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(s))) {
    const rawSel = m[1];
    const selector = normSelector(rawSel);
    if (!selector || selector.startsWith('@')) continue;
    const selectors = selector.split(',').map(normSelector).filter(Boolean);
    out.push({ selectors, body: m[2], rawSelector: selector });
  }
  return out;
}

function assertAllSectionsPrefixed(snippet, file) {
  const blocks = cssBlocks(snippet);
  assert.ok(blocks.length > 0, `${path.basename(file)} 新增区段没有任何规则`);
  for (const b of blocks) {
    for (const sel of b.selectors) {
      assert.match(
        sel,
        /^body\.mh-web\.mh-mobile(\.mh-phone)?[\s.#[:>\[]/,
        `${path.basename(file)} 选择器必须以 body.mh-web.mh-mobile 开头：${sel}`,
      );
    }
  }
}

test('changed mobile CSS files obey hard red lines', () => {
  for (const file of [CSS_DRAWERS, CSS_PAGES]) {
    const css = read(file);
    const name = path.basename(file);
    assert.ok(!css.includes('!important'), `${name} 含 !important`);
    assert.ok(
      !/background-color\s*:\s*transparent/i.test(css),
      `${name} 含 background-color: transparent`,
    );
    assert.ok(
      !/scrollbar-width\s*:\s*thin/i.test(css),
      `${name} 含 scrollbar-width: thin`,
    );
    assert.ok(
      !/addEventListener\s*\(\s*['"]keydown['"]/.test(css),
      `${name} 含 keydown 监听`,
    );
    assert.ok(
      !/(?<![\w$.])fetch\s*\(/.test(css),
      `${name} 含裸 fetch(`,
    );
    assertBracesBalanced(css, file);
  }
});

test('new rules use only z-index variables, never bare numbers', () => {
  const sections = [
    sectionAfter(read(CSS_DRAWERS), MARKER_DRAWERS, CSS_DRAWERS),
    sectionAfter(read(CSS_PAGES), MARKER_TAGPICK, CSS_PAGES),
  ];
  for (const section of sections) {
    assert.ok(
      !/(?<!-)z-index\s*:\s*-?\d+/i.test(section),
      '新增区段含裸数字 z-index',
    );
  }
  const drawerSection = sections[0];
  assert.match(drawerSection, /z-index:\s*var\(--z-qdrawer\)/);
  assert.match(drawerSection, /z-index:\s*var\(--z-fab\)/);
});

test('queue drawer #qdrawer and .qball have mobile-adapted rules', () => {
  const css = read(CSS_DRAWERS);
  const section = sectionAfter(css, MARKER_DRAWERS, CSS_DRAWERS);
  assertAllSectionsPrefixed(section, CSS_DRAWERS);

  const blocks = cssBlocks(section);
  const bySel = (re) => blocks.filter((b) => b.selectors.some((s) => re.test(s)));

  assert.ok(
    bySel(/^body\.mh-web\.mh-mobile #qdrawer$/).length > 0,
    '缺少 #qdrawer 手机定位规则',
  );
  const drawerRule = bySel(/^body\.mh-web\.mh-mobile #qdrawer$/)[0].body;
  assert.match(drawerRule, /left:\s*0/);
  assert.match(drawerRule, /right:\s*0/);
  assert.match(drawerRule, /bottom:\s*0/);
  assert.match(drawerRule, /width:\s*100%/);
  assert.match(drawerRule, /max-width:\s*100%/);

  const inner = bySel(/^body\.mh-web\.mh-mobile #qdrawer \.qdrawer-in$/);
  assert.ok(inner.length > 0, '缺少 #qdrawer .qdrawer-in 手机规则');
  assert.match(inner[0].body, /max-height:\s*72dvh/);
  assert.match(inner[0].body, /width:\s*100%/);
  assert.match(inner[0].body, /border-radius:\s*20px 20px 0 0/);

  const closeRules = bySel(/^body\.mh-web\.mh-mobile #qdrawer #qClose$/);
  assert.ok(closeRules.length > 0, '缺少 #qClose 触控尺寸规则');
  assert.match(closeRules[0].body, /min-height:\s*44px/);
  assert.match(closeRules[0].body, /min-width:\s*44px/);

  const rowBtn = bySel(/^body\.mh-web\.mh-mobile #qdrawer #queueBox \.qacts button\.small$/);
  assert.ok(rowBtn.length > 0, '缺少队列行按钮触控规则');
  // 触控下限统一 44px（40px 低于手指命中阈值，用户点不中队列行按钮）。
  assert.match(rowBtn[0].body, /min-height:\s*44px/);

  // qball must stay reachable (it is the only manual opener of #qdrawer on mobile).
  const ball = bySel(/^body\.mh-web\.mh-mobile \.qball$/);
  assert.ok(ball.length > 0, '缺少 .qball 手机规则');
  assert.match(ball[0].body, /width:\s*44px/);
  assert.match(ball[0].body, /height:\s*44px/);
  assert.doesNotMatch(ball[0].body, /display:\s*none/);
  assert.match(ball[0].body, /var\(--m-nav-h\)/, 'qball 需避让手机底栏');

  // Download page is now a root main tab <section id="tab-dl">; old modal/drawer markup must stay gone.
  const html = read(path.join(repoRoot, 'desktop', 'web', 'index.html'));
  assert.ok(html.includes('id="tab-dl"'), '缺少独立主标签下载页 #tab-dl');
  assert.ok(!html.includes('id="dlpage"'), '旧弹层子页 #dlpage 已移除');
  assert.ok(html.includes('id="queueBox"'), '下载页应包含上传队列 #queueBox');
  assert.ok(!html.includes('id="qball"'), '悬浮下载球 #qball 已移除');
  assert.ok(!html.includes('id="qdrawer"'), '旧队列抽屉 #qdrawer 已移除');
  const queueUi = read(path.join(repoRoot, 'desktop', 'web', 'queue-ui.js'));
  assert.ok(queueUi.includes("dataset.tab === 'dl'") && queueUi.includes('window.MHDLPAGE'), 'queue-ui.js 应驱动主标签 dl 下载页');
});

test('tagpick modal has full phone layout rules in 04-pages.css', () => {
  const css = read(CSS_PAGES);
  const section = sectionAfter(css, MARKER_TAGPICK, CSS_PAGES);
  assertAllSectionsPrefixed(section, CSS_PAGES);
  const blocks = cssBlocks(section);
  const bySel = (re) => blocks.filter((b) => b.selectors.some((s) => re.test(s)));

  const box = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick:not\(\.pd-split\) > \.modalbox$/);
  assert.ok(box.length > 0, '缺少 .tagpick 非停靠态 .modalbox 规则');
  assert.match(box[0].body, /width:\s*100%/);
  assert.match(box[0].body, /max-width:\s*100%/);
  assert.match(box[0].body, /height:\s*100dvh/);
  assert.match(box[0].body, /max-height:\s*none/);
  assert.match(box[0].body, /border-radius:\s*0/);

  // Docked-state modalbox sizing stays with 06-media.css.
  assert.ok(
    bySel(/\.tagpick\.pd-split\s*>?\s*\.modalbox$/).length === 0,
    '04-pages.css 不应写 .tagpick.pd-split .modalbox 尺寸（交给 06-media.css）',
  );

  const head = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick > \.modalbox > \.mhead$/);
  assert.ok(head.length > 0, '缺少 .tagpick .mhead 手机规则');
  assert.match(head[0].body, /min-height:\s*calc\(52px \+ var\(--m-safe-t\)\)/);
  assert.match(head[0].body, /position:\s*relative/);
  assert.match(head[0].body, /pointer-events:\s*auto/);

  const headBtn = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick > \.modalbox > \.mhead button$/);
  assert.ok(headBtn.length > 0, '缺少 .tagpick 头部按钮触控规则');
  assert.match(headBtn[0].body, /min-width:\s*44px/);
  assert.match(headBtn[0].body, /min-height:\s*44px/);

  const headTitle = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick > \.modalbox > \.mhead > b$/);
  assert.ok(headTitle.length > 0, '缺少 .tagpick 标题规则');
  assert.match(headTitle[0].body, /min-width:\s*0/);

  const body = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick > \.modalbox > \.mbody$/);
  assert.ok(body.length > 0, '缺少 .tagpick .mbody 手机规则');
  assert.match(body[0].body, /min-height:\s*0/);
  assert.match(body[0].body, /overflow-y:\s*auto/);
  assert.match(body[0].body, /grid-template-columns:\s*none/);
  assert.match(body[0].body, /padding:\s*10px var\(--m-pad-x\)/);

  const card = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick \.oslistpage \.osrowcard$/);
  assert.ok(card.length > 0, '缺少 .osrowcard 手机规则');
  assert.match(card[0].body, /display:\s*flex/);
  assert.match(card[0].body, /min-height:\s*76px/);
  assert.match(card[0].body, /gap:\s*12px/);
  assert.match(card[0].body, /1px solid var\(--m-border\)/);

  const cov = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick \.oslistpage \.osrowcard \.oscov$/);
  assert.ok(cov.length > 0, '缺少 .oscov 手机规则');
  assert.match(cov[0].body, /width:\s*48px/);
  assert.match(cov[0].body, /height:\s*64px/);

  const info = bySel(/^body\.mh-web\.mh-mobile\.mh-phone \.modal\.tagpick \.oslistpage \.osrowinfo$/);
  assert.ok(info.length > 0, '缺少 .osrowinfo 手机规则');
  assert.match(info[0].body, /flex:\s*1 1 0/);
  assert.match(info[0].body, /min-width:\s*0/);

  // Real DOM generated by tagpick.js matches the selectors above.
  const tagpick = read(path.join(repoRoot, 'desktop', 'web', 'detail', 'tagpick.js'));
  assert.match(tagpick, /className = 'modal tagpick page'/);
  assert.match(tagpick, /class="modalbox"/);
  assert.match(tagpick, /class="osrowcard"/);
  assert.match(tagpick, /class="oscov"/);
  assert.match(tagpick, /class="osrowinfo"/);
});

test('new selectors are not duplicated in other CSS files (Z7) and build order includes both files', () => {
  const cssDir = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'css');
  const desktopCssDir = path.join(repoRoot, 'desktop', 'web', 'css');

  const own = [
    { file: CSS_DRAWERS, marker: MARKER_DRAWERS },
    { file: CSS_PAGES, marker: MARKER_TAGPICK },
  ];
  const ownSelectors = [];
  for (const o of own) {
    const section = sectionAfter(read(o.file), o.marker, o.file);
    for (const b of cssBlocks(section)) {
      for (const s of b.selectors) ownSelectors.push({ sel: s, file: o.file });
    }
  }
  assert.ok(ownSelectors.length > 0);

  const allCssFiles = [
    ...fs.readdirSync(cssDir).filter((f) => f.endsWith('.css')).map((f) => path.join(cssDir, f)),
    ...fs.readdirSync(desktopCssDir).filter((f) => f.endsWith('.css')).map((f) => path.join(desktopCssDir, f)),
  ];
  const map = new Map();
  for (const f of allCssFiles) {
    for (const b of cssBlocks(read(f))) {
      for (const s of b.selectors) {
        if (!map.has(s)) map.set(s, new Set());
        map.get(s).add(path.resolve(f));
      }
    }
  }
  for (const { sel, file } of ownSelectors) {
    const owners = map.get(sel) || new Set();
    const others = [...owners].filter((p) => p !== path.resolve(file));
    assert.equal(
      others.length, 0,
      `选择器 "${sel}" 同时出现在其他 CSS 文件：${others.join(', ')}`,
    );
  }

  // Read-only check that the build concatenates both modules.
  const build = read(path.join(repoRoot, 'tools', 'build_web.ps1'));
  const orderMatch = build.match(/\$MobileCssOrder\s*=\s*@\(([\s\S]*?)\)/);
  assert.ok(orderMatch, 'build_web.ps1 缺少 $MobileCssOrder');
  const order = orderMatch[1];
  assert.ok(order.includes('mobile\\css\\02b-controls-drawers.css'), '$MobileCssOrder 缺 02b-controls-drawers.css');
  assert.ok(order.includes('mobile\\css\\04-pages.css'), '$MobileCssOrder 缺 04-pages.css');
});
