import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const src = fs.readFileSync(path.join(ROOT, 'webapp/web-shim/sync-manager.js'), 'utf8');

function setup() {
  const kv = new Map();
  globalThis.MHWEB = {
    idb: {
      async get(store, key) { return kv.get(key); },
      async set(store, key, value) { kv.set(key, value); },
    },
  };
  vm.runInThisContext(src, { filename: 'sync-manager.js' });
  return { kv, sync: globalThis.MHWEB.sync };
}

test('export blanks passwords; importing keeps the local password for the same mount id', async () => {
  const { kv, sync } = setup();
  kv.set('webdav_mounts', [{
    id: 'wd_1', name: 'A', url: 'https://dav.example', username: 'u', password: 'secret', kind: 'manga',
  }]);
  const snap = await sync.exportSnapshot();
  assert.equal(snap.webdav_mounts[0].password, '');
  snap.webdav_mounts[0].name = 'A2';
  await sync.importSnapshot(snap);
  const got = kv.get('webdav_mounts');
  assert.equal(got[0].name, 'A2');
  assert.equal(got[0].password, 'secret');
});

test('exportSnapshot includes anime watch progress keys for backup/restore', async () => {
  const { kv, sync } = setup();
  kv.set('anime_watch', { 'a/ep01.mp4': { pos: 10, duration: 100, done: false, at: '2026-12-16T00:00:00.000Z' } });
  kv.set('anime_online_watch', { '进击的巨人': { ep: 1, pos: 5, duration: 100, done: false, at: '2026-12-16T00:00:00.000Z' } });
  const snap = await sync.exportSnapshot();
  assert.ok(snap.anime_watch && snap.anime_watch['a/ep01.mp4']);
  assert.ok(snap.anime_online_watch && snap.anime_online_watch['进击的巨人']);
});

test('mergeSnapshots keeps the newer anime_seen timestamp per path', () => {
  const { sync } = setup();
  const merged = sync.mergeSnapshots(
    { updatedAt: 1, anime_seen: { 'a.mp4': '2026-12-16T10:00:00.000Z' } },
    { updatedAt: 2, anime_seen: { 'a.mp4': '2026-12-15T10:00:00.000Z', 'b.mp4': '2026-12-15T00:00:00.000Z' } }
  );
  assert.equal(merged.anime_seen['a.mp4'], '2026-12-16T10:00:00.000Z');
  assert.equal(merged.anime_seen['b.mp4'], '2026-12-15T00:00:00.000Z');
});
