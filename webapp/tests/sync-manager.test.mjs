import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function setup(seedKv = {}) {
  const kv = new Map(Object.entries(JSON.parse(JSON.stringify(seedKv))));
  const ls = new Map();
  const ctx = {
    console, Date, JSON, Math, Object, Array, Number, String, Boolean, Map, Set,
    Promise, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    localStorage: { setItem: (k, v) => ls.set(k, String(v)), getItem: (k) => ls.get(k) || null },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.MHWEB = {
    idb: {
      async get(store, key) { return kv.has(key) ? JSON.parse(JSON.stringify(kv.get(key))) : null; },
      async set(store, key, val) { kv.set(key, JSON.parse(JSON.stringify(val))); },
    },
    vfs: { booksById: new Map() },
  };
  vm.createContext(ctx);
  for (const f of ['sync-snapshot-core.js', 'sync-manager.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'webapp/web-shim', f), 'utf8'), ctx, { filename: f });
  }
  return { kv, sync: ctx.MHWEB.sync };
}

test('export produces canonical desktop v2 snapshot without local roots or WebDAV passwords', async () => {
  const { sync } = setup({
    config: { mangaRoot: 'D:/Manga', look: { bg: '#111' }, startTab: 'anime' },
    webdav_mounts: [{ id: 'wd_1', url: 'https://dav.example', username: 'u', password: 'secret', kind: 'manga' }],
    progress: { progress: { b1: { page: 4, total: 20, at: '2026-12-16T00:00:00Z' } }, readerMode: 'scroll' },
    anime_watch: { 'a.mp4': { pos: 10 } },
    anime_online_watch: { 'g1': { ep: 2 } },
    online_data: { __mh_fav: { f1: { title: 'F' } }, copy_manga: { token: 'abc' } },
  });
  const snap = await sync.exportSnapshot();
  assert.equal(snap.app, 'manganest');
  assert.equal(snap.schemaVersion, 2);
  assert.equal(snap.config.mangaRoot, undefined);
  assert.equal(snap.config.webdavMounts, undefined);
  assert.equal(snap.config.look.bg, '#111');
  assert.equal(snap.anime.watch['a.mp4'].pos, 10);
  assert.equal(snap.anime.onlineWatch.g1.ep, 2);
  assert.equal(snap.online.favs.f1.title, 'F');
  assert.equal(snap.online.kv.copy_manga.token, 'abc');
  assert.equal(snap.online.kv.__mh_fav, undefined);
  assert.equal(JSON.stringify(snap).includes('secret'), false, '快照绝不包含 WebDAV 密码');
});

test('import merges into local IDB instead of wiping local entries and keeps local mount passwords', async () => {
  const { kv, sync } = setup({
    config: { mangaRoot: 'local:/KeepMe' },
    webdav_mounts: [{ id: 'wd_1', name: 'A', url: 'https://dav.example', password: 'local-secret' }],
    progress: { progress: { localBook: { page: 8, at: '2026-12-17T00:00:00Z' } }, readerMode: 'scroll' },
  });
  // 桌面导出的规范快照文件
  await sync.importSnapshot({
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: Date.now(),
    progress: { progress: { deskBook: { page: 12, total: 30, at: '2026-12-18T00:00:00Z' } }, readerMode: 'dbl' },
    config: { startTab: 'look', mangaRoot: 'E:/ShouldNotLand' },
  });
  assert.equal(kv.get('progress').progress.localBook.page, 8, '导入合并不丢本地原有进度');
  assert.equal(kv.get('progress').progress.deskBook.page, 12, '桌面书籍进度成功导入');
  assert.equal(kv.get('config').mangaRoot, 'local:/KeepMe', '本机路径不被远端覆盖');
  assert.equal(kv.get('config').startTab, 'look');
  assert.equal(kv.get('webdav_mounts')[0].password, 'local-secret');

  // 旧版网页私有备份（snake_case）导入也兼容
  await sync.importSnapshot({
    webdav_mounts: [{ id: 'wd_1', name: 'A2', url: 'https://dav.example', password: '' }],
    anime_watch: { 'ep02.mp4': { pos: 50 } },
  });
  assert.equal(kv.get('webdav_mounts')[0].name, 'A2');
  assert.equal(kv.get('webdav_mounts')[0].password, 'local-secret');
  assert.equal(kv.get('anime_watch')['ep02.mp4'].pos, 50);
});

test('SNAPSHOT_CONFIG_KEYS stays in exact parity with Rust whitelist', () => {
  const { sync } = setup();
  void sync;
  const rustSrc = fs.readFileSync(path.join(ROOT, 'desktop/crates/server/src/sync_snapshot/part_a.rs'), 'utf8');
  const m = /pub const SNAPSHOT_CONFIG_KEYS: &\[&str\] = &\[([\s\S]*?)\];/.exec(rustSrc);
  const rustKeys = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  assert.deepEqual(Array.from(syncMergeCoreKeys()), rustKeys);
});

function syncMergeCoreKeys() {
  const coreSrc = fs.readFileSync(path.join(ROOT, 'webapp/web-shim/sync-snapshot-core.js'), 'utf8');
  const m = /var SNAPSHOT_CONFIG_KEYS = \[([\s\S]*?)\];/.exec(coreSrc);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}
