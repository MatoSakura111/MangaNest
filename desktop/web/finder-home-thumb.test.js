'use strict';

/* 发现页小卡封面宽度契约：每格坑位约 100 CSS px，请求 200px 档（预烤 s 小图 / pic w=200）已足 2x 屏，
   不得再按 400/800 拉大图撑爆渲染进程解码缓存。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const HOME_SRC = read('finder/home.js');

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced braces in ' + name);
}

function loadHomeCover(dpr) {
  const created = [];
  const sandbox = {
    window: { devicePixelRatio: dpr },
    setTimeout() { return 0; },
    Math, Number, String, Boolean, Object,
    CV_ACTIVE: 0,
    CV_MAX: 4,
    pumpCovers() {},
    document: {
      createElement(tag) {
        const el = {
          tagName: String(tag).toUpperCase(),
          className: '',
          alt: '',
          decoding: '',
          referrerPolicy: '',
          fetchPriority: '',
          src: '',
          complete: false,
          naturalWidth: 0,
          onload: null,
          onerror: null,
          classList: { add() {} },
        };
        created.push(el);
        return el;
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(read('lib-cover.js'), sandbox);
  vm.runInContext(extractFn(HOME_SRC, 'startCover'), sandbox);
  return { sandbox, created };
}

function makeJob(url) {
  return {
    cell: {
      isConnected: true,
      classList: { add() {} },
      appendChild() {},
    },
    url,
    row: 0,
    idx: 0,
  };
}

test('startCover requests 200px thumb tier for small strip cells regardless of dpr', () => {
  for (const dpr of [1, 1.5, 2, 3]) {
    const { sandbox, created } = loadHomeCover(dpr);

    sandbox.startCover(makeJob('https://lain.bgm.tv/pic/cover/l/ab/cd/123.jpg'));
    const remoteSrc = created[0].src;
    assert.match(remoteSrc, /[?&]w=200(?:&|$)/, 'dpr=' + dpr + ' src=' + remoteSrc);
    assert.doesNotMatch(remoteSrc, /[?&]w=(?:400|800)(?:&|$)/);

    sandbox.startCover(makeJob('/prebaked/covers/123.jpg'));
    const preSrc = created[1].src;
    assert.equal(preSrc, '/prebaked/covers/s/123.jpg');
    assert.ok(preSrc.indexOf('w=800') < 0 && preSrc.indexOf('w=400') < 0);
  }
});

test('home.js no longer passes 400/800 width to mhAnimeCoverSrc', () => {
  assert.doesNotMatch(HOME_SRC, /mhAnimeCoverSrc\s*\([^)]*\b(?:400|800)\b/);
  assert.doesNotMatch(HOME_SRC, /dprH\s*>=\s*1\.5\s*\?\s*800/);
  assert.match(HOME_SRC, /mhAnimeCoverSrc\s*\(\s*job\.url\s*,\s*200\s*\)/);
  assert.match(HOME_SRC, /var\s+CV_MAX\s*=\s*4\b/);
});
