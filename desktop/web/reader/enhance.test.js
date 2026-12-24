'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const MH = require('./enhance.js');

function flat(w, h, v) {
  const g = new Uint8Array(w * h);
  g.fill(v);
  return g;
}

function blockNoise(w, h) {
  const g = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const bx = Math.floor(x / 8);
      const by = Math.floor(y / 8);
      g[y * w + x] = 128 + (((bx + by) & 1) ? 12 : -12);
    }
  }
  return g;
}

test('computeStats: flat gray and smooth gradient look clean', () => {
  const flatG = flat(64, 64, 128);
  const fs = MH.computeStats(flatG, 64, 64);
  assert.ok(Math.abs(fs.blockiness - 1) < 0.02, `blockiness=${fs.blockiness}`);
  assert.equal(fs.edgeRatio, 0);
  assert.ok(Math.abs(fs.avgLum - 128) < 0.5);

  const grad = new Uint8Array(64 * 64);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) grad[y * 64 + x] = Math.round((x + y) * 2);
  }
  const gs = MH.computeStats(grad, 64, 64);
  assert.ok(Math.abs(gs.blockiness - 1) < 0.05, `blockiness=${gs.blockiness}`);
  const p = MH.paramsFor(gs, 400, 400);
  assert.equal(p.deblock, 0);
  assert.equal(p.level, 0);
});

test('computeStats: synthetic 8x8 block noise raises blockiness and deblock', () => {
  const g = blockNoise(64, 64);
  const s = MH.computeStats(g, 64, 64);
  assert.ok(s.blockiness > 1.35, `blockiness=${s.blockiness}`);
  const p = MH.paramsFor(s, 400, 400);
  assert.ok(p.deblock > 0, 'should ask for deblock');
  assert.ok(p.sharpen <= 0.12, `smooth noisy image should not be over-sharpened: ${p.sharpen}`);
  assert.ok(p.level > 0);
});

test('paramsFor: small images are left untouched', () => {
  const p = MH.paramsFor({ blockiness: 2.0, edgeRatio: 0.2, avgLum: 120 }, 200, 200);
  assert.deepEqual(p, { level: 0, sharpen: 0, deblock: 0 });
});

test('paramsFor: clean image with strong dark lines gets light sharpening', () => {
  const w = 64, h = 64;
  const g = flat(w, h, 240);
  for (let y = 4; y < h - 4; y++) {
    for (const x of [16, 17, 32, 33, 48, 49]) g[y * w + x] = 20;
  }
  const s = MH.computeStats(g, w, h);
  assert.ok(s.edgeRatio > 0.05, `edgeRatio=${s.edgeRatio}`);
  const p = MH.paramsFor(s, 800, 1200);
  assert.ok(p.sharpen > 0 && p.sharpen <= 0.42, `sharpen=${p.sharpen}`);
  assert.ok(p.level > 0);
});

test('cacheKey isolates enhanced and original entries', () => {
  const base = 'L:book/1';
  const off = MH.cacheKey(base, false);
  const on = MH.cacheKey(base, true);
  assert.equal(off, base);
  assert.notEqual(on, off);
  assert.ok(on.startsWith(base + '|enh'));
  assert.equal(MH.cacheKey('', true), '');
});

test('enhanceBlob degrades silently to the original Blob in Node', async () => {
  MH._resetForTest();
  assert.equal(MH.isAvailable(), false);
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' });
  const got = await MH.enhanceBlob(blob, { enabled: true });
  assert.equal(got, blob, 'must resolve to the exact same blob');
  const off = await MH.enhanceBlob(blob, { enabled: false });
  assert.equal(off, blob);
  const noOpts = await MH.enhanceBlob(blob);
  assert.equal(noOpts, blob);
});

test('edgeLineGate: isolated dark screentone dot is gated far below a continuous dark line', () => {
  const G = MH.edgeLineGate;
  // 连续横向暗笔画中心（左/右沿笔画方向也都较暗，上/下是亮纸）
  const stroke = G(0.1, 0.12, 0.15, 0.9, 0.9);
  assert.ok(stroke > 0.8, `continuous stroke should be sharpened strongly, gate=${stroke}`);

  // 完全对称的孤立高对比墨点（中心 0.1，四邻 0.9）
  const dotSym = G(0.1, 0.9, 0.9, 0.9, 0.9);
  assert.ok(dotSym < 0.05, `isolated symmetric dot gate must be ~0, gate=${dotSym}`);
  assert.ok(dotSym < stroke * 0.1, `dot gate (${dotSym}) must be far below stroke (${stroke})`);

  // 抗锯齿/偏心的孤立墨点：旧公式 (g = |r-l|+|u-dn|) 会给出 gate≈1，新门控必须压到接近 0
  const dotAsym = G(0.1, 0.18, 0.88, 0.85, 0.22);
  assert.ok(dotAsym < 0.05, `anti-aliased isolated dot must not be treated as a dark line, gate=${dotAsym}`);

  // 竖直暗线中心同理应被锐化（方向连续性对称）
  const vstroke = G(0.1, 0.9, 0.9, 0.13, 0.14);
  assert.ok(vstroke > 0.8, `vertical stroke gate=${vstroke}`);

  // 平滑中灰平坦区门控为 0
  assert.equal(G(0.5, 0.5, 0.5, 0.5, 0.5), 0);
  assert.ok(G(0.5, 0.52, 0.49, 0.51, 0.5) < 1e-6);
});

test('blockScoreAtGrid: detects 8px block steps on a non-power-of-two width strip', () => {
  // 模拟 600px 宽原图的 1:1 像素条（不是 1024/128 的整数比例）
  const w = 600, h = 16;
  const noisy = blockNoise(w, h);
  const score = MH.blockScoreAtGrid(noisy, w, h);
  assert.ok(score > 1.35, `1:1 grid-aligned block noise must read high, score=${score}`);

  const sw = 200, sh = 16;
  const smooth = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) smooth[y * sw + x] = 20 + x + y;
  }
  const clean = MH.blockScoreAtGrid(smooth, sw, sh);
  assert.ok(clean < 1.1, `smooth gradient must read low, score=${clean}`);

  // 旧做法：把 600 宽缩成 128 宽再按 x%8 测（周期被重采样打散）——用真实降采样模拟证明确实测不出
  const thumb = new Uint8Array(128 * 4);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 128; x++) {
      const avg = noisy[(Math.floor(y * h / 4)) * w + Math.min(w - 1, Math.floor(x * w / 128))];
      thumb[y * 128 + x] = avg;
    }
  }
  const thumbScore = MH.blockScoreAtGrid(thumb, 128, 4);
  assert.ok(thumbScore < score, `1:1 grid sampling (${score}) must beat downscaled thumb (${thumbScore})`);
});

test('paramsFor: detects deblock on 1:1 grid stats and lowers sharpen when deblock > 0', () => {
  const w = 600, h = 64;
  const noisy = blockNoise(w, h);
  // 叠加暗线，让 edgeRatio 也高（模拟既有线稿又有 JPEG 块噪）
  for (let y = 4; y < h - 4; y++) {
    for (const x of [100, 101, 300, 301]) noisy[y * w + x] = 20;
  }
  const stats = MH.computeStats(noisy, w, h);
  const grid = MH.blockScoreAtGrid(noisy, w, h);
  const withBlock = MH.paramsFor({ blockiness: grid, edgeRatio: 0.08, avgLum: 128 }, w, 900);
  const clean = MH.paramsFor({ blockiness: 1.0, edgeRatio: 0.08, avgLum: 128 }, w, 900);
  assert.ok(withBlock.deblock > 0, `deblock=${withBlock.deblock}`);
  assert.ok(withBlock.sharpen > 0, 'still a little sharpen for real lines');
  assert.ok(withBlock.sharpen < clean.sharpen, `block noise must lower sharpen: ${withBlock.sharpen} < ${clean.sharpen}`);
  assert.ok(stats.edgeRatio >= 0);
});
