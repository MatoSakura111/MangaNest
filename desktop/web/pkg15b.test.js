'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function read(rel) { return fs.readFileSync(path.join(__dirname, rel), 'utf8'); }
function plain(x) { return JSON.parse(JSON.stringify(x)); }

test('FE-07: toggle payload uses frameMode/superRes; enhance payload keeps mode/super', () => {
  const src = read('player-settings.js');
  const start = src.indexOf('function pdEnhancePayload');
  const end = src.indexOf('function write(', start);
  assert.ok(start >= 0 && end > start, 'payload helpers not found');
  const ctx = {};
  vm.runInNewContext(src.slice(start, end) + '\nthis.pdEnhancePayload=pdEnhancePayload;this.pdTogglePayload=pdTogglePayload;', ctx);
  const cfg = { frameMode: 'rife', superRes: false, tier: 'm', rifeBackend: 'ov' };
  assert.deepEqual(plain(ctx.pdTogglePayload(cfg)), { frameMode: 'rife', superRes: false, tier: 'm', rifeBackend: 'ov' });
  assert.deepEqual(plain(ctx.pdEnhancePayload(cfg)), { mode: 'rife', super: false, tier: 'm', rifeBackend: 'ov' });
});

test('UI-07: ANICTX load retries after failure, save rejects without mutating hidden list', async () => {
  const src = read('anime/ctx-purge.js');
  const start = src.indexOf('var ANICTX = (function () {');
  const end = src.indexOf('})();', start);
  assert.ok(start >= 0 && end > start, 'ANICTX block not found');
  let calls = 0;
  const mh = { get() { calls++; if (calls === 1) return Promise.reject(new Error('offline')); return Promise.resolve({ config: { aniCtxHidden: ['download'] } }); } };
  let postImpl = () => Promise.reject(new Error('save failed'));
  const win = { ANICTX_ITEMS: [{ id: 'open' }, { id: 'download' }, { id: 'purge' }], MHCFG: mh, addEventListener() {} };
  const sandbox = { window: win, MHCFG: mh, console, post: (...a) => postImpl(...a), api: () => Promise.reject(new Error('unused')) };
  vm.runInNewContext(src.slice(start, end + 5) + ';\nthis.ANICTX = ANICTX;', sandbox);
  const A = sandbox.ANICTX;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(Array.from(A.hiddenList()), []);
  const got = await A.load();
  assert.deepEqual(Array.from(got), ['download']);
  const before = Array.from(A.hiddenList());
  await assert.rejects(() => A.save(['open']), /save failed/);
  assert.deepEqual(Array.from(A.hiddenList()), before);
  postImpl = () => Promise.resolve({ ok: true });
  await A.save(['open']);
  assert.deepEqual(Array.from(A.hiddenList()), ['open']);
});

test('UI-06: saveConfig body only includes changed fields and clamps changed numerics', () => {
  const src = read('ui-settings.js');
  const start = src.indexOf('function buildConfigSaveBody');
  const end = src.indexOf('async function saveConfig', start);
  assert.ok(start >= 0 && end > start, 'buildConfigSaveBody not found');
  const sandbox = { FIELDS: ['workersBase', 'maxImagesPerPage', 'pageBudgetBytes', 'uploadConcurrency', 'verifyUploads'], SECRETS: ['tgBotToken'], console };
  vm.runInNewContext(src.slice(start, end) + '\nthis.buildConfigSaveBody = buildConfigSaveBody;', sandbox);
  const before = { workersBase: 'http://old/i/', maxImagesPerPage: '300', pageBudgetBytes: '61440', uploadConcurrency: '4', __verify: false };
  const vals = { workersBase: 'http://old/i/', maxImagesPerPage: '500', pageBudgetBytes: '61440', uploadConcurrency: '4', tgBotToken: 'secret123' };
  const r = sandbox.buildConfigSaveBody(before, k => vals[k], false);
  assert.deepEqual(plain(r.body), { maxImagesPerPage: 500, tgBotToken: 'secret123' });
  assert.deepEqual(Array.from(r.changedFields), ['maxImagesPerPage']);
  const same = { workersBase: 'http://old/i/', maxImagesPerPage: '300', pageBudgetBytes: '61440', uploadConcurrency: '4' };
  const r2 = sandbox.buildConfigSaveBody(before, k => same[k], false);
  assert.deepEqual(plain(r2.body), {});
  const r3 = sandbox.buildConfigSaveBody(before, k => (k === 'workersBase' ? 'http://old/i/' : same[k]), true);
  assert.deepEqual(plain(r3.body), { verifyUploads: true });
});
