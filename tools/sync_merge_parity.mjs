#!/usr/bin/env node
/**
 * Rust↔JS 快照合并同构对拍器（由 mh-server 单测调用，也可手动运行）：
 * 输入 JSON { "cases": [{ "local": {...}, "remote": {...} }] }
 * 输出 JSON 数组：每项为 JS mergeSnapshots(normalizeIncomingSnapshot(local), normalizeIncomingSnapshot(remote))。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const core = require(path.join(ROOT, 'webapp', 'web-shim', 'sync-snapshot-core.js'));

const [, , inFile, outFile] = process.argv;
if (!inFile || !outFile) {
  console.error('usage: node tools/sync_merge_parity.mjs <input.json> <output.json>');
  process.exit(2);
}
const input = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const results = (input.cases || []).map((c) => {
  const l = core.normalizeIncomingSnapshot(c.local || {});
  const r = core.normalizeIncomingSnapshot(c.remote || {});
  return {
    ab: core.mergeSnapshots(l, r),
    ba: core.mergeSnapshots(r, l),
  };
});
fs.writeFileSync(outFile, JSON.stringify(results), 'utf8');
