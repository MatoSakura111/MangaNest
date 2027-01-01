'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const chromeCss = fs.readFileSync(path.join(__dirname, 'css', '05d-chrome.css'), 'utf8');
const interCss = fs.readFileSync(path.join(__dirname, 'css', '08-interactions.css'), 'utf8');
const coreJs = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
const batchJs = fs.readFileSync(path.join(__dirname, 'lib-actions', 'batch.js'), 'utf8');
const renderJs = fs.readFileSync(path.join(__dirname, 'lib-view', 'render.js'), 'utf8');
const aniCardsJs = fs.readFileSync(path.join(__dirname, 'anime', 'cards.js'), 'utf8');
const favJs = fs.readFileSync(path.join(__dirname, 'online-src', 'fav.js'), 'utf8');
const animJs = fs.readFileSync(path.join(__dirname, 'anim.js'), 'utf8');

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
  throw new Error(`unclosed #${id} in index.html`);
}

test('lib and anime selbars share the same grouped skeleton; on-fav keeps flat spacer', () => {
  for (const id of ['libBatchActs', 'aniBatchActs']) {
    const block = dockBlock(id);
    assert.match(block, new RegExp(`<div id="${id}" class="dock [^"]*\\bselbar\\b`), `#${id} must carry .selbar`);
    assert.ok(block.includes('class="selbar-lead"'), `#${id} missing lead group`);
    assert.ok(block.includes('class="selbar-acts"'), `#${id} missing acts group`);
    assert.ok(block.includes('class="selbar-tail"'), `#${id} missing tail group`);
    assert.equal((block.match(/class="selbar-sep"/g) || []).length, 2, `#${id} uses the same two hairline separators`);
    assert.ok(!block.includes('class="sp"'), `#${id} no longer uses spacer-shaped layout`);
  }
  assert.ok(dockBlock('onBatchActs').includes('class="sp"'), '#onBatchActs keeps its flat spacer layout');
});

test('requested button content changes retained on dock structure', () => {
  const lib = dockBlock('libBatchActs');
  assert.ok(lib.includes('data-libop="batchSetMenu"'));
  for (const op of ['batchCopy', 'batchDownload', 'batchDel', 'batchQueueTo', 'batchQueue']) {
    assert.ok(lib.includes(`data-libop="${op}"`), `lib dock lost action ${op}`);
  }
  assert.ok(!lib.includes('data-libop="batchSet"') && !lib.includes('data-libop="batchSetOut"'));
  assert.ok(!lib.includes('libBatchMeta'));
  assert.ok(!html.includes('lib-batchmeta.js'));

  const ani = dockBlock('aniBatchActs');
  for (const op of ['all', 'finishToggle', 'clear', 'block']) {
    assert.ok(ani.includes(`data-aniop="${op}"`), `anime dock lost action ${op}`);
  }
  assert.ok(!ani.includes('data-aniop="dir"') && !ani.includes('打开所在目录'), 'anime dock dropped open-folder');
  assert.ok(!ani.includes('data-aniop="finish"') && !ani.includes('data-aniop="unfinish"'), 'anime dock merged finish/unfinish');
  assert.ok(!ani.includes('data-aniop="play"'));
  assert.ok(batchJs.includes('batchSetMenu: function (anchorEl)'), 'BATCH.batchSetMenu handler missing');
});

test('marquee drag never hides docks via CSS and all three docks share dockSetShown', () => {
  assert.ok(!interCss.includes('marquee-drag #libBatchActs'), 'marquee-drag must not hide libBatchActs');
  assert.ok(!interCss.includes('marquee-drag #aniBatchActs'), 'marquee-drag must not hide aniBatchActs');

  assert.ok(chromeCss.includes('@keyframes dockPop') && chromeCss.includes('@keyframes dockLeave'));
  assert.ok(chromeCss.includes('.dock.dock-leaving') && chromeCss.includes('.dock.dock-hold'));
  assert.ok(coreJs.includes('window.dockSetShown ='));

  assert.ok(renderJs.includes('window.dockSetShown(acts, SEL.size > 0);'), 'lib dock must use dockSetShown');
  assert.ok(!renderJs.includes('acts.hidden ='), 'lib dock must not write hidden directly');
  assert.ok(aniCardsJs.includes('window.dockSetShown(bar, n > 0);'), 'anime dock must use dockSetShown');
  assert.ok(favJs.includes('window.dockSetShown(dock,'), 'fav dock must use dockSetShown');
  assert.ok(!animJs.includes('MHDock') && !animJs.includes('ANIM.dockIn'), 'custom rAF dock motion must stay removed');
});

function makeDock() {
  const classes = new Set();
  const listeners = {};
  return {
    hidden: true,
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    },
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    emit: (type, ev) => (listeners[type] || []).forEach((fn) => fn(ev)),
    classes,
  };
}

function loadDockSetShown() {
  const start = coreJs.indexOf('window.dockSetShown =');
  assert.ok(start >= 0);
  const win = {};
  vm.runInNewContext(coreJs.slice(start), { window: win, setTimeout, clearTimeout });
  return win.dockSetShown;
}

test('dockSetShown: entrance once, N->M changes touch nothing, exit finishes before hidden', () => {
  const setShown = loadDockSetShown();
  const el = makeDock();

  setShown(el, true);
  assert.equal(el.hidden, false, 'first show unhides immediately');
  assert.equal(el.classes.has('dock-leaving') || el.classes.has('dock-hold'), false);

  setShown(el, true);
  setShown(el, true);
  assert.equal(el.hidden, false, 'repeated show keeps dock visible');

  setShown(el, false);
  assert.equal(el.hidden, false, 'hide waits for exit animation');
  assert.equal(el.classes.has('dock-leaving'), true, 'exit class applied');
  setShown(el, false);
  assert.equal(el.classes.has('dock-leaving'), true, 'repeated hide does not restart exit');

  el.emit('animationend', { target: el, animationName: 'dockLeave' });
  assert.equal(el.hidden, true, 'hidden set once dockLeave ends');
  assert.equal(el.classes.has('dock-leaving'), false, 'exit class cleaned after exit');
});

test('dockSetShown: re-select during exit cancels exit immediately and never hides late', async () => {
  const setShown = loadDockSetShown();
  const el = makeDock();

  setShown(el, true);
  setShown(el, false);
  assert.equal(el.classes.has('dock-leaving'), true);

  setShown(el, true);
  assert.equal(el.hidden, false);
  assert.equal(el.classes.has('dock-leaving'), false, 'leaving class removed on cancel');
  assert.equal(el.classes.has('dock-hold'), true, 'dock-hold prevents entrance replay');

  await new Promise((r) => setTimeout(r, 260));
  assert.equal(el.hidden, false, 'old exit timer must not hide the recovered dock');
  el.emit('animationend', { target: el, animationName: 'dockLeave' });
  assert.equal(el.hidden, false, 'stale animationend from cancelled exit ignored');

  setShown(el, false);
  assert.equal(el.classes.has('dock-hold'), false);
  assert.equal(el.classes.has('dock-leaving'), true);
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(el.hidden, true, 'fallback timer finishes exit when reduced-motion disables animationend');
  assert.equal(el.classes.has('dock-leaving'), false);
});
