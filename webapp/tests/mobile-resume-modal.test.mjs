import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const libRel = 'webapp/web-shim/mobile/css/03-library.css';
const libCss = read(libRel);
const railResumeSrc = read('desktop/web/rail-resume.js');

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

function parseBlocks(css) {
  const clean = stripComments(css);
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean))) {
    out.push({
      selector: m[1].trim().replace(/\s+/g, ' '),
      body: m[2].trim().replace(/\s+/g, ' '),
    });
  }
  return out;
}

const MARKER = '5b. Progress manager modal';
const markerIdx = libCss.indexOf(MARKER);
const sectionStart = markerIdx >= 0 ? libCss.lastIndexOf('/*', markerIdx) : -1;
const modalSection = sectionStart >= 0 ? libCss.slice(sectionStart) : '';
const modalBlocks = modalSection ? parseBlocks(modalSection) : [];

/* ---------------- 1. section placement & structure ---------------- */

test('rrepmodal section exists at the tail of 03-library.css', () => {
  assert.ok(markerIdx > 0, 'rrepmodal section marker present');
  assert.ok(modalBlocks.length >= 15, `expected >=15 rule blocks, got ${modalBlocks.length}`);
  const resumeIdx = libCss.indexOf('#railResume');
  assert.ok(resumeIdx > 0, '#railResume rules still present');
  assert.ok(resumeIdx < markerIdx, '#railResume rules stay above the new rrepmodal section');
});

test('03-library.css hard red lines', () => {
  assert.equal(libCss.includes('!important'), false, 'no !important');
  assert.equal(libCss.includes('background-color: transparent'), false, 'no background-color: transparent');
  assert.equal(/scrollbar-width\s*:\s*thin/i.test(libCss), false, 'no scrollbar-width: thin');
  assert.equal(/(?<!-)z-index\s*:\s*-?\d/.test(modalSection), false, 'no numeric z-index in new rrepmodal rules');
  assert.equal(
    (stripComments(libCss.slice(0, sectionStart)).match(/(?<!-)z-index\s*:\s*-?\d/g) || []).length,
    1,
    'only the pre-existing z-index declaration stays above the new section',
  );
  assert.equal(/blur\(max\(/.test(libCss), false, 'blur(max( stays out of non-allowlisted mobile css');
});

test('every rrepmodal selector is mobile-scoped and anchored on .rrepmodal', () => {
  assert.ok(modalBlocks.length > 0);
  for (const b of modalBlocks) {
    for (const sel of b.selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      assert.ok(sel.startsWith('body.mh-web.mh-mobile'), `unscoped selector: ${sel}`);
      assert.ok(sel.includes('rrepmodal'), `selector must anchor on .rrepmodal: ${sel}`);
    }
  }
});

test('no 76px input width, no root display override (keeps [hidden] working)', () => {
  assert.equal(/width\s*:\s*76px/.test(modalSection), false, 'desktop 76px input width must be replaced');
  const rootBlocks = modalBlocks.filter((b) => /\.modal\.rrepmodal:not\(\.page\)$/.test(b.selector));
  assert.equal(rootBlocks.length, 1, 'exactly one root scrim rule');
  assert.equal(/\bdisplay\s*:/.test(rootBlocks[0].body), false, 'root rule must not set display');
});

/* ---------------- 2. key rule contracts ---------------- */

test('dialog box is viewport-safe and uses drawer tokens', () => {
  const box = modalBlocks.find((b) => /\.modalbox\.rrepbox$/.test(b.selector));
  assert.ok(box, '.modalbox.rrepbox rule exists');
  assert.match(box.body, /width\s*:\s*min\(100%,\s*420px\)/);
  assert.match(box.body, /max-width\s*:\s*420px/);
  assert.match(box.body, /max-height\s*:\s*min\(84dvh,\s*640px\)/);
  assert.match(box.body, /display\s*:\s*flex/);
  assert.match(box.body, /flex-direction\s*:\s*column/);
  assert.match(box.body, /box-sizing\s*:\s*border-box/);
  assert.match(box.body, /border\s*:\s*1px solid var\(--m-border\)/);
  assert.match(box.body, /background\s*:\s*var\(--m-drawer-bg\)/);
  assert.match(box.body, /box-shadow\s*:\s*none/);
});

test('mbody is the scroll container', () => {
  const body = modalBlocks.find((b) => /> \.mbody$/.test(b.selector));
  assert.ok(body, 'scoped .mbody rule exists');
  assert.match(body.body, /min-height\s*:\s*0/);
  assert.match(body.body, /overflow-y\s*:\s*auto/);
  assert.match(body.body, /overscroll-behavior\s*:\s*contain/);
});

test('episode input is 96px / 44px tall / 16px to avoid iOS zoom', () => {
  const inp = modalBlocks.find((b) => /\.rrep-in$/.test(b.selector));
  assert.ok(inp, '.rrep-in rule exists');
  assert.match(inp.body, /width\s*:\s*96px/);
  assert.match(inp.body, /height\s*:\s*44px/);
  assert.match(inp.body, /min-height\s*:\s*44px/);
  assert.match(inp.body, /font-size\s*:\s*16px/);
  assert.match(inp.body, /box-sizing\s*:\s*border-box/);
  assert.match(inp.body, /min-width\s*:\s*0/);
  assert.match(inp.body, /max-width\s*:\s*100%/);
});

test('checkbox row is a 44px touch target', () => {
  const chk = modalBlocks.find((b) => /\.rrep-chk$/.test(b.selector));
  assert.ok(chk, '.rrep-chk rule exists');
  assert.match(chk.body, /display\s*:\s*flex/);
  assert.match(chk.body, /align-items\s*:\s*center/);
  assert.match(chk.body, /min-height\s*:\s*44px/);
  assert.match(chk.body, /gap\s*:\s*8px/);
  assert.match(chk.body, /min-width\s*:\s*0/);
});

test('episode grid is 5 numeric columns with 44px chips', () => {
  const grid = modalBlocks.find((b) => /\.rrep-grid$/.test(b.selector));
  assert.ok(grid, '.rrep-grid rule exists');
  assert.match(grid.body, /grid-template-columns\s*:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(grid.body, /gap\s*:\s*8px/);
  assert.match(grid.body, /max-height\s*:\s*min\(36dvh/);
  assert.match(grid.body, /overflow-y\s*:\s*auto/);
  assert.match(grid.body, /overscroll-behavior\s*:\s*contain/);

  const chip = modalBlocks.find((b) => /\.rrep-chip$/.test(b.selector));
  assert.ok(chip, '.rrep-chip rule exists');
  assert.match(chip.body, /height\s*:\s*44px/);
  assert.match(chip.body, /min-height\s*:\s*44px/);
  assert.match(chip.body, /min-width\s*:\s*0/);
  assert.match(chip.body, /font-size\s*:\s*13px/);
});

test('chip on-state is a restrained accent mix, not a solid accent block', () => {
  const on = modalBlocks.find((b) => /\.rrep-chip\.on$/.test(b.selector));
  assert.ok(on, '.rrep-chip.on rule exists');
  assert.match(on.body, /color-mix\(in oklab,\s*var\(--accent\)\s*12%,\s*transparent\)/);
  assert.match(on.body, /border-color\s*:\s*color-mix\(/);
  assert.equal(/background\s*:\s*var\(--accent\)/.test(on.body), false);
});

test('actions row wraps, spacer collapses, buttons keep 44px', () => {
  const acts = modalBlocks.find((b) => /\.rrep-acts$/.test(b.selector));
  assert.ok(acts, '.rrep-acts rule exists');
  assert.match(acts.body, /display\s*:\s*flex/);
  assert.match(acts.body, /flex-wrap\s*:\s*wrap/);
  assert.match(acts.body, /gap\s*:\s*8px/);

  const sp = modalBlocks.find((b) => /\.rrep-sp$/.test(b.selector));
  assert.ok(sp, '.rrep-sp rule exists');
  assert.match(sp.body, /display\s*:\s*none/);

  const btn = modalBlocks.find((b) => /> button$/.test(b.selector));
  assert.ok(btn, '.rrep-acts > button rule exists');
  assert.match(btn.body, /min-height\s*:\s*44px/);
  assert.match(btn.body, /height\s*:\s*44px/);
  assert.match(btn.body, /min-width\s*:\s*0/);
  assert.match(btn.body, /flex\s*:\s*1 1 88px/);

  const save = modalBlocks.find((b) => /button\[data-rrep="save"\]$/.test(b.selector));
  assert.ok(save, 'primary save button gets wider share');
  assert.match(save.body, /flex\s*:\s*1\.5 1 104px/);
});

/* ---------------- 3. horizontal poster rail contract ---------------- */

test('horizontal poster rail: compact entry bar and sheet rules are gone, rrscroll scrolls horizontally', () => {
  const clean = stripComments(libCss);
  assert.equal(clean.includes('.mh-rr-all'), false, 'old .mh-rr-all block removed');
  assert.equal(clean.includes(':nth-child(n+4)'), false, 'old nth-child(n+4) fold removed');
  assert.equal(clean.includes('.mh-rr-entry'), false, 'no .mh-rr-entry rules');
  assert.equal(clean.includes('mh-rr-compact'), false, 'no mh-rr-compact rules');
  assert.equal(clean.includes('mh-rr-in-sheet'), false, 'no mh-rr-in-sheet rules');
  assert.equal(clean.includes('.mh-rr-sheet-scrim'), false, 'no .mh-rr-sheet-scrim rules');
  assert.equal(clean.includes('.mh-rr-sheet'), false, 'no .mh-rr-sheet rules');
  assert.equal(clean.includes('.mh-rr-sheet-body'), false, 'no .mh-rr-sheet-body rules');
  assert.equal(clean.includes('232px'), false);
  assert.equal(libCss.includes('!important'), false, 'no !important');

  const blocks = parseBlocks(libCss);
  const rrScrollBlocks = blocks.filter((b) => /#railResume\s+\.rrscroll$/.test(b.selector));
  assert.ok(rrScrollBlocks.length > 0, '#railResume .rrscroll rule exists');
  const scrollBase = rrScrollBlocks[0];
  assert.match(scrollBase.body, /display\s*:\s*flex/);
  assert.match(scrollBase.body, /flex-direction\s*:\s*row/);
  assert.match(scrollBase.body, /overflow-x\s*:\s*auto/);

  const hiddenRailRules = blocks.filter((b) =>
    /#railResume/.test(b.selector)
    && /\.(?:rrtitle|rrscroll)(?:\s|$)/.test(b.selector)
    && /\bdisplay\s*:\s*none/.test(b.body));
  assert.equal(hiddenRailRules.length, 0, '#railResume title and scroll must stay visible');

  for (const b of rrScrollBlocks) {
    const masks = b.body.match(/(?:-webkit-)?mask-image\s*:\s*[^;]+/g) || [];
    for (const decl of masks) {
      assert.match(decl, /:\s*none\s*$/, 'rrscroll must not add a fade mask');
    }
  }
});

test('horizontal poster rail: .rrcard is a compact horizontal card, .rrcov is 3/4, rrepmodal stays after railResume', () => {
  const blocks = parseBlocks(libCss);
  const cardBase = blocks.find((b) => /#railResume\s+\.rrcard$/.test(b.selector));
  assert.ok(cardBase, '#railResume .rrcard base rule exists');
  assert.match(
    cardBase.body,
    /flex\s*:\s*0\s+0\s+200px/,
    '.rrcard is a fixed ~200px horizontal resume card',
  );
  assert.match(cardBase.body, /width\s*:\s*200px/, '.rrcard width is 200px');
  assert.match(cardBase.body, /flex-direction\s*:\s*row/, '.rrcard lays cover and text horizontally');
  assert.equal(
    /(?:calc\s*\(\s*\(\s*100%[^)]*\)\s*\/\s*3\s*\)|33(?:\.\d+)?%)/.test(cardBase.body),
    false,
    '.rrcard is no longer a 3-column poster width',
  );

  const covBase = blocks.find((b) => /#railResume\s+\.rrcov$/.test(b.selector));
  assert.ok(covBase, '#railResume .rrcov base rule exists');
  assert.match(covBase.body, /width\s*:\s*46px/, '.rrcov compact width is 46px');
  assert.match(covBase.body, /height\s*:\s*62px/, '.rrcov compact height is 62px');
  assert.match(covBase.body, /aspect-ratio\s*:\s*3\s*\/\s*4/, '.rrcov keeps 3 / 4 aspect ratio');

  // mask-image, when present on the rail, must stay `none` (no fade mask)
  const rrScrollBlocks = blocks.filter((b) => /#railResume\s+\.rrscroll$/.test(b.selector));
  assert.ok(rrScrollBlocks.length > 0);
  for (const b of rrScrollBlocks) {
    const masks = b.body.match(/(?:-webkit-)?mask-image\s*:\s*[^;]+/g) || [];
    for (const decl of masks) assert.match(decl, /:\s*none\s*$/);

  }

  const resumeIdx = libCss.indexOf('#railResume');
  const modalIdx = libCss.indexOf('.rrepmodal');
  assert.ok(resumeIdx > 0, '#railResume rules present');
  assert.ok(modalIdx > resumeIdx, '.rrepmodal section stays after #railResume rules');
  assert.ok(libCss.indexOf(MARKER) > resumeIdx, 'progress manager modal marker stays after #railResume');
});

/* ---------------- 4. CSS cross-file hygiene & brace balance ---------------- */

test('new rrepmodal selectors do not duplicate selectors in other CSS files', () => {
  const cssDir = path.join(repoRoot, 'webapp/web-shim/mobile/css');
  const others = fs
    .readdirSync(cssDir)
    .filter((f) => f.endsWith('.css') && f !== '03-library.css')
    .map((f) => stripComments(fs.readFileSync(path.join(cssDir, f), 'utf8')));
  const desktopDir = path.join(repoRoot, 'desktop/web/css');
  for (const f of fs.readdirSync(desktopDir).filter((x) => x.endsWith('.css'))) {
    others.push(stripComments(fs.readFileSync(path.join(desktopDir, f), 'utf8')));
  }
  for (const b of modalBlocks) {
    for (const sel of b.selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (sel.includes('::-webkit')) continue;
      for (const text of others) {
        assert.equal(text.includes(sel), false, `selector duplicated in another css file: ${sel}`);
      }
    }
  }
});

test('03-library.css braces balance', () => {
  const clean = stripComments(libCss);
  let depth = 0;
  for (const ch of clean) {
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      assert.ok(depth >= 0, 'unexpected closing brace');
    }
  }
  assert.equal(depth, 0, 'unbalanced braces in 03-library.css');
  assert.equal((clean.match(/\{/g) || []).length, (clean.match(/\}/g) || []).length);
});

/* ---------------- 5. template / CSS contract alignment ---------------- */

test('rail-resume.js template exposes the classes the CSS targets', () => {
  for (const token of [
    'modal rrepmodal',
    'modalbox rrepbox',
    'rrep-row',
    'rrep-in',
    'rrep-chk',
    'rrep-grid',
    'rrep-chip',
    'rrep-acts',
    'rrep-sp',
    'data-rrep="save"',
    'data-rrep="close"',
    'data-rrep="all"',
  ]) {
    assert.equal(railResumeSrc.includes(token), true, `template missing: ${token}`);
  }
});
