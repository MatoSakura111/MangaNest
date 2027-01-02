import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHIM_DIR = path.resolve(__dirname, '../web-shim');

function createSandbox() {
  const revoked = [];
  let seq = 0;
  const ctx = {
    console,
    TextDecoder,
    TextEncoder,
    DataView,
    Uint8Array,
    ArrayBuffer,
    Blob,
    Response,
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:mock-${++seq}`,
      revokeObjectURL: (u) => revoked.push(u),
    }),
    URLSearchParams,
    crypto: globalThis.crypto,
    DecompressionStream: globalThis.DecompressionStream,
    Intl,
    Map,
    Set,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    _revoked: revoked,
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of [
    'idb.js',
    'zip-stream.js',
    'image-pool.js',
    'thumb-queue.js',
    'ass-mkv.js',
    'ass-renderer.js',
    'online-bridge.js',
    'webdav.js',
    'sync-snapshot-core.js',
    'sync-manager.js',
    'vfs-mounts.js',
    'vfs-archive.js',
    'vfs-scan-manga.js',
    'vfs-scan-anime.js',
    'vfs.js',
    'surface-dom.js',
    'surface-open.js',
    'surface-cmd.js',
    'player-surface.js',
    'online-search.js',
    'online-onsrc.js',
    'online-detail.js',
    'online-anime.js',
    'virtual-core.js',
    'virtual-anime-helpers.js',
    'virtual-routes-core_cfg.js',
    'virtual-routes-vfs_lib.js',
    'virtual-routes-anime1.js',
    'virtual-routes-anime2.js',
    'virtual-routes-misc.js',
    'virtual-api.js',
    'mobile/core.js',
    'mobile/gestures.js',
    'mobile/back-history.js',
    'mobile/back-stack.js',
    'mobile/chrome-sheets.js',
    'mobile/chrome-keyboard.js',
    'mobile/chrome.js',
    'mobile/settings.js',
    'mobile/adjuster.js',
    'mobile/cards-sheet.js',
    'mobile/cards.js',
    'mobile/media.js',
    'mobile/index.js',
  ]) {
    const code = fs.readFileSync(path.join(SHIM_DIR, file), 'utf8');
    vm.runInContext(code, ctx, { filename: file });
  }
  return ctx;
}

function buildStoredZip(files) {
  const enc = new TextEncoder();
  const chunks = [];
  const cd = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const data = f.data;
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, data.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdfh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdfh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, data.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdfh.set(nameBytes, 46);

    chunks.push(lfh, data);
    cd.push(cdfh);
    offset += lfh.byteLength + data.byteLength;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const c of cd) cdSize += c.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const total = offset + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of [...chunks, ...cd, eocd]) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

test('ZipStreamReader indexes central directory, splits chapters, and extracts single page on demand', async () => {
  const ctx = createSandbox();
  const enc = new TextEncoder();
  const zipBytes = buildStoredZip([
    { name: 'Manga/001_第1话/010.jpg', data: enc.encode('page-10') },
    { name: 'Manga/001_第1话/002.jpg', data: enc.encode('page-2') },
    { name: 'Manga/002_第2话/001.jpg', data: enc.encode('ch2-page-1') },
  ]);

  const zr = await ctx.MHWEB.ZipStreamReader.open(zipBytes);
  const imgs = zr.listImages();
  assert.equal(imgs.length, 3);
  assert.equal(imgs[0].name, 'Manga/001_第1话/002.jpg');
  assert.equal(imgs[1].name, 'Manga/001_第1话/010.jpg');

  const parts = ctx.MHWEB.zipSplitParts(imgs.map((e) => e.name));
  assert.equal(parts.length, 2);
  assert.equal(parts[0].label, '第1话');
  assert.equal(parts[1].label, '第2话');

  const bytes = await zr.extractBytes(imgs[0]);
  assert.equal(new TextDecoder().decode(bytes), 'page-2');
});

test('ImagePool enforces fixed LRU capacity and revokes evicted ObjectURLs', () => {
  const ctx = createSandbox();
  const pool = new ctx.MHWEB.ImagePool(8);
  for (let i = 0; i < 12; i += 1) {
    pool.putBlob('k' + i, new Blob(['x']));
  }
  assert.equal(pool.stats().count, 8);
  assert.equal(ctx._revoked.length, 4);
});

test('ASS and SRT subtitle parsers extract styled dialogues and timestamps', () => {
  const ctx = createSandbox();
  const ass = `[Script Info]
PlayResX: 1920
PlayResY: 1080
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, Bold, Italic, Outline, Shadow, Alignment, MarginL, MarginR, MarginV
Style: Default,Arial,60,&H00FFFFFF,&H00000000,-1,0,3,1,2,40,40,40
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.50,0:00:04.25,Default,,0,0,0,,{\\an8\\fad(200,300)}你好\\N世界`;

  const parsed = ctx.MHWEB.ass.parseSubtitleText(ass, 'ep01.ass');
  assert.equal(parsed.format, 'ass');
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].start, 1.5);
  assert.equal(parsed.events[0].end, 4.25);
  assert.deepEqual(Array.from(parsed.events[0].lines), ['你好', '世界']);
  assert.equal(parsed.events[0].overrides.alignment, 8);
});

test('Sync manager canonical merge syncs portable config and per-entry progress without local roots', () => {
  const ctx = createSandbox();
  const local = {
    updatedAt: 1700000000000,
    config: { mangaRoot: 'D:/LocalOnly', startTab: 'lib', look: { bg: '#ffffff' } },
    progress: { progress: { '1': { page: 5, at: 1700000002000 } }, readerMode: 'scroll' },
  };
  const remote = {
    updatedAt: 1700000003000,
    config: { mangaRoot: 'E:/OtherPC', startTab: 'anime', look: { bg: '#111111' } },
    progress: { progress: { '1': { page: 3, at: 1700000001500 }, '2': { page: 9, at: 1700000002500 } }, readerMode: 'single' },
  };
  const merged = ctx.MHWEB.sync.mergeSnapshots(local, remote);
  assert.equal(merged.config.mangaRoot, undefined, '本机目录键不进入跨端线格式');
  assert.equal(merged.config.startTab, 'anime');
  assert.equal(merged.config.look.bg, '#111111');
  assert.equal(merged.progress.progress['1'].page, 5, '进度按条目自身时间戳取较新（本地 page 5 更新）');
  assert.equal(merged.progress.progress['2'].page, 9);
});

test('Virtual API implements core desktop endpoints (/api/version, /api/status, /api/config, /api/book/meta, /api/anime/onsrc/sources)', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;

  const vRes = await api.handleRequest('GET', '/api/version', new URLSearchParams(), null);
  const vJson = await vRes.json();
  assert.ok(vJson.version.includes('0.1.0'));

  const sRes = await api.handleRequest('GET', '/api/status', new URLSearchParams(), null);
  const sJson = await sRes.json();
  assert.equal(sJson.web, false);

  await api.handleRequest('POST', '/api/config', new URLSearchParams(), JSON.stringify({ startTab: 'anime' }));
  const cRes = await api.handleRequest('GET', '/api/config', new URLSearchParams(), null);
  const cJson = await cRes.json();
  assert.equal(cJson.config.startTab, 'anime');

  const metaRes = await api.handleRequest('GET', '/api/book/meta', new URLSearchParams('path=local:/Manga/[AuthorA] Book1'), null);
  const metaJson = await metaRes.json();
  assert.equal(metaJson.author, 'AuthorA');

  const onsrcRes = await api.handleRequest('GET', '/api/anime/onsrc/sources', new URLSearchParams(), null);
  const onsrcJson = await onsrcRes.json();
  assert.equal(onsrcJson.ok, true);
  assert.equal(onsrcJson.sources.length, 5);
});

test('Anime library: kept online card can be removed, blocked, restored and purged', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;
  const call = async (method, path, body) => {
    const res = await api.handleRequest(method, path, new URLSearchParams(), body === undefined ? null : JSON.stringify(body));
    return res.json();
  };
  const list = async () => (await call('GET', '/api/anime/list')).series.map((s) => s.name);

  ctx.MHWEB.vfs.animeIndex = {
    files: [], ts: 1, at: '',
    series: [{ dir: 'local:/Anime/进击的巨人', name: '进击的巨人', count: 1, bytes: 1, latest: 1, eps: [], online: false }],
  };
  await call('POST', '/api/anime/online/keep', { name: '进击的巨人', sid: 's1', source: 'girigiri', eps: 12, on: true });
  await call('POST', '/api/anime/online/keep', { name: '鬼灭之刃', sid: 's2', source: 'girigiri', eps: 26, on: true });

  // 同名在线卡不与本地卡重复；在线卡带着 sid/source 才能点开
  const first = (await call('GET', '/api/anime/list')).series;
  assert.deepEqual(first.map((s) => s.name), ['进击的巨人', '鬼灭之刃']);
  assert.equal(first[1].sid, 's2');
  assert.equal(first[1].source, 'girigiri');

  assert.equal((await call('POST', '/api/anime/online/state', { name: '鬼灭之刃' })).kept, true);

  // 屏蔽整棵目录：子目录里的番一起消失，在线登记也摘掉；on:false 放回并恢复登记
  await call('POST', '/api/anime/block', { dir: 'online:/鬼灭之刃', on: true });
  assert.equal((await call('POST', '/api/anime/online/state', { name: '鬼灭之刃' })).kept, false);
  assert.deepEqual(await list(), ['进击的巨人']);
  await call('POST', '/api/anime/block', { dir: 'online:/鬼灭之刃', on: false });
  assert.equal((await call('POST', '/api/anime/online/state', { name: '鬼灭之刃' })).kept, true);
  assert.deepEqual(await list(), ['进击的巨人', '鬼灭之刃']);

  // 取消登记（on:false）真的摘掉，墓碑保留原记录体
  await call('POST', '/api/anime/online/keep', { name: '鬼灭之刃', on: false });
  assert.equal((await call('POST', '/api/anime/online/state', { name: '鬼灭之刃' })).kept, false);
  assert.equal((await ctx.MHWEB.idb.get('kv', 'anime_online_tombstones'))['鬼灭之刃'].rec.sid, 's2');
  assert.deepEqual(await list(), ['进击的巨人']);

  // 在线卡 purge：记录、屏蔽表一起清掉
  await call('POST', '/api/anime/online/keep', { name: '鬼灭之刃', sid: 's2', on: true });
  assert.equal((await ctx.MHWEB.idb.get('kv', 'anime_online_tombstones'))['鬼灭之刃'], undefined);
  await call('POST', '/api/anime/block', { dir: 'online:/鬼灭之刃', on: true });
  const purged = await call('POST', '/api/anime/purge', { dir: 'online:/鬼灭之刃' });
  assert.equal(purged.ok, true);
  assert.deepEqual((await call('GET', '/api/config')).config.animeBlocked, []);
  assert.equal((await call('POST', '/api/anime/online/state', { name: '鬼灭之刃' })).kept, false);
  assert.deepEqual(await list(), ['进击的巨人']);

  // 本地目录网页版删不掉文件，但 purge 必须成功并用屏蔽键让卡片从列表消失
  const local = await call('POST', '/api/anime/purge', { dir: 'local:/Anime/进击的巨人' });
  assert.equal(local.ok, true);
  assert.deepEqual((await call('GET', '/api/config')).config.animeBlocked, ['local:/Anime/进击的巨人']);
  assert.deepEqual(await list(), []);
  assert.equal((await call('POST', '/api/anime/delete', { paths: ['local:/Anime/进击的巨人/01.mkv'] })).ok, false);
});

test('WebDAV/local purge removes matching online card with tombstone rec and re-keep clears it', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;
  const call = async (method, path, body) => {
    const res = await api.handleRequest(method, path, new URLSearchParams(), body === undefined ? null : JSON.stringify(body));
    return res.json();
  };
  const list = async () => (await call('GET', '/api/anime/list')).series.map((s) => s.name);

  ctx.MHWEB.vfs.animeIndex = {
    files: [], ts: 1, at: '',
    series: [{ dir: 'webdav:/Anime/败犬女主太多了', name: '败犬女主太多了', count: 1, bytes: 1, latest: 1, eps: [], online: false }],
  };
  await call('POST', '/api/anime/online/keep', { name: '败犬女主太多了', sid: 's9', eps: 12, on: true });
  assert.deepEqual(await list(), ['败犬女主太多了']);

  const pg = await call('POST', '/api/anime/purge', { dir: 'webdav:/Anime/败犬女主太多了' });
  assert.equal(pg.ok, true);
  assert.deepEqual((await call('GET', '/api/config')).config.animeBlocked, ['webdav:/Anime/败犬女主太多了']);
  assert.equal((await call('POST', '/api/anime/online/state', { name: '败犬女主太多了' })).kept, false);
  const tombs = await ctx.MHWEB.idb.get('kv', 'anime_online_tombstones');
  assert.equal(tombs['败犬女主太多了'].rec.sid, 's9');
  assert.deepEqual(await list(), []);

  // 重新「存进动画库」：清墓碑与 online:/名 屏蔽，重新可入库
  await call('POST', '/api/anime/online/keep', { name: '败犬女主太多了', sid: 's9', eps: 12, on: true });
  assert.equal((await call('POST', '/api/anime/online/state', { name: '败犬女主太多了' })).kept, true);
  assert.equal((await ctx.MHWEB.idb.get('kv', 'anime_online_tombstones'))['败犬女主太多了'], undefined);
  assert.deepEqual(await list(), ['败犬女主太多了']);

  // 在线卡直接 purge 也保留墓碑 rec，state 立即 false
  await call('POST', '/api/anime/online/keep', { name: '孤独摇滚', sid: 's7', eps: 12, on: true });
  const op = await call('POST', '/api/anime/purge', { dir: 'online:/孤独摇滚' });
  assert.equal(op.ok, true);
  assert.equal((await call('POST', '/api/anime/online/state', { name: '孤独摇滚' })).kept, false);
  assert.equal((await ctx.MHWEB.idb.get('kv', 'anime_online_tombstones'))['孤独摇滚'].rec.sid, 's7');
});

test('Sync import strips desktop Windows paths and purge removes legacy desktop paths from recycle bin', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;
  const call = async (method, path, body) => {
    const res = await api.handleRequest(method, path, new URLSearchParams(), body === undefined ? null : JSON.stringify(body));
    return res.json();
  };

  await ctx.MHWEB.sync.importSnapshot({
    schemaVersion: 2,
    config: {
      mangaRoot: 'D:\\Manga',
      animeRoot: 'D:\\Anime',
      animeBlocked: ['D:\\Anime\\进击的巨人', 'online:/鬼灭之刃'],
      hiddenBooks: ['D:\\Manga\\A', 'local:/Books/B'],
    },
  });
  const cfg = (await call('GET', '/api/config')).config;
  assert.equal(cfg.mangaRoot, '');
  assert.equal(cfg.animeRoot, '');
  assert.deepEqual(cfg.animeBlocked, ['online:/鬼灭之刃']);
  assert.deepEqual(cfg.hiddenBooks, ['local:/Books/B']);

  // 若旧版已把桌面端路径写进 animeBlocked，回收站 purge 必须能清掉
  await call('POST', '/api/config', { animeBlocked: ['D:\\Anime\\进击的巨人'] });
  const pg = await call('POST', '/api/anime/purge', { dir: 'D:\\Anime\\进击的巨人' });
  assert.equal(pg.ok, true);
  assert.deepEqual((await call('GET', '/api/config')).config.animeBlocked, []);
});

test('Virtual API contracts: online/hide, book/meta, ui_pref, cache, onsrc toggles, desktop-only guards', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;
  const call = async (method, path, body, qs = '') => {
    const res = await api.handleRequest(method, path, new URLSearchParams(qs), body === undefined ? null : JSON.stringify(body));
    return res.json();
  };

  // online/hide + online/hidden
  const h1 = await call('POST', '/api/anime/online/hide', { sid: '100', name: '进击的巨人', eps: [3, 1], on: true });
  assert.deepEqual(h1.eps, [1, 3]);
  assert.deepEqual((await call('GET', '/api/anime/online/hidden', undefined, 'sid=100')).eps, [1, 3]);
  const h2 = await call('POST', '/api/anime/online/hide', { sid: '100', name: '进击的巨人', eps: [1], on: false });
  assert.deepEqual(h2.eps, [3]);

  // book/meta + batch + plan
  await call('POST', '/api/book/meta', { path: 'local:/M/[作者甲] 书1', meta: { author: '作者甲', tags: '纯爱，短篇' } });
  const m1 = await call('GET', '/api/book/meta', undefined, 'path=local:/M/[作者甲] 书1');
  assert.equal(m1.source, 'manual');
  assert.deepEqual(m1.meta.tags, ['纯爱', '短篇']);

  const bRes = await call('POST', '/api/book/meta/batch', {
    paths: ['local:/M/[作者甲] 书1'],
    set: {},
    addTags: '全彩, 短篇',
    overwrite: false,
  });
  assert.equal(bRes.saved, 1);
  const m2 = await call('GET', '/api/book/meta', undefined, 'path=local:/M/[作者甲] 书1');
  assert.deepEqual(m2.meta.tags, ['纯爱', '短篇', '全彩']);

  const plan = await call('POST', '/api/book/meta/plan', { paths: ['local:/M/[作者甲] 书1', 'local:/M/[作者乙] 书2'] });
  assert.equal(plan.total, 2);
  assert.equal(plan.blocked, 1);
  assert.equal(plan.rows[0].current, '作者甲');
  assert.equal(plan.rows[1].title, '[作者乙] 书2');

  // ui_pref + defaults
  const pref0 = await call('GET', '/api/ui_pref');
  assert.equal(pref0.libView, 'thumb');
  assert.equal(pref0.thumbSize, null);
  await call('POST', '/api/ui_pref', { folder: 'local:/M/Cat', libView: 'card', thumbSize: 2 });
  const pref1 = await call('GET', '/api/ui_pref');
  assert.equal(pref1.folder, 'local:/M/Cat');
  assert.equal(pref1.libView, 'card');
  assert.equal(pref1.thumbSize, 2);

  // onsrc toggles respect animeOnsrcEnabled / animeOnsrcSources
  await call('POST', '/api/config', { animeOnsrcEnabled: true, animeOnsrcSources: { age: false } });
  const srcs = await call('GET', '/api/anime/onsrc/sources');
  assert.equal(srcs.sources.find((s) => s.id === 'age').enabled, false);
  assert.equal(srcs.sources.find((s) => s.id === 'girigiri').enabled, true);

  // cache list & purge shape
  const cl = await call('GET', '/api/cache/list');
  assert.equal(cl.items[0].id, 'thumbs');
  assert.equal(typeof cl.total, 'number');
  const cp = await call('POST', '/api/cache/purge', {});
  assert.equal(typeof cp.freed, 'number');
  assert.equal(typeof cp.files, 'number');

  // desktop-only guards must not return silent ok:true
  assert.equal((await call('POST', '/api/anime/torrent/peek', { url: 'magnet:?xt=urn:btih:1' })).ok, false);
  assert.equal((await call('POST', '/api/anime/dl', {})).ok, false);
  assert.equal((await call('POST', '/api/anime/fill', {})).ok, false);
  assert.equal((await call('GET', '/api/diagnostics')).platform, 'web');
});

test('Anime scan indexes series folders, ZIP subtitle packs, and idb.nuke clears state', async () => {
  const ctx = createSandbox();
  const assText = '[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,你好世界\n';
  const subZipBytes = buildStoredZip([
    { name: 'Make Heroine - 01.JPSC.ass', data: Buffer.from(assText, 'utf8') },
    { name: 'Make Heroine - 02.JPSC.ass', data: Buffer.from(assText, 'utf8') },
  ]);
  const subZipBlob = new Blob([subZipBytes], { type: 'application/zip' });
  subZipBlob.name = '[Nekomoe kissaten&LoliHouse] Make Heroine ga Oosugiru! - Subtitles.zip';

  const mkFileHandle = (name, blob) => ({
    kind: 'file',
    name,
    getFile: async () => blob,
  });
  const showDirEntries = new Map();
  for (let i = 1; i <= 12; i += 1) {
    const ep = String(i).padStart(2, '0');
    const fn = `[Nekomoe kissaten&LoliHouse] Make Heroine ga Oosugiru! - ${ep} [WebRip 1080p HEVC-10bit AAC ASSx2].mkv`;
    const vf = new Blob([new Uint8Array(16)]);
    vf.name = fn;
    vf.lastModified = 1700000000000 + i * 1000;
    showDirEntries.set(fn, mkFileHandle(fn, vf));
  }
  showDirEntries.set(subZipBlob.name, mkFileHandle(subZipBlob.name, subZipBlob));

  const showDirHandle = {
    kind: 'directory',
    name: '败犬女主太多了！',
    async *entries() { for (const pair of showDirEntries.entries()) yield pair; },
    getFileHandle: async (n) => { const h = showDirEntries.get(n); if (!h) throw new Error('missing'); return h; },
  };
  const rootHandle = {
    kind: 'directory',
    name: 'download',
    queryPermission: async () => 'granted',
    async *entries() { yield ['败犬女主太多了！', showDirHandle]; },
    getDirectoryHandle: async (n) => { if (n === '败犬女主太多了！') return showDirHandle; throw new Error('missing'); },
  };

  ctx.MHWEB.vfs.localHandles.set('local:/download', rootHandle);
  const res = await ctx.MHWEB.vfs.scanAnimeRoots(['local:/download'], { allowPrompt: true });
  assert.equal(res.files.length, 12);
  assert.equal(res.series.length, 1);
  assert.equal(res.series[0].name, '败犬女主太多了！');
  assert.equal(res.series[0].count, 12);

  const ep1Subs = ctx.MHWEB.vfs.findAnimeSidecarSubs(res.series[0].eps[0].path);
  assert.equal(ep1Subs.length, 2);
  assert.ok(ep1Subs[0].path.startsWith('zipsub::local:/download/败犬女主太多了！/'));
  const decoded = await ctx.MHWEB.vfs.readAnimeSubtitle(ep1Subs[0].path);
  assert.ok(decoded.includes('你好世界'));

  await ctx.MHWEB.idb.set('kv', 'test_reset_key', { ok: 1 });
  assert.deepEqual(await ctx.MHWEB.idb.get('kv', 'test_reset_key'), { ok: 1 });
  await ctx.MHWEB.idb.nuke();
  assert.equal(await ctx.MHWEB.idb.get('kv', 'test_reset_key'), undefined);

  // Re-scanning an anime root whose only series was previously blocked unblocks it automatically
  const api = ctx.MHWEB.virtualApi;
  const call = async (method, p, body) => {
    const r = await api.handleRequest(method, p, new URLSearchParams(), body === undefined ? null : JSON.stringify(body));
    return r.json();
  };
  await call('POST', '/api/config', { animeRoot: 'local:/download', animeBlocked: ['local:/download/败犬女主太多了！'] });
  const afterRescan = await call('GET', '/api/anime/list');
  assert.equal(afterRescan.indexed, 12);
  assert.equal(afterRescan.series.length, 1);
  assert.equal(afterRescan.series[0].name, '败犬女主太多了！');
});

test('Mobile adaptation auto-detects phones, tablets (including iPadOS & Android tabs), and preserves desktop', () => {
  const ctx = createSandbox();
  const detect = ctx.MHWEB.mobile.detectDevice;

  // iPhone portrait & landscape
  const iphone = detect({
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    platform: 'iPhone', maxTouchPoints: 5, width: 393, height: 852, coarse: true, noHover: true,
  });
  assert.equal(iphone.mobile, true);
  assert.equal(iphone.phone, true);
  assert.equal(iphone.tablet, false);
  assert.equal(iphone.kind, 'phone');

  // iPadOS Safari spoofing Macintosh UA with multi-touch hardware
  const ipadOS = detect({
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
    platform: 'MacIntel', maxTouchPoints: 5, width: 1180, height: 820, coarse: true, noHover: true,
  });
  assert.equal(ipadOS.mobile, true);
  assert.equal(ipadOS.tablet, true);
  assert.equal(ipadOS.landscape, true);
  assert.equal(ipadOS.kind, 'tablet');

  // Android Tablet (no "Mobile" token in UA, wide landscape screen)
  const androidTab = detect({
    ua: 'Mozilla/5.0 (Linux; Android 14; SM-X810) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    platform: 'Linux armv8l', maxTouchPoints: 10, width: 1280, height: 800, coarse: true, noHover: true,
  });
  assert.equal(androidTab.mobile, true);
  assert.equal(androidTab.tablet, true);
  assert.equal(androidTab.kind, 'tablet');

  // Touch-primary device requesting Desktop Site
  const desktopModeTablet = detect({
    ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    platform: 'Linux x86_64', maxTouchPoints: 5, width: 1024, height: 768, coarse: true, noHover: true,
  });
  assert.equal(desktopModeTablet.mobile, true);
  assert.equal(desktopModeTablet.tablet, true);

  // Windows touchscreen laptop (fine primary pointer + hover + wide screen -> stays Desktop!)
  const touchLaptop = detect({
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    platform: 'Win32', maxTouchPoints: 10, width: 1536, height: 864, coarse: false, noHover: false,
  });
  assert.equal(touchLaptop.mobile, false);
  assert.equal(touchLaptop.kind, 'desktop');

  // Standard macOS desktop
  const macDesktop = detect({
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    platform: 'MacIntel', maxTouchPoints: 0, width: 1440, height: 900, coarse: false, noHover: false,
  });
  assert.equal(macDesktop.mobile, false);
  assert.equal(macDesktop.kind, 'desktop');

  // Narrow viewport fallback
  const narrow = detect({
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    platform: 'Win32', maxTouchPoints: 0, width: 420, height: 840, coarse: false, noHover: false,
  });
  assert.equal(narrow.mobile, true);
  assert.equal(narrow.phone, true);

  // iPhone requesting Desktop Site (Macintosh UA + 5 touch points + phone shortSide < 600 -> stays phone!)
  const iphoneDesktopSite = detect({
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
    platform: 'MacIntel', maxTouchPoints: 5, width: 393, height: 852, coarse: true, noHover: true,
  });
  assert.equal(iphoneDesktopSite.mobile, true);
  assert.equal(iphoneDesktopSite.phone, true);
  assert.equal(iphoneDesktopSite.tablet, false);

  // Android phone browser omitting "Mobile" token in UA (shortSide < 600 -> stays phone!)
  const androidNoMobileToken = detect({
    ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    platform: 'Linux armv8l', maxTouchPoints: 5, width: 412, height: 915, screenW: 412, screenH: 915, coarse: true, noHover: true,
  });
  assert.equal(androidNoMobileToken.mobile, true);
  assert.equal(androidNoMobileToken.phone, true);
  assert.equal(androidNoMobileToken.tablet, false);
  assert.equal(androidNoMobileToken.uiScale, 1);

  // Chrome Android with "Desktop Site" ON (forces 980x1950 virtual viewport on 393x852 physical phone)
  const androidDesktopSitePhone = detect({
    ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    platform: 'Linux x86_64', maxTouchPoints: 5, width: 980, height: 1950, screenW: 393, screenH: 852, coarse: true, noHover: true,
  });
  assert.equal(androidDesktopSitePhone.mobile, true);
  assert.equal(androidDesktopSitePhone.phone, true);
  assert.equal(androidDesktopSitePhone.tablet, false);
  assert.ok(androidDesktopSitePhone.uiScale > 2.3 && androidDesktopSitePhone.uiScale <= 2.65);

  // Chrome Android "Desktop Site" even when screen.width is also spoofed to 980 (portrait tall aspect >= 1.55)
  const androidSpoofedScreenPhone = detect({
    ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    platform: 'Linux x86_64', maxTouchPoints: 5, width: 980, height: 1960, screenW: 980, screenH: 1960, coarse: true, noHover: true,
  });
  assert.equal(androidSpoofedScreenPhone.mobile, true);
  assert.equal(androidSpoofedScreenPhone.phone, true);
  assert.equal(androidSpoofedScreenPhone.tablet, false);
  assert.ok(androidSpoofedScreenPhone.uiScale > 2.3);
  assert.equal(typeof ctx.MHWEB.mobile.syncTopbar, 'function');
  assert.equal(typeof ctx.MHWEB.mobile.syncThumbBar, 'function');
  assert.equal(typeof ctx.MHWEB.mobile.openSliderAdjuster, 'function');
  assert.equal(typeof ctx.MHWEB.mobile.closeAdjustSheet, 'function');
  assert.equal(typeof ctx.MHWEB.mobile.openCardSheet, 'function');
  assert.equal(typeof ctx.MHWEB.mobile.closeCardSheet, 'function');
});

test('Appearance applyLook always uses backgroundSize cover and never shrinks below viewport on any bgZoom', () => {
  const layerStyle = {};
  const htmlProps = new Map();
  const htmlAttrs = new Map();
  const bodyProps = new Map();
  const bodyClasses = new Set();
  const sandbox = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    JSON,
    RegExp,
    setTimeout,
    clearTimeout,
    bgImage: 'data:image/jpeg;base64,abc',
    $: (id) => (id === 'bgLayer' ? { style: layerStyle } : null),
    localStorage: { getItem: () => null, setItem: () => { } },
    document: {
      documentElement: {
        style: { setProperty: (k, v) => htmlProps.set(k, v) },
        setAttribute: (k, v) => htmlAttrs.set(k, String(v)),
      },
      body: {
        style: { setProperty: (k, v) => bodyProps.set(k, v) },
        classList: { toggle: (c, on) => (on ? bodyClasses.add(c) : bodyClasses.delete(c)) },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const coreCode = fs.readFileSync(path.resolve(__dirname, '../../desktop/web/look-core.js'), 'utf8');
  vm.runInContext(coreCode, sandbox, { filename: 'look-core.js' });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../desktop/web/dedup-d3.js'), 'utf8'), sandbox, { filename: 'dedup-d3.js' });
  const code = fs.readFileSync(path.resolve(__dirname, '../../desktop/web/ui-appearance.js'), 'utf8');
  vm.runInContext(code, sandbox, { filename: 'ui-appearance.js' });

  // Legacy bgZoom < 100 (e.g. 95 from old config) must still use cover with no shrink
  vm.runInContext('look.bgZoom = 95; look.scrimBlur = 0; applyLook();', sandbox);
  assert.equal(layerStyle.backgroundSize, 'cover');
  assert.equal(layerStyle.transform, 'none');
  assert.equal(htmlAttrs.get('data-glass'), 'off');
  assert.equal(htmlProps.get('--glass-blur'), '0px');

  // Positive scrimBlur re-enables glass blur layer and restores blur var
  vm.runInContext('look.scrimBlur = 16; applyLook();', sandbox);
  assert.equal(htmlAttrs.get('data-glass'), 'on');
  assert.equal(htmlProps.get('--glass-blur'), '16px');
  vm.runInContext('look.scrimBlur = 0; applyLook();', sandbox);

  // bgZoom = 150 zooms cleanly from focal point on top of cover
  vm.runInContext('look.bgZoom = 150; look.bgPosX = 25; look.bgPosY = 75; applyLook();', sandbox);
  assert.equal(layerStyle.backgroundSize, 'cover');
  assert.equal(layerStyle.backgroundPosition, '25% 75%');
  assert.equal(layerStyle.transformOrigin, '25% 75%');
  assert.equal(layerStyle.transform, 'scale(1.5000)');

  // No wallpaper clears inline backgroundColor so CSS solid editorial theme takes effect
  vm.runInContext('bgImage = ""; applyLook();', sandbox);
  assert.equal(layerStyle.backgroundImage, 'none');
  assert.equal(layerStyle.backgroundColor, '');
  assert.equal(bodyClasses.has('has-bg'), false);
});

test('Mobile settings auto-save triggers only on real dirty state, never from enabled #saveCfg', () => {
  const ctx = createSandbox();
  const shouldSave = ctx.MHWEB.mobile.shouldTriggerSettingsAutoSave;

  // Clean settings page with enabled #saveCfg must NOT trigger auto-save or false dirty state
  assert.equal(shouldSave({
    isMobile: true,
    autoSaving: false,
    saveBtnDisabled: false,
    saveBarShown: false,
    configDirty: false,
  }), false);

  // Desktop mode never triggers mobile auto-save
  assert.equal(shouldSave({
    isMobile: false,
    autoSaving: false,
    saveBtnDisabled: false,
    saveBarShown: true,
    configDirty: true,
  }), false);

  // Real dirty state (#saveBar.show or MHSET_DIRTY.config) triggers auto-save
  assert.equal(shouldSave({
    isMobile: true,
    autoSaving: false,
    saveBtnDisabled: false,
    saveBarShown: true,
    configDirty: false,
  }), true);
  assert.equal(shouldSave({
    isMobile: true,
    autoSaving: false,
    saveBtnDisabled: false,
    saveBarShown: false,
    configDirty: true,
  }), true);

  // Re-entrant or in-flight save is blocked
  assert.equal(shouldSave({
    isMobile: true,
    autoSaving: true,
    saveBtnDisabled: false,
    saveBarShown: true,
    configDirty: true,
  }), false);
  assert.equal(shouldSave({
    isMobile: true,
    autoSaving: false,
    saveBtnDisabled: true,
    saveBarShown: true,
    configDirty: true,
  }), false);
});

function installManualTimers(ctx) {
  let seq = 0;
  const timers = new Map();
  ctx.setTimeout = (fn, ms) => {
    const id = ++seq;
    timers.set(id, { fn, ms });
    return id;
  };
  ctx.clearTimeout = (id) => { timers.delete(id); };
  return {
    flush() {
      const items = [...timers.values()];
      timers.clear();
      for (const t of items) t.fn();
    },
  };
}

function makeSettingsAutoSaveHarness(ctx) {
  ctx.MHWEB._m.state.device = { mobile: true };
  ctx.MHWEB._m.scheduleSync = () => {};
  const listeners = {};
  const tabSet = {
    __mhAutoSaveBound: false,
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
  };
  ctx.document = {
    getElementById: (id) => (id === 'tab-set' ? tabSet : null),
    querySelectorAll: () => [],
  };
  const timers = installManualTimers(ctx);
  ctx.MHWEB._m.bindMobileSettingsAutoSave();
  return { listeners, timers };
}

test('Mobile settings auto-save resets autoSaving after saveConfig throws synchronously', async () => {
  const ctx = createSandbox();
  const M = ctx.MHWEB._m;
  const { listeners, timers } = makeSettingsAutoSaveHarness(ctx);
  let saves = 0;
  let shouldThrow = true;
  ctx.MHSET_DIRTY = () => ({ config: true, channels: false });
  ctx.saveConfig = () => {
    saves += 1;
    if (shouldThrow) throw new Error('boom');
    return Promise.resolve();
  };
  const emitChange = () => {
    for (const fn of listeners.change || []) fn({ target: { closest: () => null } });
  };

  emitChange();
  let threw = false;
  try { timers.flush(); } catch (e) { threw = true; }
  assert.equal(saves, 1);
  // 即使 saveConfig 同步抛错，autoSaving 也必须复位，后续自动保存不能被永久门控
  assert.equal(M.state.autoSaving, false, `flush threw=${threw}`);

  shouldThrow = false;
  emitChange();
  timers.flush();
  await new Promise((r) => setImmediate(r));
  assert.equal(saves, 2);
  assert.equal(M.state.autoSaving, false);
});

test('Mobile settings channel auto-save flag is not dropped by a following text input debounce', async () => {
  const ctx = createSandbox();
  const M = ctx.MHWEB._m;
  const { listeners, timers } = makeSettingsAutoSaveHarness(ctx);
  let chanSaves = 0;
  ctx.MHSET_DIRTY = () => ({ config: false, channels: true });
  ctx.saveConfig = () => Promise.resolve();
  ctx.chanSaveChannels = () => {
    chanSaves += 1;
    return Promise.resolve();
  };

  const chanTarget = { closest: (s) => (s === '#chanList, #chanRules' ? {} : null) };
  for (const fn of listeners.change || []) fn({ target: chanTarget });
  const textTarget = { tagName: 'INPUT', type: 'text', closest: () => null };
  for (const fn of listeners.input || []) fn({ target: textTarget });
  timers.flush();
  await new Promise((r) => setImmediate(r));
  assert.equal(chanSaves, 1);
  assert.equal(M.state.autoSaving, false);
});

test('Mobile settings simple toggle row toggles checkbox when tapping the row info text', () => {
  const ctx = createSandbox();
  const M = ctx.MHWEB._m;
  M.state.device = { mobile: true };

  function splitTop(sel) {
    const out = [];
    let depth = 0;
    let cur = '';
    for (const ch of sel) {
      if (ch === '(' || ch === '[') depth += 1;
      if (ch === ')' || ch === ']') depth -= 1;
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  function tokenize(sel) {
    const tokens = [];
    let i = 0;
    let comb = null;
    while (i < sel.length) {
      while (sel[i] === ' ') i += 1;
      if (sel[i] === '>') { comb = '>'; i += 1; continue; }
      let depth = 0;
      const start = i;
      while (i < sel.length) {
        const ch = sel[i];
        if (ch === '(' || ch === '[') depth += 1;
        else if (ch === ')' || ch === ']') depth -= 1;
        else if (depth === 0 && (ch === ' ' || ch === '>')) break;
        i += 1;
      }
      tokens.push({ comp: sel.slice(start, i), comb: comb || (tokens.length ? ' ' : null) });
      comb = null;
    }
    return tokens;
  }
  function matchCompound(el, comp, scope) {
    comp = comp.trim();
    if (comp === ':scope') return el === scope;
    if (comp.startsWith(':scope')) {
      if (el !== scope) return false;
      comp = comp.slice(6);
    }
    const nots = [];
    comp = comp.replace(/:not\(([^)]*)\)/g, (_, inner) => { nots.push(inner); return ''; });
    if (comp.includes(':only-child')) {
      comp = comp.replace(':only-child', '');
      const p = el.parentNode;
      if (!p || p.children.length !== 1 || p.children[0] !== el) return false;
    }
    for (const n of nots) if (matchCompound(el, n, scope)) return false;
    const reAttr = /\[([\w-]+)(?:=["']?([^\]"']*)["']?)?\]/g;
    let m;
    while ((m = reAttr.exec(comp))) {
      const name = m[1];
      const val = m[2];
      const actual = name === 'type' ? el.type : (name === 'hidden' ? el.hidden : el.attrs[name]);
      if (val === undefined) { if (!actual) return false; }
      else if (String(actual) !== val) return false;
    }
    comp = comp.replace(reAttr, '');
    const tagM = comp.match(/^[a-zA-Z]+/);
    if (tagM && el.tagName.toLowerCase() !== tagM[0].toLowerCase()) return false;
    for (const x of comp.matchAll(/\.([\w-]+)/g)) {
      if (!el.classList.contains(x[1])) return false;
    }
    return true;
  }
  function matches(el, sel, scope) {
    for (const one of splitTop(sel)) {
      const tokens = tokenize(one);
      if (!tokens.length) continue;
      const rec = (node, idx) => {
        if (!node || !matchCompound(node, tokens[idx].comp, scope)) return false;
        if (idx === 0) return true;
        if (tokens[idx].comb === '>') return rec(node.parentNode, idx - 1);
        let p = node.parentNode;
        while (p) { if (rec(p, idx - 1)) return true; p = p.parentNode; }
        return false;
      };
      if (rec(el, tokens.length - 1)) return true;
    }
    return false;
  }
  class FakeEl {
    constructor(tag, cls) {
      this.tagName = tag.toUpperCase();
      this._cls = new Set(String(cls || '').split(/\s+/).filter(Boolean));
      this.parentNode = null;
      this.children = [];
      this._listeners = new Map();
      this.textContent = '';
      this.disabled = false;
      this.hidden = false;
      this.attrs = {};
      this.type = '';
      this.classList = {
        add: (...cs) => cs.forEach((c) => this._cls.add(c)),
        remove: (...cs) => cs.forEach((c) => this._cls.delete(c)),
        toggle: (c, on) => {
          const next = on === undefined ? !this._cls.has(c) : !!on;
          if (next) this._cls.add(c); else this._cls.delete(c);
          return next;
        },
        contains: (c) => this._cls.has(c),
      };
    }
    append(child) { child.parentNode = this; this.children.push(child); return child; }
    removeAttribute() {}
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    descendants(out = []) {
      for (const c of this.children) { out.push(c); c.descendants(out); }
      return out;
    }
    querySelectorAll(sel) { return this.descendants().filter((el) => matches(el, sel, this)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    closest(sel) {
      let p = this;
      while (p) { if (matches(p, sel, null)) return p; p = p.parentNode; }
      return null;
    }
    click() { this._clicked = (this._clicked || 0) + 1; }
  }

  const tabSet = new FakeEl('div');
  tabSet.id = 'tab-set';
  const group = tabSet.append(new FakeEl('div', 'ws-group'));
  const row = group.append(new FakeEl('div', 'ws-row'));
  const info = row.append(new FakeEl('div', 'ws-row-info'));
  info.textContent = '自动同步';
  const ctl = row.append(new FakeEl('div', 'ws-row-ctl'));
  const label = ctl.append(new FakeEl('label', 'check'));
  const box = label.append(new FakeEl('input'));
  box.type = 'checkbox';
  box.disabled = false;

  ctx.document = {
    getElementById: (id) => (id === 'tab-set' ? tabSet : null),
    createElement: () => new FakeEl('span'),
  };
  M.enhanceMobileSettingsRows();
  assert.equal(row.classList.contains('mh-set-inline'), true);
  for (const fn of row._listeners.get('click') || []) fn({ target: info });
  assert.equal(box._clicked, 1);
});

test('Mobile anime finder strip pagination groups into clean 3-column pages without partial clipping', () => {
  const ctx = createSandbox();
  const paginate = ctx.MHWEB.mobile.paginateStripItems;
  const toHost = (pages) => Array.from(pages, (p) => Array.from(p));

  assert.deepEqual(toHost(paginate([], 3)), []);
  assert.deepEqual(toHost(paginate(['a', 'b', 'c'], 3)), [['a', 'b', 'c']]);
  assert.deepEqual(
    toHost(paginate([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3)),
    [[1, 2, 3], [4, 5, 6], [7, 8, 9], [10]],
  );
});

test('Mobile unified return stack resolves strictly top-to-bottom one layer per pop', () => {
  const ctx = createSandbox();
  const resolve = ctx.MHWEB.mobile.resolveTopMobileLayer;

  const state = {
    adjustOpen: true,
    sheetOpen: true,
    ctxOpen: true,
    aniCtxOpen: true,
    spOpen: true,
    rtFlyOpen: true,
    libSearchOpen: true,
    tab: 'look',
    lookSub: 'wall',
    setSub: '',
  };

  // 1. Level-3 adjuster sheet
  assert.equal(resolve(state), 'adjust');
  state.adjustOpen = false;
  // 2. Bottom sheet / context menus
  assert.equal(resolve(state), 'sheet');
  state.sheetOpen = false;
  assert.equal(resolve(state), 'ctx');
  state.ctxOpen = false;
  assert.equal(resolve(state), 'aniCtx');
  state.aniCtxOpen = false;
  // 3. Side drawers
  assert.equal(resolve(state), 'spdrawer');
  state.spOpen = false;
  assert.equal(resolve(state), 'rtFly');
  state.rtFlyOpen = false;
  // 4. Inline topbar search
  assert.equal(resolve(state), 'libSearch');
  state.libSearchOpen = false;
  // 5. Level-2 subpages
  assert.equal(resolve(state), 'lookSub');
  state.lookSub = '';
  assert.equal(resolve(state), '');

  assert.equal(resolve({ tab: 'set', setSub: 'general' }), 'setSub');
  assert.equal(resolve({ tab: 'recycle' }), 'recycle');
  assert.equal(resolve({ tab: 'lib' }), '');
});

test('site-defaults API stores desktop and mobile profiles independently and handles bgFrom desktop', async () => {
  const mod = await import('../functions/api/site-defaults.js');
  const kvStore = new Map();
  const env = {
    ADMIN_KEY: 'test-secret-key',
    SITE_DEFAULTS: {
      async get(k, type) {
        if (!kvStore.has(k)) return null;
        const raw = kvStore.get(k);
        return type === 'json' ? JSON.parse(raw) : raw;
      },
      async put(k, v) { kvStore.set(k, String(v)); },
      async delete(k) { kvStore.delete(k); },
    },
  };
  const mkReq = (url, method, body, key = 'test-secret-key') => new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { 'X-Admin-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  // 1. Unauthorized PUT rejected
  const unauth = await mod.onRequestPut({
    request: mkReq('https://example.test/api/site-defaults', 'PUT', { readerBg: 'xuan' }, 'wrong'),
    env,
  });
  assert.equal(unauth.status, 401);

  // 2. Publish desktop profile
  const putDesk = await mod.onRequestPut({
    request: mkReq('https://example.test/api/site-defaults', 'PUT', {
      presetName: '暗夜釉色',
      look: { bg: '#0d1524', accent: '#4fc3f7', radius: 16, cardAlpha: 0.14, maskRatio: 0.54, tone: 'dark' },
      readerBg: 'xuan',
      pdBarAlpha: 0.25,
      pdBarTone: 'dark',
      hasBg: true,
      bgVersion: 111,
    }),
    env,
  });
  assert.equal(putDesk.status, 200);
  const deskDoc = (await putDesk.json()).defaults;
  assert.equal(deskDoc.readerBg, 'xuan');
  assert.equal(deskDoc.hasBg, true);
  assert.equal(deskDoc.bgVersion, 111);

  // 3. Publish mobile profile sharing desktop wallpaper -> mobile hasBg/bgVersion must be cleared
  const putMob = await mod.onRequestPut({
    request: mkReq('https://example.test/api/site-defaults?profile=mobile', 'PUT', {
      presetName: '白玉',
      look: { bg: '#eef2f8', accent: '#1f6feb', radius: 18, cardAlpha: 0.32, maskRatio: 0.16, tone: 'light' },
      readerBg: 'snow',
      pdBarAlpha: 0.5,
      pdBarTone: 'light',
      hasBg: true,
      bgVersion: 111,
      bgFrom: 'desktop',
    }),
    env,
  });
  assert.equal(putMob.status, 200);
  const bothDoc = (await putMob.json()).defaults;
  assert.equal(bothDoc.readerBg, 'xuan');
  assert.equal(bothDoc.mobile.readerBg, 'snow');
  assert.equal(bothDoc.mobile.bgFrom, 'desktop');
  assert.equal(bothDoc.mobile.hasBg, false);
  assert.equal(bothDoc.mobile.bgVersion, 0);

  // 4. Deleting mobile profile preserves desktop profile
  const delMob = await mod.onRequestDelete({
    request: mkReq('https://example.test/api/site-defaults?profile=mobile', 'DELETE'),
    env,
  });
  assert.equal(delMob.status, 200);
  const afterDelMob = (await delMob.json()).defaults;
  assert.equal(afterDelMob.mobile, null);
  assert.equal(afterDelMob.readerBg, 'xuan');
});

test('virtual-api selects mobile site-defaults on narrow viewport and resolves shared desktop wallpaper', async () => {
  const ctx = createSandbox();
  ctx.window.innerWidth = 390;
  ctx.window.innerHeight = 844;
  ctx.MH_SITE_DEFAULTS = {
    look: { bg: '#0d1524', accent: '#4fc3f7', tone: 'dark', darkMode: true },
    readerBg: 'ink',
    pdBarAlpha: 0.1,
    pdBarTone: 'dark',
    hasBg: true,
    bgVersion: 222,
    mobile: {
      look: { bg: '#eef2f8', accent: '#1f6feb', tone: 'light', darkMode: false },
      readerBg: 'snow',
      pdBarAlpha: 0.4,
      pdBarTone: 'light',
      hasBg: false,
      bgVersion: 0,
      bgFrom: 'desktop',
    },
  };

  const cfgRes = await ctx.MHWEB.virtualApi.handleRequest('GET', '/api/config', new URLSearchParams(), null);
  const { config: cfg } = await cfgRes.json();
  assert.equal(cfg.readerBg, 'snow');
  assert.equal(cfg.pdBarAlpha, 0.4);
  assert.equal(cfg.pdBarTone, 'light');
  assert.equal(cfg.look.bg, '#eef2f8');

  const bgRes = await ctx.MHWEB.virtualApi.handleRequest('GET', '/api/bg', new URLSearchParams(), null);
  const bg = await bgRes.json();
  assert.equal(bg.dataUrl, '/api/site-defaults/bg?v=222');
});

test('boot-shim closes reader on native Esc fullscreen exit without closing on programmatic restore', async () => {
  const listeners = new Map();
  const emit = (type, ev = {}) => {
    for (const fn of listeners.get(type) || []) fn(ev);
  };
  let fsEl = null;
  const docEl = {
    requestFullscreen: async () => {
      fsEl = docEl;
      emit('fullscreenchange');
    },
  };
  const doc = {
    documentElement: docEl,
    body: { classList: { add() {} } },
    readyState: 'loading',
    get fullscreenElement() { return fsEl; },
    exitFullscreen: async () => {
      fsEl = null;
      emit('fullscreenchange');
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  let closeCount = 0;
  const fullSyncCalls = [];
  const ctx = {
    console,
    URL,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
    document: doc,
    location: { href: 'https://manganest-web.pages.dev/', origin: 'https://manganest-web.pages.dev' },
    readerState: { open: true },
    readerClose: () => {
      closeCount += 1;
      ctx.readerState.open = false;
    },
    readerFullSync: (on) => fullSyncCalls.push(on),
    MHWEB: { virtualApi: { handleRequest: async () => new Response('{}') } },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'boot-images.js'), 'utf8'), ctx, { filename: 'boot-images.js' });
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'boot-shim.js'), 'utf8'), ctx, { filename: 'boot-shim.js' });

  // 1. Programmatic enter -> programmatic restore (e.g. pressing F / clicking toggle): stay in reader
  await ctx.manganest.api.mh_shell_ctl('max');
  assert.equal(doc.fullscreenElement, docEl);
  await ctx.manganest.api.mh_shell_ctl('restore');
  assert.equal(doc.fullscreenElement, null);
  assert.equal(closeCount, 0);
  assert.equal(ctx.readerState.open, true);

  // Wait for programmaticFsExit guard window to clear
  await new Promise((r) => setTimeout(r, 150));

  // 2. Enter fullscreen -> native browser Esc exit (fullscreenchange without programmatic restore): closes reader in 1 step
  await ctx.manganest.api.mh_shell_ctl('max');
  assert.equal(doc.fullscreenElement, docEl);
  fsEl = null;
  emit('fullscreenchange');
  assert.equal(closeCount, 1);
  assert.equal(ctx.readerState.open, false);
  assert.equal(fullSyncCalls.at(-1), false);

  // 3. Real load event clears data-mh-vloading on virtual <img>
  const img = { tagName: 'IMG', naturalWidth: 200, dataset: { mhVloading: '1' } };
  emit('load', { target: img });
  assert.equal(img.dataset.mhVloading, undefined);
});

test('boot-shim hides web download UI and expands player surface to the full stage', async () => {
  const mkEl = (id, sel) => ({
    id,
    nodeType: 1,
    style: {},
    hidden: false,
    matches(s) {
      return String(s).split(',').some((part) => part.trim() === sel);
    },
  });
  const topDlBtn = mkEl('topDlBtn', '#topDlBtn');
  const tabDl = mkEl('tab-dl', '#tab-dl');
  const afmodes = mkEl('afmodes', '.modal.anifinder .afmodes');
  const all = [topDlBtn, tabDl, afmodes];
  const stage = { getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 600 }) };
  const listeners = new Map();
  const doc = {
    documentElement: { style: {}, querySelectorAll: () => [] },
    body: {
      classList: { add() {} },
      querySelectorAll(sel) {
        if (sel === 'button') return [];
        return all.filter((el) => el.matches(sel));
      },
    },
    readyState: 'complete',
    getElementById(id) { return id === 'pdStage' ? stage : null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const layoutCalls = [];
  const ctx = {
    console, URL, Promise, Date, setTimeout, clearTimeout, document: doc,
    location: { href: 'https://manganest-web.pages.dev/', origin: 'https://manganest-web.pages.dev' },
    MHWEB: {
      virtualApi: { handleRequest: async () => new Response('{}') },
      playerSurface: {
        attach(r) { layoutCalls.push(['attach', r]); return { ok: true }; },
        applyLayout(r) { layoutCalls.push(['layout', r]); },
      },
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'boot-images.js'), 'utf8'), ctx, { filename: 'boot-images.js' });
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'boot-shim.js'), 'utf8'), ctx, { filename: 'boot-shim.js' });

  // 下载入口（顶栏按钮 / 下载整页）与搜索页「在线看 / 资源下载」分段器在网页版隐藏
  assert.equal(topDlBtn.hidden, true);
  assert.equal(topDlBtn.style.display, 'none');
  assert.equal(tabDl.hidden, true);
  assert.equal(tabDl.style.display, 'none');
  assert.equal(afmodes.hidden, true);
  assert.equal(afmodes.style.display, 'none');

  // 点击顶栏下载按钮被拦截
  let blocked = false;
  for (const fn of listeners.get('click') || []) {
    fn({
      target: {
        closest(sel) { return String(sel).includes('#topDlBtn') ? topDlBtn : null; },
      },
      preventDefault() { blocked = true; },
      stopPropagation() {},
      stopImmediatePropagation() {},
    });
  }
  assert.equal(blocked, true);

  // 宿主收到的是整个 #pdStage 矩形，而不是内接后的视频矩形
  const vidRect = { x: 140, y: 80, w: 720, h: 540, dpr: 2, vw: 1280, vh: 720, r: 14 };
  await ctx.manganest.api.mh_player_attach(vidRect);
  await ctx.manganest.api.mh_player_layout(vidRect);
  const stageRect = { x: 100, y: 50, w: 800, h: 600, dpr: 2, vw: 1280, vh: 720, r: 14 };
  assert.equal(layoutCalls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(layoutCalls[0][1])), stageRect);
  assert.deepEqual(JSON.parse(JSON.stringify(layoutCalls[1][1])), stageRect);

  // 0×0（舞台无效）原样传给宿主，让画面层收起
  const dead = { x: 0, y: 0, w: 0, h: 0, dpr: 1, vw: 1280, vh: 720, r: 0 };
  await ctx.manganest.api.mh_player_layout(dead);
  assert.deepEqual(JSON.parse(JSON.stringify(layoutCalls[2][1])), dead);
});

test('web player surface uses black backdrop above wallpaper layers and web CSS hides download entries', () => {
  const surface = fs.readFileSync(path.join(SHIM_DIR, 'surface-dom.js'), 'utf8');
  const css = fs.readFileSync(path.join(SHIM_DIR, 'web-shim.css'), 'utf8');
  assert.match(surface, /z-index:2/);
  assert.match(surface, /background:#000/);
  assert.equal(css.includes('body.mh-web #topDlBtn'), true);
  assert.equal(css.includes('body.mh-web #tab-dl'), true);
  assert.equal(css.includes('body.mh-web .modal.anifinder .afmodes'), true);
});

test('Anime scan skips .mhcache, noise dirs, loose root videos, and container dirs', async () => {
  const ctx = createSandbox();
  const mkFile = (name) => {
    const b = new Blob([new Uint8Array(16)]);
    b.name = name;
    b.lastModified = 1700000000000;
    return { kind: 'file', name, getFile: async () => b };
  };
  const mkDir = (name, entries) => ({
    kind: 'directory',
    name,
    queryPermission: async () => 'granted',
    async *entries() { for (const pair of entries) yield pair; },
    getDirectoryHandle: async (n) => {
      const found = entries.find(([k, v]) => k === n && v.kind === 'directory');
      if (!found) throw new Error('missing');
      return found[1];
    },
  });

  const mhCacheDir = mkDir('.mhcache', [
    ['online', mkDir('online', [['cached_ep01.mp4', mkFile('cached_ep01.mp4')]])],
  ]);
  const tmpDir = mkDir('tmp', [['temp_clip.mp4', mkFile('temp_clip.mp4')]]);
  const realShow = mkDir('无职转生 第三季', [
    ['[ANi] Mushoku Tensei S03E01.mp4', mkFile('[ANi] Mushoku Tensei S03E01.mp4')],
  ]);
  const rootHandle = mkDir('AnimeLibrary', [
    ['.mhcache', mhCacheDir],
    ['tmp', tmpDir],
    ['loose_cached.mp4', mkFile('loose_cached.mp4')],
    ['无职转生 第三季', realShow],
  ]);

  ctx.MHWEB.vfs.localHandles.set('local:/AnimeLibrary', rootHandle);
  const res = await ctx.MHWEB.vfs.scanAnimeRoots(['local:/AnimeLibrary'], { allowPrompt: true });
  assert.equal(res.ver, 3);
  assert.equal(res.files.length, 1);
  assert.deepEqual(res.series.map((s) => s.name), ['无职转生 第三季']);
});

test('Anime episode sort orders mixed S01E01..03 and [04]..08 sequentially and puts unnumbered last', async () => {
  const ctx = createSandbox();
  const mkFile = (name) => {
    const b = new Blob([new Uint8Array(16)]);
    b.name = name;
    b.lastModified = 1700000000000;
    return { kind: 'file', name, getFile: async () => b };
  };
  const mkDir = (name, entries) => ({
    kind: 'directory',
    name,
    queryPermission: async () => 'granted',
    async *entries() { for (const pair of entries) yield pair; },
    getDirectoryHandle: async (n) => {
      const found = entries.find(([k, v]) => k === n && v.kind === 'directory');
      if (!found) throw new Error('missing');
      return found[1];
    },
  });

  const names = [
    '[云光字幕组] 学生会也有洞! [04][1080p].mp4',
    '[ANi] 学生会也有洞! - 08 [1080P].mp4',
    '学生会也有洞! - S01E02 [KitaujiSub].mp4',
    '学生会也有洞! - S01E01 [KitaujiSub].mp4',
    '学生会也有洞! - S01E03 [KitaujiSub].mkv',
    '[云光字幕组] 学生会也有洞! [05][1080p].mp4',
    'PV_extra.mp4',
  ];
  const showDir = mkDir('学生会也有洞！ [bgm-554779]', names.map((n) => [n, mkFile(n)]));
  const rootHandle = mkDir('AnimeLibrary', [['学生会也有洞！ [bgm-554779]', showDir]]);

  ctx.MHWEB.vfs.localHandles.set('local:/AnimeLibrary', rootHandle);
  const res = await ctx.MHWEB.vfs.scanAnimeRoots(['local:/AnimeLibrary'], { allowPrompt: true });
  assert.deepEqual(Array.from(res.series[0].eps, (e) => e.e), [1, 2, 3, 4, 5, 8, 0]);
});

test('onlineAnime.getSubject resolves [bgm-ID] from dir or local animeIndex before keyword search', async () => {
  const ctx = createSandbox();
  const seenUrls = [];
  ctx.MHWEB.origFetch = async (url) => {
    seenUrls.push(String(url));
    return new Response(JSON.stringify({
      id: 554779,
      name: '生徒会にも穴はある！',
      name_cn: '学生会也有洞！',
      images: { common: 'https://lain.bgm.tv/pic/cover/c/554779.jpg' },
      rating: { score: 7.8, rank: 100, total: 500 },
      tags: [{ name: '校园' }, { name: '喜剧' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  ctx.MHWEB.vfs.animeIndex = {
    ver: 2,
    files: [],
    series: [{ dir: 'local:/AnimeLibrary/学生会也有洞！ [bgm-554779]', name: '学生会也有洞！', bgmId: 554779 }],
    ts: 1,
    at: '',
  };

  // 1. Lookup via dir containing [bgm-554779]
  const byDir = await ctx.MHWEB.onlineAnime.getSubject({
    dir: 'local:/AnimeLibrary/学生会也有洞！ [bgm-554779]',
    name: '学生会也有洞!',
  });
  assert.equal(byDir.ok, true);
  assert.equal(byDir.id, 554779);
  assert.equal(byDir.cover, 'https://lain.bgm.tv/pic/cover/c/554779.jpg');
  assert.ok(seenUrls[0].includes(encodeURIComponent('https://api.bgm.tv/v0/subjects/554779')));

  // 2. Lookup by bare name (as anime-onsrc.js does) hits the same bgmId via local index
  const byName = await ctx.MHWEB.onlineAnime.getSubject({ name: '学生会也有洞!' });
  assert.equal(byName.ok, true);
  assert.equal(byName.id, 554779);
  assert.deepEqual(byName.tags, ['校园', '喜剧']);
});

test('GLASS_PRESETS v9 8 presets (4 dark / 4 light, no purple) and preserves --glass-tint in no-bg CSS', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const appSrc = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'ui-appearance.js'), 'utf8');
  const adminSrc = fs.readFileSync(path.join(repoRoot, 'webapp', 'admin.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', '05c-controls.css'), 'utf8');

  const sandbox = {
    window: {},
    document: { documentElement: { style: { setProperty() {} } }, body: { classList: { toggle() {} }, style: { setProperty() {} } } },
    localStorage: { getItem: () => null, setItem() {} },
    $: () => null,
    toast() {},
    bgImage: '',
    SHELL: {},
  };
  vm.createContext(sandbox);
  const coreSrc = fs.readFileSync(path.resolve(__dirname, '../../desktop/web/look-core.js'), 'utf8');
  vm.runInContext(coreSrc + '\n' + appSrc + '\nthis.__presets = GLASS_PRESETS;', sandbox);

  const presets = sandbox.__presets;
  assert.equal(presets.length, 8);
  assert.equal(presets.some((p) => p.name === '紫色心情' || p.name === '纯透明'), false);
  assert.deepEqual(
    Array.from(presets, (p) => p.name),
    ['深空石墨', '曜石黑', '极光青', '暗夜釉色', '冷雾冰', '白玉', '奶油纸', '青瓷'],
  );
  assert.deepEqual(
    Array.from(presets, (p) => p.look.tone),
    ['dark', 'dark', 'dark', 'dark', 'light', 'light', 'light', 'light'],
  );
  assert.deepEqual(
    Array.from(presets, (p) => p.look.cardAlpha),
    [0.38, 0.36, 0.38, 0.38, 0.7, 0.72, 0.74, 0.7],
  );
  assert.deepEqual(
    Array.from(presets, (p) => p.look.scrimBlur),
    [0, 0, 0, 0, 0, 0, 0, 0],
  );
  assert.deepEqual(
    Array.from(presets, (p) => p.look.maskRatio),
    [0.30, 0.32, 0.28, 0.30, 0.19, 0.19, 0.19, 0.19],
  );
  assert.deepEqual(
    Array.from(presets, (p) => p.look.accent),
    ['#38bdf8', '#22d3ee', '#2dd4bf', '#60a5fa', '#0284c7', '#0ea5e9', '#0284c7', '#0d9488'],
  );
  // preset 0 = 深空石墨（也是出厂 FACTORY_LOOK 来源）
  assert.equal(presets[0].look.bg, '#111113');
  assert.equal(presets[0].look.glassTint, '#1c1d21');
  assert.equal(presets[0].look.cardAlpha, 0.38);
  assert.equal(presets[0].look.maskRatio, 0.30);
  assert.equal(presets[0].look.radius, 18);
  assert.equal(presets[0].look.scrimBlur, 0);
  // preset 4 = 冷雾冰（row 2 首项浅色）
  assert.equal(presets[4].look.bg, '#e5eef9');
  assert.equal(presets[4].look.cardAlpha, 0.7);
  assert.equal(presets[4].look.scrimBlur, 0);
  assert.equal(presets[4].look.accent, '#0284c7');
  const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  for (let i = 0; i < 4; i += 1) {
    assert.equal(presets[i].look.tone, 'dark', `row 1 preset ${presets[i].name} must be dark`);
  }
  for (let i = 4; i < 8; i += 1) {
    assert.equal(presets[i].look.tone, 'light', `row 2 preset ${presets[i].name} must be light`);
  }
  for (const p of presets) {
    assert.equal(p.look.scrimBlur, 0, `${p.name} default scrimBlur must be 0 so wallpaper stays crisp`);
    assert.ok(p.look.cardAlpha > 0, `${p.name} cardAlpha must be > 0`);
    const [r, g, b] = hexRgb(p.look.accent);
    assert.ok(g > r && b > r, `${p.name} accent ${p.look.accent} must be blue/cyan/teal, not violet`);
  }

  assert.equal(adminSrc.includes("name: '紫色心情'"), false);
  assert.equal(adminSrc.includes("name: '纯透明'"), false);
  assert.ok(adminSrc.includes('/look-core.js'));
  for (const name of ['深空石墨', '曜石黑', '极光青', '暗夜釉色', '冷雾冰', '白玉', '奶油纸', '青瓷']) {
    assert.ok(coreSrc.includes(`name: '${name}'`), `look-core.js must define preset ${name}`);
  }
  assert.equal(coreSrc.includes("name: '紫色心情'"), false);
  assert.equal(coreSrc.includes("name: '纯透明'"), false);

  const noBgBlock = cssSrc.slice(cssSrc.indexOf('body:not(.has-bg):not(.dark){'), cssSrc.indexOf('body:not(.has-bg) .statusbar'));
  assert.ok(noBgBlock.includes('rgb(var(--glass-tint))'), 'no-bg surfaces must derive from --glass-tint');
  assert.equal(noBgBlock.includes('#ffffff'), false, 'no-bg light surfaces must not hardcode #ffffff');
  assert.equal(noBgBlock.includes('#14171d'), false, 'no-bg dark surfaces must not hardcode #14171d');
});

test('Anime resume advances near episode end, never regresses on rewatch, and uses concise labels', async () => {
  const ctx = createSandbox();
  const postJson = async (url, body) => {
    const resp = await ctx.MHWEB.virtualApi.handleRequest('POST', url, new URLSearchParams(''), JSON.stringify(body));
    return resp.json();
  };
  const getJson = async (url) => {
    const resp = await ctx.MHWEB.virtualApi.handleRequest('GET', url, new URLSearchParams(''), null);
    return resp.json();
  };

  // 第 5 集看到最后两分多钟（>=90%）→ 继续观看推进到第 6 集
  const p5 = await postJson('/api/anime/progress', {
    name: '水星领航员 第一季', ep: 5, label: '第 5 集',
    pos: 1310, duration: 1440, done: false, count: 13,
  });
  assert.equal(p5.ok, true);
  assert.equal(p5.done, true);
  let res = await getJson('/api/anime/resume');
  assert.equal(res.items[0].ep, 6);
  assert.equal(res.items[0].label, '第 6 集');
  assert.equal(res.items[0].nextUp, true);

  // 回看第 1 集或重看第 5 集前 30 秒，进度都不允许回退
  const p1 = await postJson('/api/anime/progress', {
    name: '水星领航员 第一季', ep: 1, label: '第 1 集',
    pos: 30, duration: 1440, done: false, count: 13,
  });
  assert.equal(p1.maxEp, 5);
  assert.equal(p1.maxDone, true);
  const rw5 = await postJson('/api/anime/progress', {
    name: '水星领航员 第一季', ep: 5, label: '第 5 集',
    pos: 30, duration: 1440, done: false, count: 13,
  });
  assert.equal(rw5.done, true);
  assert.equal(rw5.pos, 1310);

  res = await getJson('/api/anime/resume');
  assert.equal(res.items[0].ep, 6);
  assert.equal(res.items[0].label, '第 6 集');

  // 文案契约：左栏继续观看不带「下一集 · 」，详情页已看改为「已看到」
  const repoRoot = path.resolve(__dirname, '../..');
  const railSrc = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'rail-resume.js'), 'utf8');
  const animeSrc = ['anime.js', 'anime/watch.js'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const onsrcSrc = ['anime-onsrc.js', 'onsrc/dom.js'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  assert.equal(railSrc.includes('下一集 · '), false);
  assert.equal(animeSrc.includes('<span class="epst done">已看到</span>'), true);
  assert.equal(onsrcSrc.includes('<span class="epst done">已看到</span>'), true);
});

test('Cloud sync status endpoint reports WebDAV targets and rejects cloud sync when unconfigured', async () => {
  const ctx = createSandbox();
  const stResp = await ctx.MHWEB.virtualApi.handleRequest('GET', '/api/sync/status', new URLSearchParams(''), null);
  const st = await stResp.json();
  assert.equal(st.ok, true);
  assert.equal(st.ready, false);
  assert.deepEqual(st.targets, []);

  const failResp = await ctx.MHWEB.virtualApi.handleRequest('POST', '/api/sync/cloud', new URLSearchParams(''), '{}');
  const failDoc = await failResp.json();
  assert.equal(failDoc.ok, false);
});

test('Anime progress manage endpoint supports custom episode, pin, hide, mark_all and reset', async () => {
  const ctx = createSandbox();
  const postJson = async (p, body) => (await ctx.MHWEB.virtualApi.handleRequest('POST', p, new URLSearchParams(''), JSON.stringify(body))).json();
  const getJson = async (p) => (await ctx.MHWEB.virtualApi.handleRequest('GET', p, new URLSearchParams(''), null)).json();

  let r = await postJson('/api/anime/progress/manage', { action: 'set_ep', name: '水星领航员 第一季', ep: 4, done: true, count: 13 });
  assert.equal(r.ok, true);
  let res = await getJson('/api/anime/resume');
  assert.equal(res.items[0].ep, 5);
  assert.equal(res.items[0].nextUp, true);

  r = await postJson('/api/anime/progress/manage', { action: 'pin', name: '水星领航员 第一季' });
  assert.equal(r.pinned, true);
  res = await getJson('/api/anime/resume');
  assert.equal(res.items[0].pinned, true);

  r = await postJson('/api/anime/progress/manage', { action: 'hide', name: '水星领航员 第一季' });
  assert.equal(r.hidden, true);
  res = await getJson('/api/anime/resume');
  assert.equal(res.items.length, 0);

  r = await postJson('/api/anime/progress/manage', { action: 'mark_all', name: '水星领航员 第一季', count: 13 });
  assert.equal(r.ep, 13);
  res = await getJson('/api/anime/resume');
  assert.equal(res.items[0].ep, 13);
  assert.equal(res.items[0].done, true);

  r = await postJson('/api/anime/progress/manage', { action: 'reset', name: '水星领航员 第一季' });
  assert.equal(r.reset, true);
  res = await getJson('/api/anime/resume');
  assert.equal(res.items.length, 0);

  // 契约回归检查：播放器无侧边栏内部退出键、快捷键仅在右键菜单、showBars 不销毁弹幕、搜索页保留 .shelf 节点
  const repoRoot = path.resolve(__dirname, '../..');
  const pdJs = ['player-dock.js', ...fs.readdirSync(path.join(repoRoot, 'desktop', 'web', 'player')).filter((f) => f.endsWith('.js')).map((f) => 'player/' + f)]
    .map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const pdCss = fs.readdirSync(path.join(repoRoot, 'desktop', 'web', 'css')).filter((f) => /^12.*\.css$/.test(f)).sort()
    .map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', f), 'utf8')).join('\n');
  const finderJs = ['anime-finder.js', ...fs.readdirSync(path.join(repoRoot, 'desktop', 'web', 'finder')).filter((f) => f.endsWith('.js')).map((f) => 'finder/' + f)]
    .map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  assert.equal(pdJs.includes('pdMenuClose'), false);
  assert.equal(pdJs.includes("ctxItem('快捷键'"), true);
  assert.equal(pdJs.includes('<span>快捷键（?）</span>'), false);
  assert.equal(pdCss.includes('@property --pd-fade-top'), true);
  assert.equal(pdCss.includes('.pdprev-pop.has-img'), true);
  assert.equal(finderJs.includes('stashHomeShelf'), true);

  // Phase 2 Apple TV+ / Infuse 视觉与圆角联动、播放器抽屉/滑条与弹幕平滑重排契约检查
  const wsCss = ['05-workspace.css', '05e-tokens-root.css'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', f), 'utf8')).join('\n');
  const flowCss = ['07-flows.css', '07b-anime-grid.css', '07c-anime-panels.css'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', f), 'utf8')).join('\n');
  const detCss = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', '14-detail-c.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'ui-appearance.js'), 'utf8');
  const dmJs = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'player', 'danmaku.js'), 'utf8');
  assert.equal(wsCss.includes('--row-hover:'), true);
  assert.equal(wsCss.includes('--row-hover-edge:'), true);
  assert.equal(wsCss.includes('--poster-rim:'), true);
  assert.equal(wsCss.includes('inset 2.5px 0 0 var(--accent)'), false);
  assert.equal(flowCss.includes('inset 2.5px 0 0 var(--accent)'), false);
  assert.equal(flowCss.includes('.stripcell:hover{outline:'), false);
  assert.equal(flowCss.includes('box-shadow:inset 0 0 0 1px var(--row-hover-edge);'), true);
  assert.equal(flowCss.includes('@property --mn-fade-top'), true);
  assert.equal(finderJs.includes('<span class="stripcap">'), true);
  assert.equal(detCss.includes('var(--poster-shadow)'), true);
  assert.match(detCss, /\.andetcov\s*\{[^}]*corner-shape:\s*squircle/);
  assert.equal(appJs.includes("'--radius-md'"), true);
  assert.equal(appJs.includes("'--pd-r'"), true);
  assert.equal(pdCss.includes('::-webkit-slider-runnable-track'), true);
  assert.equal(pdCss.includes('::-moz-range-progress'), true);
  assert.equal(pdCss.includes('.pdmh{'), true);
  assert.equal(pdCss.includes('.pdcard{'), true);
  assert.equal(pdJs.includes('dmReqSeq'), true);
  assert.equal(pdJs.includes('menuRenderedKind'), true);
  assert.equal(pdJs.includes('<div class="pddm" id="pdDm"'), true);
  assert.equal(pdCss.includes('.pddm-scroll{'), true);
  assert.equal(dmJs.includes('_reflowActive'), true);
  assert.equal(dmJs.includes('willScrollCollide'), true);
  assert.equal(dmJs.includes('Engine.prototype.hold'), true);
  assert.equal(pdJs.includes('resetDmPlaybackGate'), true);
  assert.equal(pdJs.includes('S.dmStarted'), true);
  const surfaceJs = ['player-surface.js', 'surface-dom.js', 'surface-open.js', 'surface-cmd.js']
    .map((f) => fs.readFileSync(path.join(repoRoot, 'webapp', 'web-shim', f), 'utf8')).join('\n');
  assert.equal(surfaceJs.includes('this.video.seeking'), true);

  // 侧边栏拖拉调宽 + Bangumi 正片完结判定 + 手动标记已看完（详情页 & 卡片更多菜单）契约检查
  let fr = await postJson('/api/anime/progress/manage', { action: 'set_finished', name: '学生会也有洞！', value: true });
  assert.equal(fr.ok, true);
  assert.equal(fr.finished, true);
  let listRes = await getJson('/api/anime/list');
  assert.equal(listRes.seriesDone['学生会也有洞'], true);
  fr = await postJson('/api/anime/progress/manage', { action: 'set_finished', name: '学生会也有洞！', value: null });
  assert.equal(fr.finished, null);
  listRes = await getJson('/api/anime/list');
  assert.equal(listRes.seriesDone['学生会也有洞'], undefined);

  // evalBgmMainStatus 仅统计 Bangumi type=0 正片并区分连载/完结/剧场版
  const evalBgm = (...a) => ({ ...ctx.MHWEB.onlineAnime.evalBgmMainStatus(...a) });
  const airingDates = Array.from({ length: 12 }, (_, i) => i < 8 ? `2026-10-${String(i + 1).padStart(2, '0')}` : `2026-12-${String(i + 11).padStart(2, '0')}`);
  assert.deepEqual(evalBgm(12, '2026-10-01', 'TV', '', 12, airingDates, '2026-12-14'), { bgmEps: 12, bgmAired: 8, bgmFinished: false });
  const doneDates = Array.from({ length: 12 }, (_, i) => `2024-07-${String(i + 1).padStart(2, '0')}`);
  assert.deepEqual(evalBgm(12, '2024-07-01', 'TV', '', 12, doneDates, '2026-12-14'), { bgmEps: 12, bgmAired: 12, bgmFinished: true });
  assert.deepEqual(evalBgm(1, '2025-09-19', '剧场版', '', 0, [], '2026-12-14'), { bgmEps: 1, bgmAired: 1, bgmFinished: true });
  assert.deepEqual(evalBgm(1, '2027-01-10', '剧场版', '', 0, [], '2026-12-14'), { bgmEps: 1, bgmAired: 0, bgmFinished: false });

  const railJs = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'rail-compact.js'), 'utf8');
  const coreJs = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'core.js'), 'utf8');
  const aniJs = ['anime.js', ...fs.readdirSync(path.join(repoRoot, 'desktop', 'web', 'anime')).filter((f) => f.endsWith('.js')).map((f) => 'anime/' + f)]
    .map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const aniDetJs = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'anime-detail.js'), 'utf8');
  assert.equal(railJs.includes('mountResizer'), false);
  assert.equal(railJs.includes('railResize'), false);
  assert.equal(railJs.includes('railCompact'), false);
  assert.equal(railJs.includes('mh_rail_w'), false);
  assert.equal(/[.#]railresize\b/.test(flowCss), false);
  assert.equal(railJs.includes('rtFly'), true);
  assert.equal(railJs.includes('MHRT'), true);
  assert.equal(pdJs.includes('bindMenuResize'), true);
  assert.equal(pdCss.includes('.pdmenu-resize{'), true);
  assert.equal(coreJs.includes("id: 'finished'"), true);
  assert.equal(aniJs.includes('function completionInfo('), true);
  assert.equal(aniJs.includes('function toggleSeriesFinished('), true);
  assert.equal(aniDetJs.includes('data-a="finished"'), true);
  assert.equal(detCss.includes('.andfinbtn.on{'), true);
});

test('弹幕接口：记住的 sid 优先于标题搜索，集号越界时回退搜索', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;
  const asked = [];
  ctx.MHDanmaku = { parseDanmakuText: (txt) => (String(txt).includes('弹幕') ? [[1.5, 0, 25, 16777215, '弹幕']] : []) };
  ctx.fetch = async (url) => {
    const raw = String(url);
    const target = decodeURIComponent((new URL(raw, 'https://x/').searchParams.get('u')) || '');
    asked.push(target);
    const body = (txt) => ({ ok: true, text: async () => txt });
    if (target.includes('bangumi-data')) return body(JSON.stringify({ items: [] }));
    if (target.includes('season_id=400602')) {
      return body(JSON.stringify({ result: { episodes: [{ title: '1', cid: 11 }, { title: '2', cid: 22 }] } }));
    }
    if (target.includes('comment.bilibili.com/22.xml')) {
      return body('<i><d p="1.5,1,25,16777215,0,0,0,0">弹幕</d></i>');
    }
    if (target.includes('search/type')) {
      return body(JSON.stringify({ data: { result: [{ title: '进击的巨人', season_id: 999 }] } }));
    }
    return { ok: false, text: async () => '' };
  };

  // 记住 sid：直取 season_id，不打标题搜索
  const hit = await (await api.handleRequest('GET', '/api/anime/danmaku',
    new URLSearchParams('title=进击的巨人&ep=2&sid=400602&source=bili&force=1'), null)).json();
  assert.equal(hit.ok, true);
  assert.equal(hit.sid, 400602);
  assert.equal(hit.sidSource, 'bili');
  assert.equal(hit.items.length, 1);
  assert.equal(asked.some((u) => u.includes('search/type')), false);

  // 集号越界（该季只有 2 集）：回退按标题搜索，不报硬错误
  asked.length = 0;
  const miss = await (await api.handleRequest('GET', '/api/anime/danmaku',
    new URLSearchParams('title=进击的巨人&ep=9&sid=400602&source=bili&force=1'), null)).json();
  assert.equal(miss.ok, true);
  assert.equal(asked.some((u) => u.includes('search/type')), true);

  // 桌面播放器契约：读取 pref.dm、带上 sid、记住成功匹配、抽屉里有「清除」
  const repoRoot = path.resolve(__dirname, '../..');
  const pdJs = ['player-dock.js', 'player/danmaku-ui.js'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const pdCss = ['12-player-dock.css', '12b-player-menu.css'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', f), 'utf8')).join('\n');
  assert.equal(pdJs.includes('function seriesDmPref('), true);
  assert.equal(pdJs.includes('function rememberDmMatch('), true);
  assert.equal(pdJs.includes('function forgetDmSid('), true);
  assert.equal(pdJs.includes("'&sid=' + sentSid"), true);
  assert.equal(pdJs.includes('已为本番记住：'), true);
  assert.equal(pdCss.includes('.pddm-memo{'), true);
});

test('建议 5 契约：批量标已看完后撤销，seriesDone 与操作前逐键相等', async () => {
  const ctx = createSandbox();
  const postJson = async (p, body) => (await ctx.MHWEB.virtualApi.handleRequest('POST', p, new URLSearchParams(''), JSON.stringify(body))).json();
  const getJson = async (p) => (await ctx.MHWEB.virtualApi.handleRequest('GET', p, new URLSearchParams(''), null)).json();

  // 先给一部番留一个手动覆盖，再整批改
  let r = await postJson('/api/anime/progress/manage', { action: 'set_finished', name: '进击的巨人', value: true });
  assert.equal(r.finished, true);
  const before = (await getJson('/api/anime/list')).seriesDone || {};

  r = await postJson('/api/anime/progress/manage', {
    action: 'set_finished_many',
    items: [
      { name: '水星领航员 第一季', dir: '', value: true },
      { name: '学生会也有洞！', dir: '', value: false },
      { name: '进击的巨人', dir: '', value: null },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.updated, 3);
  const after = (await getJson('/api/anime/list')).seriesDone || {};
  assert.equal(after['水星领航员 第一季'], true);
  assert.equal(after['学生会也有洞'], false);
  assert.equal(after['进击的巨人'], undefined);

  // 撤销 = 按旧值整批回写
  r = await postJson('/api/anime/progress/manage', {
    action: 'set_finished_many',
    items: [
      { name: '水星领航员 第一季', dir: '', value: null },
      { name: '学生会也有洞！', dir: '', value: null },
      { name: '进击的巨人', dir: '', value: true },
    ],
  });
  assert.equal(r.updated, 3);
  const undone = (await getJson('/api/anime/list')).seriesDone || {};
  assert.deepEqual(undone, before);

  // 移出继续观看后 unhide 放回条目
  await postJson('/api/anime/progress/manage', { action: 'set_ep', name: '水星领航员 第一季', ep: 4, done: true, count: 13 });
  r = await postJson('/api/anime/progress/manage', { action: 'hide', name: '水星领航员 第一季' });
  assert.equal(r.hidden, true);
  assert.equal((await getJson('/api/anime/resume')).items.length, 0);
  r = await postJson('/api/anime/progress/manage', { action: 'unhide', name: '水星领航员 第一季' });
  assert.equal(r.hidden, false);
  assert.equal((await getJson('/api/anime/resume')).items.length, 1);
});

test('建议 3 契约：详情页放送徽章 + 片尾连播卡', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const pdJs = ['player-dock.js', 'player/chapters-next.js', 'player/keys.js'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const pdCss = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', '12-player-dock.css'), 'utf8');
  const detJs = ['anime-detail.js', ...fs.readdirSync(path.join(repoRoot, 'desktop', 'web', 'detail')).filter((f) => f.endsWith('.js')).map((f) => 'detail/' + f)]
    .map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const detCss = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', '14-detail-c.css'), 'utf8');
  const setJs = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'player-settings.js'), 'utf8');
  const html = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'index.html'), 'utf8');

  // 3.1 徽章：四种文案 + 单一补集入口
  assert.equal(detJs.includes('function paintAirBadge('), true);
  assert.equal(detJs.includes('function openFillBox('), true);
  assert.equal(detJs.includes('已完结 · 全 '), true);
  assert.equal(detJs.includes('连载中 · 更至第 '), true);
  assert.equal(detJs.includes('未开播'), true);
  assert.equal(/syncFinishedUI\(\);\s*\n\s*(?:fill\.)?paintAirBadge\(\);/.test(detJs), true);
  assert.equal(detCss.includes('.andair{'), true);
  assert.equal(detCss.includes('.andair[hidden]{display:none}'), true);
  assert.equal(detCss.includes('.andair.accent .andair-main'), true);

  // 3.2 连播卡：状态机 / 键盘 / 设置项 / 与「跳过片尾」同位
  assert.equal(pdJs.includes('function paintNextCard('), true);
  assert.equal(pdJs.includes('function nextCardPlayNow('), true);
  assert.equal(pdJs.includes('function nextCardStay('), true);
  assert.equal(pdJs.includes('S.stayOnEp = true'), true);
  assert.equal(pdJs.includes("if (S.nextCard === 'showing') { nextCardStay(); return; }"), true);
  assert.equal(pdJs.includes("e.key === 'Enter'"), true);
  assert.equal(pdJs.includes("if (on && sk && !sk.hidden) sk.hidden = true;"), true);
  assert.equal(pdCss.includes('.pdnext{'), true);
  assert.equal(pdCss.includes('.pdnext[hidden]{display:none}'), true);
  assert.equal(pdCss.includes('.pdnext.show{animation:pdnextIn var(--t-mid) var(--ease-out)}'), true);
  assert.equal(setJs.includes('pdNextCard'), true);
  assert.equal(html.includes('id="pdNextCard"'), true);
});

test('动画库多选与漫画库同款：框选复用 MARQUEE，不再自造划选', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const js = ['anime.js', 'anime/events.js'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const css = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', '08-interactions.css'), 'utf8');
  const flows = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'css', '07-flows.css'), 'utf8');
  // 同一份引擎、同一组目标：卡片网格 .anicell + 列表 .librow
  assert.equal(js.includes("MARQUEE.attach(body, '.anicell, .librow'"), true);
  assert.equal(js.includes('function wireAniMarquee('), true);
  // 自造的那套逐格划选必须删干净（pointerdown/move/endDrag + 吞 click）
  assert.equal(js.includes('function endDrag('), false);
  assert.equal(js.includes('suppressClick'), false);
  assert.equal(js.includes('body.classList.add(\'dragsel\')'), false);
  assert.equal(flows.includes('.anibody.dragsel'), false);
  // 拖动中的同款外围：body.marquee-drag 下禁用选中；悬浮条绝不让位（只有全部取消选中才收回）
  assert.equal(css.includes('body.marquee-drag #aniBatchActs'), false);
  assert.equal(css.includes('body.marquee-drag #libBatchActs'), false);
  assert.equal(css.includes('#libContent,#aniBody{user-select:none'), true);
});

test('idb.get returns primitives and plain objects without mutating onversionchange', async () => {
  const stores = { kv: new Map(), handles: new Map(), thumbs: new Map(), blobs: new Map() };
  const fakeDb = {
    objectStoreNames: { contains: (n) => Object.prototype.hasOwnProperty.call(stores, n) },
    createObjectStore(n) { stores[n] = new Map(); },
    close() {},
    transaction(storeName) {
      const map = stores[storeName];
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore() {
          return {
            get(key) {
              const req = { result: undefined, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                req.result = map.get(key);
                if (req.onsuccess) req.onsuccess();
              });
              return req;
            },
            put(val, key) {
              // Simulate structured clone rejecting Function properties (DataCloneError)
              if (val && typeof val === 'object') {
                for (const k of Object.keys(val)) {
                  if (typeof val[k] === 'function') {
                    const err = new Error('DataCloneError: function could not be cloned');
                    err.name = 'DataCloneError';
                    queueMicrotask(() => { tx.error = err; if (tx.onerror) tx.onerror(); });
                    return;
                  }
                }
              }
              map.set(key, val);
              queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
            },
            delete(key) {
              map.delete(key);
              queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
            },
          };
        },
      };
      return tx;
    },
  };

  const sandbox = {
    console,
    Promise,
    Map,
    Set,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Date,
    Math,
    JSON,
    Intl,
    URL,
    indexedDB: {
      open() {
        const req = { result: fakeDb, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => { if (req.onsuccess) req.onsuccess(); });
        return req;
      },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'idb.js'), 'utf8'), sandbox, { filename: 'idb.js' });

  await sandbox.MHWEB.idb.set('kv', 'bg_user_set', true);
  await sandbox.MHWEB.idb.set('kv', 'bg_data_url', 'data:image/png;base64,AAAA');
  await sandbox.MHWEB.idb.set('kv', 'pdf_pages:a', 42);
  await sandbox.MHWEB.idb.set('kv', 'config', { mangaRoot: 'local:/Books' });

  assert.equal(await sandbox.MHWEB.idb.get('kv', 'bg_user_set'), true);
  assert.equal(await sandbox.MHWEB.idb.get('kv', 'bg_data_url'), 'data:image/png;base64,AAAA');
  assert.equal(await sandbox.MHWEB.idb.get('kv', 'pdf_pages:a'), 42);

  const cfg = await sandbox.MHWEB.idb.get('kv', 'config');
  assert.equal(cfg.mangaRoot, 'local:/Books');
  assert.equal('onversionchange' in cfg, false, 'idb.get must never attach onversionchange to stored objects');
  // Re-writing the fetched object must succeed without DataCloneError
  cfg.mangaRoot = '';
  await sandbox.MHWEB.idb.set('kv', 'config', cfg);
  assert.equal((await sandbox.MHWEB.idb.get('kv', 'config')).mangaRoot, '');
});

test('Mobile authorization suppresses startup #mhPermBar, supports on-demand resolveFile, and falls back fullscreen on iOS', async () => {
  // 1. VFS on-demand permission in resolveFile(path, true) & dead-handle cleanup
  const ctx = createSandbox();
  let permState = 'prompt';
  let requestedMode = '';
  const fakeBlob = new Blob([new Uint8Array([1, 2, 3])]);
  fakeBlob.name = 'ep01.mp4';
  const rootHandle = {
    kind: 'directory',
    name: 'AnimeDir',
    async queryPermission() { return permState; },
    async requestPermission(opts) {
      requestedMode = opts && opts.mode;
      permState = 'granted';
      return 'granted';
    },
    async getDirectoryHandle() { return rootHandle; },
    async getFileHandle() { return { getFile: async () => fakeBlob }; },
  };
  ctx.MHWEB.vfs.localHandles.set('local:/AnimeDir', rootHandle);
  ctx.MHWEB.vfs.needsPermRoots.add('local:/AnimeDir');

  assert.equal(ctx.MHWEB.vfs.hasPendingPermissionFor('local:/AnimeDir/Show/ep01.mp4'), true);
  assert.equal(await ctx.MHWEB.vfs.resolveFile('local:/AnimeDir/Show/ep01.mp4', false), null);
  const resolved = await ctx.MHWEB.vfs.resolveFile('local:/AnimeDir/Show/ep01.mp4', true);
  assert.equal(resolved, fakeBlob);
  assert.equal(requestedMode, 'read');
  assert.equal(ctx.MHWEB.vfs.needsPermRoots.has('local:/AnimeDir'), false);

  // Dead handle without requestPermission is automatically unbound
  ctx.MHWEB.vfs.localHandles.set('local:/StaleDir', {
    kind: 'directory',
    name: 'StaleDir',
    async queryPermission() { return 'prompt'; },
  });
  const okStale = await ctx.MHWEB.vfs.ensurePathPermission('local:/StaleDir/book.cbz', true, false);
  assert.equal(okStale, false);
  assert.equal(ctx.MHWEB.vfs.localHandles.has('local:/StaleDir'), false);
  assert.equal(ctx.MHWEB.vfs.needsPermRoots.has('local:/StaleDir'), false);

  // pickDirectoryNative requests read-only mode
  let pickerOpts = null;
  ctx.window.showDirectoryPicker = async (opts) => {
    pickerOpts = opts;
    return { name: 'PickedRead', kind: 'directory' };
  };
  const mp = await ctx.MHWEB.vfs.pickDirectoryNative();
  assert.equal(mp, 'local:/PickedRead');
  assert.equal(pickerOpts.mode, 'read');

  // 2. Mobile boot-shim suppresses #mhPermBar, skips reader auto-fullscreen, and uses virtual fullscreen on iOS
  let permBarCreated = false;
  const tabLib = {
    appendChild() { permBarCreated = true; },
  };
  const doc = {
    documentElement: {}, // no requestFullscreen (iOS Safari)
    body: { classList: { add() {} } },
    readyState: 'loading',
    fullscreenElement: null,
    getElementById(id) {
      if (id === 'tab-lib') return tabLib;
      return null;
    },
    createElement() {
      permBarCreated = true;
      return { hidden: false, appendChild() {} };
    },
    addEventListener() {},
  };
  const bCtx = {
    console,
    URL,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
    innerWidth: 390,
    innerHeight: 844,
    document: doc,
    location: { href: 'https://manganest-web.pages.dev/', origin: 'https://manganest-web.pages.dev' },
    MHWEB: {
      mobile: { isMobile: () => true },
      vfs: {
        needsPermRoots: new Set(['local:/Books']),
        localHandles: new Map(),
        supportsDirectoryPicker: () => false,
      },
      virtualApi: { handleRequest: async () => new Response('{}') },
    },
  };
  bCtx.globalThis = bCtx;
  bCtx.window = bCtx;
  vm.createContext(bCtx);
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'boot-images.js'), 'utf8'), bCtx, { filename: 'boot-images.js' });
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'boot-shim.js'), 'utf8'), bCtx, { filename: 'boot-shim.js' });

  bCtx.MHWEB.syncPermBanner();
  assert.equal(permBarCreated, false, 'mobile web must not create upfront #mhPermBar nag banner');

  // mh_shell_ctl('max') on mobile must not force fullscreen
  const maxRes = await bCtx.manganest.api.mh_shell_ctl('max');
  assert.equal(maxRes.fullscreen, false);
  assert.equal((await bCtx.manganest.api.mh_shell_geom()).full, false);

  // Explicit player fullscreen on iOS without requestFullscreen enters virtual fullscreen immediately
  const fsOn = await bCtx.manganest.api.mh_set_fullscreen(true);
  assert.equal(fsOn.fullscreen, true);
  assert.equal((await bCtx.manganest.api.mh_shell_geom()).full, true);
  const fsOff = await bCtx.manganest.api.mh_set_fullscreen(false);
  assert.equal(fsOff.fullscreen, false);
  assert.equal((await bCtx.manganest.api.mh_shell_geom()).full, false);
});

test('Mobile unified back-navigation resolver pops every layer in strict top-to-bottom order without exiting site', () => {
  const ctx = createSandbox();
  const resolveBack = ctx.MHWEB.mobile.resolveTopBackAction;
  const countLayers = ctx.MHWEB.mobile.countActiveNavLayers;

  const full = {
    cselOpen: true,
    afSugOpen: true,
    adjustOpen: true,
    sheetOpen: true,
    escModalOpen: true,
    importOpen: true,
    wizardOpen: true,
    ctxOpen: true,
    aniCtxOpen: true,
    rrCtxOpen: true,
    spOpen: true,
    rtFlyOpen: true,
    readerOpen: true,
    readerVolPopOpen: true,
    readerMenuOpen: true,
    playerOpen: true,
    playerHasLayer: true,
    escPageOpen: true,
    escStackSize: 1,
    libSearchOpen: true,
    selActive: true,
    aniSelActive: true,
    onlineOn: true,
    onlineFavOpen: true,
    onlineDetailOpen: true,
    onlineCatOpen: true,
    tab: 'look',
    lookSub: 'wall',
    setSub: '',
    tabHistoryLen: 1,
  };

  assert.ok(countLayers(full) > 10);
  const expected = [
    ['cselOpen', 'csel'],
    ['afSugOpen', 'afsug'],
    ['adjustOpen', 'adjust'],
    ['sheetOpen', 'sheet'],
    ['escModalOpen', 'escModal'],
    ['importOpen', 'importBox'],
    ['wizardOpen', 'wizard'],
    ['ctxOpen', 'ctx'],
    ['aniCtxOpen', 'aniCtx'],
    ['rrCtxOpen', 'rrCtx'],
    ['spOpen', 'spdrawer'],
    ['rtFlyOpen', 'rtFly'],
    ['readerVolPopOpen', 'readerVolPop'],
    ['readerMenuOpen', 'readerMenu'],
    ['readerOpen', 'reader'],
    ['playerHasLayer', 'playerLayer'],
    ['escPageOpen', 'escPage'],
    ['playerOpen', 'player'],
    ['escStackSize', 'escStack'],
    ['libSearchOpen', 'libSearch'],
    ['selActive', 'sel'],
    ['aniSelActive', 'aniSel'],
    ['onlineFavOpen', 'onlineFav'],
    ['onlineDetailOpen', 'onlineDetail'],
    ['onlineCatOpen', 'onlineCat'],
    ['onlineOn', 'online'],
    ['lookSub', 'lookSub'],
  ];
  for (const [flag, action] of expected) {
    assert.equal(resolveBack(full), action, `expected ${action} when ${flag} is top`);
    full[flag] = flag === 'escStackSize' ? 0 : (flag === 'lookSub' ? '' : false);
  }
  assert.equal(resolveBack(full), 'tabBack');
  full.tabHistoryLen = 0;
  full.tab = 'lib';
  assert.equal(resolveBack(full), '');
  assert.equal(countLayers(full), 0);

  // Non-lib tab with empty history returns to lib instead of exiting
  assert.equal(resolveBack({ tab: 'anime', tabHistoryLen: 0 }), 'tabBack');
  assert.equal(countLayers({ tab: 'anime', tabHistoryLen: 0 }), 1);
});

test('Mobile 3-way toast swipe dismiss supports down, left, and right swipes while rejecting up-swipes and taps', () => {
  const ctx = createSandbox();
  const evalSwipe = ctx.MHWEB.mobile.evalToastSwipeDismiss;

  // Downward drag & fast downward flick
  assert.deepEqual({ ...evalSwipe(4, 42, 220) }, { dismiss: true, dir: 'down' });
  assert.deepEqual({ ...evalSwipe(-2, 18, 40) }, { dismiss: true, dir: 'down' });

  // Leftward drag & fast leftward flick
  assert.deepEqual({ ...evalSwipe(-52, 6, 200) }, { dismiss: true, dir: 'left' });
  assert.deepEqual({ ...evalSwipe(-24, 3, 50) }, { dismiss: true, dir: 'left' });

  // Rightward drag & fast rightward flick
  assert.deepEqual({ ...evalSwipe(50, -5, 220) }, { dismiss: true, dir: 'right' });
  assert.deepEqual({ ...evalSwipe(22, 2, 40) }, { dismiss: true, dir: 'right' });

  // Upward swipe never dismisses (rubber-band only)
  assert.deepEqual({ ...evalSwipe(3, -80, 120) }, { dismiss: false, dir: '' });

  // Small tap / jitter stays open
  assert.deepEqual({ ...evalSwipe(8, 6, 220) }, { dismiss: false, dir: '' });
  assert.deepEqual({ ...evalSwipe(-10, 4, 300) }, { dismiss: false, dir: '' });
});

test('Mobile web frontend contract: opaque context sheets, toast layering, reader vertical guard, and MHESC delegate', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const mobCssDir = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'css');
  const mobCss = ['01-base.css', '01b-base-canvas.css', '02-controls.css', '02b-controls-drawers.css', '03-library.css', '03b-library-sheets.css', '04-pages.css', '05-prefs.css', '05b-prefs-sections.css', '06-media.css']
    .map((f) => fs.readFileSync(path.join(mobCssDir, f), 'utf8')).join('\n');
  const mobJsDir = path.join(repoRoot, 'webapp', 'web-shim', 'mobile');
  const mobJs = ['core.js', 'gestures.js', 'back-history.js', 'back-stack.js', 'chrome-sheets.js', 'chrome-keyboard.js', 'chrome.js', 'settings.js', 'adjuster.js', 'cards-sheet.js', 'cards.js', 'media.js', 'index.js']
    .map((f) => fs.readFileSync(path.join(mobJsDir, f), 'utf8')).join('\n');
  // Guard against re-introducing monolithic files
  assert.equal(fs.existsSync(path.join(repoRoot, 'webapp', 'web-shim', 'mobile-adapt.js')), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'webapp', 'web-shim', 'mobile-adapt.css')), false);
  for (const f of ['core.js', 'gestures.js', 'back-stack.js', 'chrome.js', 'chrome-keyboard.js', 'settings.js', 'adjuster.js', 'cards.js', 'media.js', 'index.js']) {
    const lineCount = fs.readFileSync(path.join(mobJsDir, f), 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount < 800, `mobile/${f} should stay modular (<800 lines), got ${lineCount}`);
  }
  const coreJs = ['core.js', ...fs.readdirSync(path.join(repoRoot, 'desktop', 'web', 'core')).filter((f) => f.endsWith('.js')).map((f) => 'core/' + f)]
    .map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const readerJs = ['reader.js', ...fs.readdirSync(path.join(repoRoot, 'desktop', 'web', 'reader')).filter((f) => f.endsWith('.js')).map((f) => 'reader/' + f)]
    .map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const selJs = fs.readFileSync(path.join(repoRoot, 'desktop', 'web', 'ui-select.js'), 'utf8');
  const buildPs1 = fs.readFileSync(path.join(repoRoot, 'tools', 'build_web.ps1'), 'utf8');

  // Context menus must not wipe out their frosted background with background-color: transparent
  assert.equal(mobCss.includes('background-color: transparent'), false);
  assert.equal(mobCss.includes('body.mh-web.mh-mobile #rrCtx'), true);
  assert.equal(mobCss.includes('overscroll-behavior-x: none'), true);
  // Floating toasts sit above reader (10000) & confirmBox (10100), allow touch swipe, and stay centered under player
  assert.equal(mobCss.includes('z-index: 10300;'), true);
  assert.equal(mobCss.includes('body.mh-web.mh-mobile #toast.show'), true);
  assert.equal(mobCss.includes('body.mh-web.mh-mobile.pd-open #toast.show'), true);
  assert.equal(mobCss.includes('body.mh-web.mh-mobile .undo-stack'), true);
  assert.equal(mobCss.includes('body.mh-web.mh-mobile #mhSwUpdateBar'), true);
  assert.equal(mobCss.includes('body.mh-web.mh-mobile #osSwitchAsk'), true);

  // Mobile JS contracts: anime settings meta, single-tap episode playback, 3-way toast swipe, unified back stack
  assert.equal(mobJs.includes("anime: { sub: '番剧目录、播放设置与自动连播'"), true);
  assert.equal(mobJs.includes('.modal.anidetail .eplist .eprow'), true);
  assert.equal(mobJs.includes('function attachToastSwipeDismiss('), true);
  // Swipe-back on root must never exit the page: guarded sentinel re-pins instead of history.back()
  assert.equal(mobJs.includes('再返回一次退出网页'), false);
  assert.equal(mobJs.includes('__mhGuard: 1'), true);
  assert.equal(mobJs.includes('mhGuard: 1'), true);
  assert.equal(mobJs.includes('function pushGuardSentinel('), true);
  assert.equal(mobJs.includes('已在首页，再滑动也不会退出'), true);
  const rootGuardIdx = mobJs.indexOf('Root page: never navigate away');
  assert.equal(rootGuardIdx >= 0, true);
  const rootGuardStart = mobJs.lastIndexOf('\n', rootGuardIdx) + 1;
  const rootGuardBlock = mobJs.slice(rootGuardStart, mobJs.indexOf('已在首页', rootGuardIdx));
  const rootGuardCode = rootGuardBlock.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.equal(rootGuardCode.includes('history.back('), false);

  // Core MHESC back delegate & toast pause/resume
  assert.equal(coreJs.includes('setBackDelegate:'), true);
  assert.equal(coreJs.includes('toast.pause = function'), true);
  assert.equal(coreJs.includes('__mhUndoDismiss'), true);

  // Reader mobile vertical/chrome guard & touch select outside dismiss & iPadOS build loader
  assert.equal(readerJs.includes("curLayer.classList.contains('mh-chrome-on')"), true);
  assert.equal(selJs.includes("document.addEventListener('touchstart', dismissOutside"), true);
  assert.equal(buildPs1.includes('ms.async = false;'), true);
  assert.equal(buildPs1.includes('maxTouchPoints'), true);
});

test('MHESC.setBackDelegate yields history ownership on mobile and preserves native desktop behavior', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const coreSrc = ['core.js', 'core/base.js'].map((f) => fs.readFileSync(path.join(repoRoot, 'desktop', 'web', f), 'utf8')).join('\n');
  const start = coreSrc.indexOf('window.MHESC = (function () {');
  const end = coreSrc.indexOf('})();', start) + 5;
  const mhescSrc = coreSrc.slice(start, end);

  const listeners = new Map();
  let pushCalls = 0;
  let backCalls = 0;
  let curState = null;
  const sb = {
    window: null,
    document: { getElementById: () => null },
    location: { pathname: '/' },
    history: {
      get state() { return curState; },
      pushState(st) { pushCalls += 1; curState = st; },
      back() { backCalls += 1; },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(mhescSrc, sb, { filename: 'core.mhesc.js' });

  // 1. Mobile delegate active: MHESC.push({ history: true }) delegates to mobile instead of calling history.pushState
  let delegatePushes = 0;
  let delegatePops = 0;
  let mobileOwns = true;
  sb.MHESC.setBackDelegate({
    ownsHistory: () => mobileOwns,
    onPush: () => { delegatePushes += 1; },
    onPop: () => { delegatePops += 1; },
  });

  let closed = 0;
  const pop = sb.MHESC.push(() => { closed += 1; pop(); }, { modal: true, history: true });
  assert.equal(pushCalls, 0, 'mobile delegate must prevent duplicate pushState from core.js');
  assert.equal(delegatePushes, 1);
  assert.equal(sb.MHESC.hasModal(), true);

  // popstate is ignored by core.js when mobile owns history
  for (const fn of listeners.get('popstate') || []) fn({});
  assert.equal(closed, 0, 'core.js popstate must yield to mobile back controller');

  assert.equal(sb.MHESC.popModal(), true);
  assert.equal(closed, 1);
  assert.equal(delegatePops, 1);
  assert.equal(backCalls, 0);

  // 2. Desktop mode (ownsHistory=false): native history.pushState & popstate work unchanged
  mobileOwns = false;
  let deskClosed = 0;
  const popDesk = sb.MHESC.push(() => { deskClosed += 1; popDesk(); }, { modal: true, history: true });
  assert.equal(pushCalls, 1);
  for (const fn of listeners.get('popstate') || []) fn({});
  assert.equal(deskClosed, 1);
});

test('polishMobileEmptyStates is idempotent and does not rewrite textContent when unchanged', () => {
  let textWrites = 0;
  function makeTextNode(initial) {
    let val = initial;
    return {
      dataset: {},
      classList: { toggle() {} },
      get textContent() { return val; },
      set textContent(next) { textWrites += 1; val = next; },
    };
  }
  const b = makeTextNode('orig b');
  const sp = makeTextNode('orig sp');
  const btn = makeTextNode('orig btn');
  const drop = {
    querySelector(sel) {
      if (sel === '.re-drop b') return b;
      if (sel === '.re-drop span') return sp;
      if (sel.startsWith('.dropact')) return btn;
      return null;
    },
  };
  const sb = {
    console,
    MHWEB: { _m: { isMobileNow: () => true } },
    document: {
      querySelector(sel) { return sel === '#libContent .libdrop' ? drop : null; },
    },
  };
  sb.globalThis = sb;
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'mobile', 'settings.js'), 'utf8'), sb, { filename: 'settings.js' });

  sb.MHWEB._m.polishMobileEmptyStates();
  const writesAfterFirst = textWrites;
  assert.equal(writesAfterFirst, 3);

  sb.MHWEB._m.polishMobileEmptyStates();
  assert.equal(textWrites, writesAfterFirst, 'second call must not rewrite identical textContent');
});

test('onlineAnime onsrc detail/search/play resolve through split-module context bindings', async () => {
  const ctx = createSandbox();
  const OA = ctx.MHWEB.onlineAnime;
  ctx.MHWEB.onlineBridge.request = async (spec) => {
    const u = String(spec.url || '');
    if (u.includes('girigiri') && u.includes('get_list')) {
      return { ok: true, status: 200, text: JSON.stringify({ code: 1, info: { rows: [{ vod_id: 26829, vod_name: '电锯人 蕾塞篇', vod_pic: 'https://pic.example/1.jpg' }] } }) };
    }
    if (u.includes('girigiri') && u.includes('get_detail')) {
      return {
        ok: true, status: 200,
        text: JSON.stringify({
          info: {
            vod_id: 26829, vod_name: '电锯人 蕾塞篇', vod_pic: 'https://pic.example/1.jpg',
            vod_play_from: 'chs$$$DB$$$HD',
            vod_play_url: '1080P$https://cdn.example/a.m3u8$$$01$https://cdn.example/e1.m3u8#02$https://cdn.example/e2.m3u8$$$1080P 第03集$https://cdn.example/e3.m3u8',
          },
        }),
      };
    }
    return { ok: false, status: 404, text: '', error: 'not found' };
  };
  const cfg = { animeOnsrcSources: { age: false, mxdm: false, akianime: false, anime7: false } };

  const det = await OA.onsrcDetail('26829', 'girigiri');
  assert.equal(det.ok, true);
  assert.equal(det.lines.length, 3);
  assert.equal(det.lines[0].eps[0].no, 1);
  assert.equal(det.lines[0].eps[0].label, '第 1 集');
  assert.equal(det.lines[1].eps[0].no, 1);
  assert.equal(det.lines[1].eps[1].no, 2);
  assert.equal(det.lines[1].eps[1].label, '02');
  assert.equal(det.lines[2].eps[0].no, 3);
  assert.equal(det.lines[2].eps[0].label, '1080P 第03集');
  assert.equal(det.cover, 'https://pic.example/1.jpg');

  const pr = await OA.onsrcPrepare({ q: '电锯人 蕾塞篇' }, cfg);
  assert.equal(pr.ok, true);
  assert.equal(pr.source, 'girigiri');
  assert.equal(pr.sid, '26829');

  const pl = await OA.onsrcPlay('26829', 1, 1, 'girigiri');
  assert.equal(pl.ok, true);
  assert.equal(pl.url, 'https://cdn.example/a.m3u8');
});

test('manga root scan exposes progress, supports cancel, and restores previous library on cancel', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;
  const vfs = ctx.MHWEB.vfs;
  const mkImg = (n) => {
    const b = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])]);
    b.name = n;
    b.lastModified = 1700000000000;
    return { kind: 'file', name: n, getFile: async () => b };
  };
  let entryDelay = 0;
  const mkDir = (name, children) => {
    const map = new Map(children);
    return {
      kind: 'directory',
      name,
      async *entries() {
        for (const kv of map.entries()) {
          if (entryDelay) await new Promise((r) => setTimeout(r, entryDelay));
          yield kv;
        }
      },
      getFileHandle: async (n) => {
        const h = map.get(n);
        if (!h) throw new Error('missing');
        return h;
      },
    };
  };
  const books = [];
  for (let i = 1; i <= 6; i += 1) {
    books.push(['书' + i, mkDir('书' + i, [['1.jpg', mkImg('1.jpg')], ['2.jpg', mkImg('2.jpg')]])]);
  }
  const catDir = mkDir('分类A', books);
  const root = mkDir('大书库', [['分类A', catDir]]);
  root.queryPermission = async () => 'granted';
  vfs.localHandles.set('local:/大书库', root);
  await ctx.MHWEB.virtualApi.saveConfig({ mangaRoot: 'local:/大书库' });

  // 1) 完整扫描：进度状态收尾为 running:false / 完成，书目与分类正确
  const full = await (await api.handleRequest('GET', '/api/library', new URLSearchParams(), null)).json();
  assert.equal(full.cancelled, undefined);
  assert.equal(full.books.length, 6);
  assert.deepEqual(full.cats, ['分类A']);
  const stDone = await (await api.handleRequest('GET', '/api/library/scan', new URLSearchParams(), null)).json();
  assert.equal(stDone.running, false);
  assert.equal(stDone.phase, '完成');
  assert.ok(stDone.dirs >= 7);

  // 2) 慢扫描：轮询能看到 running/阶段，cancel 后返回 cancelled 且保留上一次的书目映射
  entryDelay = 15;
  const pending = api.handleRequest('GET', '/api/library', new URLSearchParams(), null);
  let sawRunning = false;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    const st = await (await api.handleRequest('GET', '/api/library/scan', new URLSearchParams(), null)).json();
    if (st.running && st.phase) { sawRunning = true; break; }
  }
  assert.equal(sawRunning, true, '扫描中应能读到进度状态');
  const cancelRes = await (await api.handleRequest('POST', '/api/library/scan/cancel', new URLSearchParams(), '{}')).json();
  assert.equal(cancelRes.ok, true);
  const cancelled = await (await pending).json();
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.books.length, 0);
  assert.equal(vfs.booksById.size, 6, '取消后应恢复上一次扫描的书目映射');
  const stCancel = await (await api.handleRequest('GET', '/api/library/scan', new URLSearchParams(), null)).json();
  assert.equal(stCancel.running, false);
  assert.equal(stCancel.phase, '已停止');
  entryDelay = 0;
});

test('danmaku route serves prebaked static JSON first without touching proxy', async () => {
  const ctx = createSandbox();
  const api = ctx.MHWEB.virtualApi;
  let proxyHits = 0;
  ctx.fetch = async (u) => {
    const url = String(u);
    if (url.includes('/prebaked/danmaku/index.json')) {
      return new Response(JSON.stringify({
        v: 1,
        alias: { '葬送的芙莉莲第二季': '515759.json', '葬送的芙莉莲': '515759.json' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/prebaked/danmaku/515759.json')) {
      return new Response(JSON.stringify({
        v: 1, title: '葬送的芙莉莲 第二季', src: 'gamer', sid: '127137',
        eps: { '1': [[1.25, 1, 16777215, '预置弹幕']] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/api/proxy')) proxyHits += 1;
    return new Response('not found', { status: 404 });
  };
  const r = await (await api.handleRequest('GET', '/api/anime/danmaku',
    new URLSearchParams({ title: '葬送的芙莉莲 第二季', ep: '1' }), null)).json();
  assert.equal(r.ok, true);
  assert.equal(r.source, '巴哈(预置)');
  assert.equal(r.sidSource, 'gamer');
  assert.equal(r.count, 1);
  assert.equal(r.items[0][3], '预置弹幕');
  assert.equal(proxyHits, 0, '命中静态预置时不应走 /api/proxy');

  // 未命中的集号回退到网络兜底（这里模拟巴哈也取不到 → 0 条，但不应崩）
  const miss = await (await api.handleRequest('GET', '/api/anime/danmaku',
    new URLSearchParams({ title: '完全没烤过的番', ep: '1' }), null)).json();
  assert.equal(miss.ok, true);
  assert.equal(miss.count, 0);
});
