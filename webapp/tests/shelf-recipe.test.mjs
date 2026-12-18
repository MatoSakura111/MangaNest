import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('shelf recipe version stays aligned across Rust, web shim and prebake script', () => {
  const rust = read('desktop/crates/server/src/anime_discover/part_a.rs');
  const web = read('webapp/web-shim/online-anime.js');
  const prebake = read('tools/prebake_bgm.mjs');
  const rustM = rust.match(/const\s+SHELF_RECIPE\s*:\s*u64\s*=\s*(\d+)\s*;/);
  const webM = web.match(/var\s+SHELF_RECIPE\s*=\s*(\d+)\s*;/);
  const preM = prebake.match(/shelfDoc\s*=\s*\{[\s\S]*?recipe:\s*(\d+)/);
  assert.ok(rustM, 'Rust SHELF_RECIPE not found');
  assert.ok(webM, 'web SHELF_RECIPE not found');
  assert.ok(preM, 'prebake shelf recipe not found');
  assert.equal(webM[1], rustM[1], 'web SHELF_RECIPE must match Rust SHELF_RECIPE');
  assert.equal(preM[1], rustM[1], 'prebaked shelf recipe must match Rust SHELF_RECIPE');
});
