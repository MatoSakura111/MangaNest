// Mobile search box contrast + recommendation strip: drop right-arrow chip.
// Static CSS-text assertions only (no DOM), mirroring mobile-finder-search.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const read = (...segs) => fs.readFileSync(path.join(repoRoot, ...segs), 'utf8');

const pagesCss = read('webapp', 'web-shim', 'mobile', 'css', '04-pages.css');
const baseCss = read('webapp', 'web-shim', 'mobile', 'css', '01-base.css');

test('04-pages.css: no white ::after arrow chip on shelfblock', () => {
  assert.equal(/\.shelfblock\s*::?\s*after/.test(pagesCss), false,
    'shelfblock::after arrow chip rule must be removed');
  assert.equal(pagesCss.includes("content: '›'"), false);
  assert.equal(pagesCss.includes("content:'›'"), false);
});

test('04-pages.css: srowstrip keeps mask fade but no background-color inside mask rule', () => {
  const stripBlocks = pagesCss.match(/[^{}]*\.srowstrip[^{]*\{[^}]*\}/g) || [];
  const maskBlock = stripBlocks.find((b) => b.includes('mask-image'));
  assert.ok(maskBlock, 'srowstrip must declare mask-image right-edge fade');
  assert.equal(maskBlock.includes('background-color'), false);
  assert.equal((maskBlock.match(/mask-image/g) || []).filter((m) => true).length >= 2, true,
    'mask-image + -webkit-mask-image expected');
});

test('04-pages.css: afqbox uses solid drawer token, blur <= 6px', () => {
  const boxBlocks = pagesCss.match(/[^{}]*\.afqbox[^{]*\{[^}]*\}/g) || [];
  assert.ok(boxBlocks.length > 0, 'afqbox rule must exist');
  const blk = boxBlocks[0];
  assert.equal(blk.includes('var(--m-card-bg)'), false, 'afqbox must not use low-alpha card token');
  assert.equal(blk.includes('var(--m-field-bg)'), true, 'afqbox background must use drawer token');
  const blurs = blk.match(/blur\(([\d.]+)px\)/g) || [];
  for (const b of blurs) {
    const v = parseFloat(b.replace('blur(', '').replace('px)', ''));
    assert.ok(v <= 6, `afqbox blur must be <= 6px, got ${v}`);
  }
});

test('04-pages.css: afqin placeholder uses ink-2/sub token at full opacity', () => {
  const blocks = pagesCss.match(/input\.afqin\s*::placeholder\s*\{[^}]*\}/g) || [];
  assert.equal(blocks.length >= 1, true, 'input.afqin::placeholder rule must exist');
  const blk = blocks[0];
  assert.equal(/color\s*:\s*var\((--ink-2|--sub)\)/.test(blk), true,
    'placeholder color must use var(--ink-2) or var(--sub)');
  assert.equal(/opacity\s*:\s*1\s*;/.test(blk) || !/opacity/.test(blk), true,
    'placeholder opacity must be 1 or unset (never dimmed)');
});

test('01-base.css: mh-top-sin placeholder uses ink-2/sub token', () => {
  const blocks = baseCss.match(/\.mh-top-sin\s*::placeholder\s*\{[^}]*\}/g) || [];
  assert.equal(blocks.length >= 1, true, '.mh-top-sin::placeholder rule must exist');
  const blk = blocks[0];
  assert.equal(/color\s*:\s*var\((--ink-2|--sub)\)/.test(blk), true,
    'placeholder color must use var(--ink-2) or var(--sub)');
});
