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

test('export reuses persisted local modification time and only advances when local content changes', async () => {
  const { kv, sync } = setup({
    config: { startTab: 'lib', look: { bg: '#111' } },
    progress: { progress: { b1: { page: 4, at: '2026-12-16T00:00:00Z' } }, readerMode: 'scroll' },
  });
  const first = await sync.exportSnapshot();
  assert.equal(first.updatedAt, 0, '首次建立基线不把未改动本地盖成导出时刻');
  const unchanged = await sync.exportSnapshot();
  assert.equal(unchanged.updatedAt, first.updatedAt, '未改动本地重复导出 updatedAt 保持稳定');

  kv.set('config', { startTab: 'anime', look: { bg: '#222' } });
  const changeStartedAt = Date.now();
  const changed = await sync.exportSnapshot();
  assert.ok(changed.updatedAt >= changeStartedAt, '本地数据实际变更后推进 updatedAt');
  const changedAgain = await sync.exportSnapshot();
  assert.equal(changedAgain.updatedAt, changed.updatedAt, '变更后未再改动导出沿用该时间');
});

test('remote config updated later wins merge over unchanged local export', async () => {
  const { sync } = setup({
    config: { startTab: 'lib', look: { bg: '#111' }, readingPref: 'scroll' },
  });
  const local = await sync.exportSnapshot();
  const remoteUpdatedAt = Date.now() - 1000;
  assert.ok(remoteUpdatedAt > local.updatedAt);
  const remote = {
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: remoteUpdatedAt,
    config: { startTab: 'anime', look: { bg: '#222' }, readingPref: 'page' },
    progress: { progress: {}, readerMode: 'scroll' },
  };
  const merged = sync.mergeSnapshots(local, remote);
  assert.equal(merged.config.startTab, 'anime', '远端较晚配置应生效');
  assert.equal(merged.config.look.bg, '#222');
  assert.equal(merged.config.readingPref, 'page');
});

test('real local config change advances timestamp and beats older remote config', async () => {
  const { kv, sync } = setup({
    config: { startTab: 'lib', look: { bg: '#111' } },
  });
  const first = await sync.exportSnapshot();
  kv.set('config', { startTab: 'anime', look: { bg: '#222' } });
  const local = await sync.exportSnapshot();
  assert.ok(local.updatedAt > first.updatedAt);
  const remote = {
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: first.updatedAt,
    config: { startTab: 'lib', look: { bg: '#111' } },
  };
  const merged = sync.mergeSnapshots(local, remote);
  assert.equal(merged.config.startTab, 'anime');
  assert.equal(merged.config.look.bg, '#222');
});

test('imported snapshot config takes effect and merged baseline does not spoof newer local time', async () => {
  const { kv, sync } = setup({
    config: { startTab: 'lib', look: { bg: '#111' } },
    progress: { progress: { localBook: { page: 8, at: '2026-12-17T00:00:00Z' } }, readerMode: 'scroll' },
  });
  const before = await sync.exportSnapshot();
  const importedUpdatedAt = Date.now() - 1000;
  await sync.importSnapshot({
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: importedUpdatedAt,
    config: { startTab: 'anime', look: { bg: '#333' }, readingPref: 'page', mangaRoot: 'E:/ShouldNotLand' },
    progress: { progress: { deskBook: { page: 12, at: '2026-12-18T00:00:00Z' } }, readerMode: 'dbl' },
  });
  assert.equal(before.updatedAt, 0);
  assert.equal(kv.get('config').startTab, 'anime', '导入快照较新的配置不被本地旧值盖掉');
  assert.equal(kv.get('config').look.bg, '#333');
  assert.equal(kv.get('config').readingPref, 'page');
  assert.equal(kv.get('config').mangaRoot, undefined, '本机目录字段仍不落地');
  assert.equal(kv.get('progress').progress.localBook.page, 8, '本地进度不丢');
  assert.equal(kv.get('progress').progress.deskBook.page, 12);

  const afterImport = await sync.exportSnapshot();
  assert.equal(afterImport.updatedAt, importedUpdatedAt, '导入后的本地有效时间跟随导入快照时间');
  const newerRemote = {
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: importedUpdatedAt + 500,
    config: { startTab: 'look', look: { bg: '#444' }, readingPref: 'scroll' },
  };
  const mergedLater = sync.mergeSnapshots(afterImport, newerRemote);
  assert.equal(mergedLater.config.startTab, 'look', '导入后仍未改动的本地不应压过更晚的远端配置');
  assert.equal(mergedLater.config.look.bg, '#444');
});

test('export keeps local modification time when unchanged and only advances after real local change', async () => {
  const { kv, sync } = setup({ config: { startTab: 'lib', look: { bg: '#111' } } });
  const first = await sync.exportSnapshot();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await sync.exportSnapshot();
  assert.equal(second.updatedAt, first.updatedAt, '未改动本地重复导出 updatedAt 不随导出时刻推进');
  assert.ok(second.updatedAt <= Date.now());

  // 模拟本地配置实际修改
  kv.set('config', { startTab: 'anime', look: { bg: '#222' } });
  const before = Date.now();
  const changed = await sync.exportSnapshot();
  assert.ok(changed.updatedAt >= before && changed.updatedAt <= Date.now(), '本地变更后 updatedAt 推进到真实修改时间');
  const again = await sync.exportSnapshot();
  assert.equal(again.updatedAt, changed.updatedAt, '变更后未再改动继续沿用同一修改时间');
});

test('remote config updated later wins when merging unchanged local export', async () => {
  const { sync } = setup({
    config: { startTab: 'lib', look: { bg: '#111' }, readingPref: 'scroll' },
    progress: { progress: { b1: { page: 4, at: '2024-01-01T00:00:00Z' } }, readerMode: 'scroll' },
  });
  const local = await sync.exportSnapshot();
  const remote = {
    version: 2, schemaVersion: 2, app: 'manganest',
    updatedAt: Date.now() - 5000,
    config: { startTab: 'anime', look: { bg: '#222' }, readingPref: 'dbl', archiveMode: 'zip' },
  };
  assert.ok(local.updatedAt < remote.updatedAt, '未改动本地导出时间不应晚于远端配置更新时间');
  const merged = sync.mergeSnapshots(local, remote);
  assert.equal(merged.config.startTab, 'anime');
  assert.equal(merged.config.look.bg, '#222');
  assert.equal(merged.config.readingPref, 'dbl');
  assert.equal(merged.config.archiveMode, 'zip');
});

test('imported snapshot with later update overrides older local config and keeps merge rules', async () => {
  const { kv, sync } = setup({
    config: { mangaRoot: 'local:/Keep', startTab: 'lib', look: { bg: '#111' }, readingPref: 'scroll' },
    progress: { progress: { localBook: { page: 8, at: '2024-01-01T00:00:00Z' } }, readerMode: 'scroll' },
    anime_watch: { 'local-ep1.mkv': { pos: 10, at: '2024-01-01T00:00:00Z' } },
    online_data: { __mh_fav: { fLocal: { title: 'Local' } } },
  });
  await sync.exportSnapshot();
  const importedUpdatedAt = Date.now() - 5000;
  await sync.importSnapshot({
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: importedUpdatedAt,
    config: { startTab: 'anime', look: { bg: '#222' }, readingPref: 'dbl', mangaRoot: 'E:/Skip' },
    progress: { progress: { deskBook: { page: 12, at: '2024-02-01T00:00:00Z' } }, readerMode: 'dbl' },
    anime: { watch: { 'desk-ep2.mkv': { pos: 20, at: '2024-02-01T00:00:00Z' } }, onlineWatch: {}, seen: {}, seriesDone: {} },
    online: { favs: { fDesk: { title: 'Desk' } }, favDeleted: {}, kv: {}, repos: [] },
  });
  assert.equal(kv.get('config').mangaRoot, 'local:/Keep', '本机路径不被导入覆盖');
  assert.equal(kv.get('config').startTab, 'anime', '导入快照配置不被本地旧值覆盖');
  assert.equal(kv.get('config').look.bg, '#222');
  assert.equal(kv.get('config').readingPref, 'dbl');
  assert.equal(kv.get('progress').progress.localBook.page, 8, '本地既有进度保留');
  assert.equal(kv.get('progress').progress.deskBook.page, 12, '导入进度生效');
  assert.equal(kv.get('progress').readerMode, 'dbl', '导入阅读模式生效');
  assert.equal(kv.get('anime_watch')['local-ep1.mkv'].pos, 10, '本地番剧进度保留');
  assert.equal(kv.get('anime_watch')['desk-ep2.mkv'].pos, 20, '导入番剧进度生效');
  assert.equal(kv.get('online_data').__mh_fav.fLocal.title, 'Local', '本地收藏保留');
  assert.equal(kv.get('online_data').__mh_fav.fDesk.title, 'Desk', '导入收藏生效');

  const afterImport = await sync.exportSnapshot();
  assert.equal(afterImport.updatedAt, importedUpdatedAt, '导入后导出沿用合并后的有效时间，不盖成导入时刻');
  const newerRemote = {
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: importedUpdatedAt + 1000,
    config: { startTab: 'look', look: { bg: '#333' }, readingPref: 'scroll' },
  };
  const mergedNext = sync.mergeSnapshots(afterImport, newerRemote);
  assert.equal(mergedNext.config.startTab, 'look', '导入后远端再次更新较晚仍能覆盖');
  assert.equal(mergedNext.config.look.bg, '#333');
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
