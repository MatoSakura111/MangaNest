'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const code = fs.readFileSync(path.join(__dirname, 'download.js'), 'utf8');
const sb = { window: {}, Blob, Uint8Array, Promise, setTimeout, clearTimeout, console };
sb.window = sb;
vm.runInNewContext(code, sb);
const DL = sb.MHONLINE_DOWNLOAD(null);

function pngBlob() {
  return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
}

test('safeName sanitizes illegal characters and reserved names', () => {
  assert.equal(DL.safeName('a/b:c*d?"e"<f>g|h'), 'a_b_c_d__e__f_g_h');
  assert.equal(DL.safeName('  ... '), '未命名');
  assert.equal(DL.safeName('CON'), '_CON');
  assert.equal(DL.safeName('第一话'), '第一话');
});

test('pickChapters selects only checked chapters that do not exist', () => {
  const list = [
    { id: '1', index: 1, exists: true },
    { id: '2', index: 2, exists: false },
    { id: '3', index: 3, exists: false },
  ];
  const got = DL.pickChapters(list, [1, 2, 3]);
  assert.deepEqual(got.map((c) => c.id), ['2', '3']);
  assert.deepEqual(DL.pickChapters(list, [2]).map((c) => c.id), ['2']);
});

test('downloadOneChapter reuses assembled pages and posts binary pages in order', async () => {
  const calls = [];
  const pages = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const deps = {
    loadPages: async (ctx, ch) => {
      calls.push(['load', ctx.comicId, ch.id]);
      return { pages, chained: true };
    },
    startJob: async (body) => {
      calls.push(['start', body]);
      return { ok: true, jobId: 'j1' };
    },
    fetchBlob: async (p, opts) => {
      calls.push(['fetch', p.id, opts]);
      return pngBlob();
    },
    postPage: async (jobId, no, blob) => {
      calls.push(['page', jobId, no, blob.size]);
      return { ok: true, done: no };
    },
    finishJob: async (jobId) => {
      calls.push(['finish', jobId]);
      return { ok: true, zip: '/manga/在线下载/书/0001_第一话.zip' };
    },
    cancelJob: async (jobId) => { calls.push(['cancel', jobId]); },
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
  };
  const ctx = { inst: {}, source: 'src', comicId: 'c1', comicTitle: '书' };
  const ch = { id: 'e1', index: 1, title: '第一话', epKey: 'e1' };
  const got = await DL.downloadOneChapter(ctx, ch, deps);
  assert.equal(got.zip.endsWith('.zip'), true);
  const start = calls.find((c) => c[0] === 'start')[1];
  assert.equal(start.total, 3);
  assert.equal(start.chapterId, 'e1');
  assert.equal(start.chapterIndex, 1);
  const fetches = calls.filter((c) => c[0] === 'fetch');
  assert.equal(fetches.length, 3);
  for (const f of fetches) {
    assert.equal(f[2].serial, true);
    assert.equal(f[2].online, true);
    assert.equal(f[2].retries, 0, '下载内层不重试，429/网络重试由 download.js 统一控制');
  }
  assert.deepEqual(calls.filter((c) => c[0] === 'page').map((c) => c[2]), [1, 2, 3]);
  assert.equal(calls.filter((c) => c[0] === 'finish').length, 1);
  assert.equal(calls.some((c) => c[0] === 'cancel'), false);
});

test('downloadOneChapter cancels the job when a page fails or finish rejects', async () => {
  const calls = [];
  const deps = {
    loadPages: async () => ({ pages: [{}, {}, {}], chained: false }),
    startJob: async () => ({ ok: true, jobId: 'j2' }),
    fetchBlob: async () => pngBlob(),
    postPage: async (jobId, no) => {
      calls.push(['page', no]);
      if (no === 2) return { ok: false, error: '假图' };
      return { ok: true };
    },
    finishJob: async () => { calls.push(['finish']); return { ok: true }; },
    cancelJob: async (jobId) => { calls.push(['cancel', jobId]); },
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
  };
  await assert.rejects(
    () => DL.downloadOneChapter({ source: 's', comicId: 'c', comicTitle: '书' }, { id: 'e', index: 1, title: 't' }, deps),
    /假图/,
  );
  assert.deepEqual(calls, [['page', 1], ['page', 2], ['cancel', 'j2']]);

  const calls2 = [];
  const deps2 = {
    loadPages: async () => ({ pages: [{}], chained: false }),
    startJob: async () => ({ ok: true, jobId: 'j3' }),
    fetchBlob: async () => pngBlob(),
    postPage: async () => ({ ok: true }),
    finishJob: async () => ({ ok: false, error: '还缺 1 页，未生成 zip' }),
    cancelJob: async (jobId) => { calls2.push(['cancel', jobId]); },
    sleep: async () => {},
  };
  await assert.rejects(
    () => DL.downloadOneChapter({ source: 's', comicId: 'c', comicTitle: '书' }, { id: 'e', index: 1, title: 't' }, deps2),
    /还缺 1 页/,
  );
  assert.deepEqual(calls2, [['cancel', 'j3']]);
});

test('runChapters runs sequentially and keeps going after one chapter fails', async () => {
  const order = [];
  const deps = {
    loadPages: async (ctx, ch) => {
      order.push('load:' + ch.id);
      if (ch.id === 'b') throw new Error('源抽风');
      return { pages: [{}], chained: false };
    },
    startJob: async () => ({ ok: true, jobId: 'jx' }),
    fetchBlob: async () => pngBlob(),
    postPage: async () => ({ ok: true }),
    finishJob: async () => ({ ok: true, zip: '/x.zip' }),
    cancelJob: async () => { },
    sleep: async () => {},
  };
  const chapters = [
    { id: 'a', index: 1, title: 'A' },
    { id: 'b', index: 2, title: 'B' },
    { id: 'c', index: 3, title: 'C' },
  ];
  const events = [];
  const out = await DL.runChapters(
    chapters,
    { source: 's', comicId: 'c', comicTitle: '书' },
    deps,
    (ev) => events.push(ev.phase + ':' + ev.chapter.id),
  );
  assert.deepEqual(order, ['load:a', 'load:b', 'load:c']);
  assert.equal(out.ok.length, 2);
  assert.equal(out.failed.length, 1);
  assert.equal(out.failed[0].chapter.id, 'b');
  assert.equal(out.failed[0].error, '源抽风');
  assert.deepEqual(events, [
    'chapter-start:a', 'chapter-done:a',
    'chapter-start:b', 'chapter-fail:b',
    'chapter-start:c', 'chapter-done:c',
  ]);
});

test('cancellation token stops before the next page and cleans the job', async () => {
  const calls = [];
  const token = { cancelled: false };
  const deps = {
    loadPages: async () => ({ pages: [{}, {}, {}], chained: false }),
    startJob: async () => ({ ok: true, jobId: 'jc' }),
    fetchBlob: async () => pngBlob(),
    postPage: async (jobId, no) => { calls.push(['page', no]); return { ok: true }; },
    finishJob: async () => { calls.push(['finish']); return { ok: true }; },
    cancelJob: async (jobId) => { calls.push(['cancel', jobId]); },
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    sleep: async () => {},
    onPage: () => { token.cancelled = true; },
  };
  await assert.rejects(
    () => DL.downloadOneChapter({ source: 's', comicId: 'c', comicTitle: '书', cancelToken: token }, { id: 'e', index: 1, title: 't' }, deps),
    /已取消/,
  );
  assert.deepEqual(calls, [['page', 1], ['cancel', 'jc']]);
});

test('filterNewChapters dedupes by id or no+normalized title after source inserts a special', () => {
  const sub = {
    chapters: {
      'old-id': { title: '第1话', no: 1, zip: '/m/0001_第1话.zip' },
      'old-id-2': { title: '第2话', no: 2, zip: '/m/0002_第2话.zip' },
    },
  };
  const chapters = [
    { id: 'new-id-1', index: 1, title: '第 1 话' },
    { id: 'new-id-2', index: 2, title: '第2话' },
    { id: 'special', index: 3, title: '番外' },
    { id: 'new-id-3', index: 4, title: '第3话' },
  ];
  const got = DL.filterNewChapters(sub, chapters, {});
  assert.deepEqual(Array.from(got.map((c) => c.id)), ['special', 'new-id-3']);
});

test('runAutoFollow downloads only new chapters, records ledger, and queues only the new zip', async () => {
  const code = fs.readFileSync(path.join(__dirname, 'download.js'), 'utf8');
  const queued = [];
  const subsDoc = {
    version: 1,
    subs: [{
      id: 'src:1', sourceId: 'src', comicId: '1', title: '书', destDir: 'D://manga//书',
      autoDl: true, autoCloud: true, storeKey: 'main', makeLink: true,
      chapters: { 'old-id': { title: '第1话', no: '1', zip: 'D://manga//书//0001_第1话.zip', doneAt: 1, cloudQueued: true } },
    }],
  };
  const ctx = {
    Blob, Uint8Array, Promise, setTimeout, clearTimeout, console, Date, Math, JSON, Error, Object, Array, String, Number,
    encodeURIComponent,
    localStorage: { getItem: () => null, setItem: () => {} },
    api: async (u) => {
      if (u === '/api/online/dl/subs') return { ok: true, doc: JSON.parse(JSON.stringify(subsDoc)) };
      if (u === '/api/online/sources') return { ok: true, sources: [{ key: 'src', name: 'S' }] };
      if (u.startsWith('/api/online/src')) return { ok: true, js: 'x' };
      if (u.startsWith('/api/online/data')) return { ok: true, data: {} };
      throw new Error('unexpected api ' + u);
    },
    post: async (u, body) => {
      if (u === '/api/online/dl/check') {
        return {
          ok: true, dir: 'D://manga//书',
          chapters: [
            { id: 'new-id', index: 1, title: '第1话', exists: false },
            { id: 'special', index: 2, title: '番外', exists: false },
          ],
        };
      }
      if (u === '/api/online/dl/subs') {
        const subPatch = body.sub || {};
        const cur = subsDoc.subs.find((s) => s.id === subPatch.id);
        if (cur && subPatch.chapters) Object.assign(cur.chapters, subPatch.chapters);
        return { ok: true };
      }
      if (u === '/api/queue/add') { queued.push(body); return { ok: true, added: 1 }; }
      if (u === '/api/queue/start') return { ok: true };
      throw new Error('unexpected post ' + u);
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx);
  const O = {
    instantiate: async () => ({
      __initJob: Promise.resolve(),
      comic: { loadInfo: async () => ({ title: '书', chapters: [{ id: 'new-id', title: '第1话' }, { id: 'special', title: '番外' }] }) },
    }),
    flatChapters: (x) => x,
  };
  const api2 = ctx.MHONLINE_DOWNLOAD(O);
  const deps = {
    loadPages: async () => ({ pages: [{}], chained: false }),
    fetchBlob: async () => pngBlob(),
    startJob: async (b) => ({ ok: true, jobId: 'j-' + b.chapterIndex }),
    postPage: async () => ({ ok: true }),
    finishJob: async () => ({ ok: true, zip: 'D://manga//书//0002_番外.zip' }),
    cancelJob: async () => {},
    saveSub: async (patch) => {
      const cur = subsDoc.subs.find((s) => s.id === patch.id);
      if (cur && patch.chapters) Object.assign(cur.chapters, patch.chapters);
    },
    queueZip: async (zip, store) => { queued.push({ zip, store }); return { ok: true, added: 1 }; },
    sleep: async () => {},
  };
  const out = await api2.runAutoFollow({ deps });
  assert.equal(out.downloaded, 1, JSON.stringify(out));
  assert.equal(out.failed, 0);
  assert.equal(out.cloudQueued, 1);
  const sub = subsDoc.subs[0];
  assert.ok(sub.chapters['old-id'], 'old chapter entry preserved');
  assert.equal(sub.chapters['old-id'].zip, 'D://manga//书//0001_第1话.zip');
  assert.equal(sub.chapters.special.no, '2');
  assert.equal(sub.chapters.special.cloudQueued, true);
  assert.equal(sub.chapters.special.zip, 'D://manga//书//0002_番外.zip');
  assert.equal(queued.length, 1, 'only the newly downloaded zip is queued');
  assert.deepEqual(queued[0], { zip: 'D://manga//书//0002_番外.zip', store: 'main' });
});

test('readerFetchPageBlob follows opts (serial/online/retries), never global readerState', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'reader', 'source.js'), 'utf8');
  let fetches = 0;
  let serialCalls = 0;
  const ctx = {
    console, Promise, Map, Blob, Uint8Array, setTimeout: (fn) => { fn(); return 0; }, clearTimeout: () => {},
    readerState: { serial: false, online: false },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.readerFetch = async () => {
    fetches++;
    if (fetches === 1) throw new Error('flaky');
    return { ok: true, status: 200, blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }) };
  };
  ctx.readerSerialRun = (fn) => { serialCalls++; return Promise.resolve().then(fn); };
  const p = { ck: 's|1|e|0', url: 'https://x/p.jpg' };
  const got = await ctx.readerFetchPageBlob(p, { serial: true, online: true, retries: 1 });
  assert.equal(fetches, 2, 'opts.online=true + retries=1 must retry once');
  assert.equal(serialCalls, 2, 'opts.serial=true must wrap each attempt');
  assert.equal(got.size, 3);

  fetches = 0;
  serialCalls = 0;
  ctx.readerState = { serial: true, online: true };
  await assert.rejects(
    () => ctx.readerFetchPageBlob({ ck: 's|1|e|1', url: 'https://x/q.jpg' }, { serial: false, online: false, retries: 2 }),
    /flaky/,
  );
  assert.equal(fetches, 1, 'opts.online=false must not retry even when readerState.online=true');
  assert.equal(serialCalls, 0, 'opts.serial=false must not use readerSerialRun');
});


test('defaultCheckedIndexes picks latest undownloaded or current chapter when nothing downloaded', () => {
  const allNew = [
    { index: 1, exists: false }, { index: 2, exists: false }, { index: 3, exists: false },
  ];
  assert.deepEqual(Array.from(DL.defaultCheckedIndexes(allNew, 2)), [2]);
  const someDone = [
    { index: 1, exists: true }, { index: 2, exists: false }, { index: 3, exists: false },
  ];
  assert.deepEqual(Array.from(DL.defaultCheckedIndexes(someDone, 1)), [3]);
  const allDone = [{ index: 1, exists: true }];
  assert.deepEqual(Array.from(DL.defaultCheckedIndexes(allDone, 1)), []);
});

test('downloadOneChapter skips alreadyDone pages and paces remaining uploads by 500ms', async () => {
  const fetched = [], posted = [], sleeps = [];
  const deps = {
    loadPages: async () => ({ pages: [{}, {}, {}, {}], chained: false }),
    startJob: async () => ({ ok: true, taskId: 't9', jobId: 't9', alreadyDone: [1] }),
    fetchBlob: async (p, opts) => { fetched.push(opts.retries); return pngBlob(); },
    postPage: async (jobId, no) => { posted.push([jobId, no]); return { ok: true }; },
    finishJob: async () => ({ ok: true, zip: '/m.zip' }),
    cancelJob: async () => {},
    sleep: async (ms) => { sleeps.push(ms); },
  };
  await DL.downloadOneChapter({ source: 's', comicId: 'c', comicTitle: '书' }, { id: 'e', index: 1, title: 't' }, deps);
  assert.deepEqual(fetched, [0, 0, 0], 'alreadyDone 页不重拉，且内层 retries=0');
  assert.deepEqual(posted, [['t9', 2], ['t9', 3], ['t9', 4]]);
  assert.deepEqual(sleeps, [500, 500], '只在剩余上传页之间节流，最后一页后不空睡');
});

test('HTTP 429 retries after 10s once then pauses without pulling later pages', async () => {
  // 第一次 429 → 10s 后重试成功
  let calls = 0;
  const sleeps = [];
  const okDeps = {
    loadPages: async () => ({ pages: [{}], chained: false }),
    startJob: async () => ({ ok: true, taskId: 'r1' }),
    fetchBlob: async () => { calls++; if (calls === 1) throw new Error('HTTP 429'); return pngBlob(); },
    postPage: async () => ({ ok: true }),
    finishJob: async () => ({ ok: true, zip: '/ok.zip' }),
    cancelJob: async () => {},
    sleep: async (ms) => { sleeps.push(ms); },
  };
  const ok = await DL.downloadOneChapter({ source: 's', comicId: 'c', comicTitle: '书' }, { id: 'e', index: 1, title: 't' }, okDeps);
  assert.equal(ok.zip, '/ok.zip');
  assert.deepEqual(sleeps, [10000]);

  // 重试仍 429 → 暂停任务，后续页与后续话都不拉
  const pagesDone = [], pausedIds = [], loads = [];
  const stopDeps = {
    loadPages: async (ctx, ch) => { loads.push(ch.id); return { pages: [{}, {}], chained: false }; },
    startJob: async () => ({ ok: true, taskId: 'p1' }),
    fetchBlob: async () => { throw new Error('HTTP 429 Too Many Requests'); },
    postPage: async () => ({ ok: true }),
    finishJob: async () => ({ ok: true }),
    cancelJob: async (jobId, cleanup) => { pagesDone.push(jobId); pausedIds.push(cleanup); },
    sleep: async () => {},
  };
  const out = await DL.runChapters(
    [{ id: 'a', index: 1, title: 'A' }, { id: 'b', index: 2, title: 'B' }],
    { source: 's', comicId: 'c', comicTitle: '书' },
    stopDeps,
  );
  assert.equal(out.paused, true);
  assert.deepEqual(loads, ['a'], '限流后后续话不再取页列表');
  assert.equal(pagesDone.length, 1, '页未拉完不该发 2 次或重复拉取');
  assert.deepEqual(pausedIds, [false], '429 暂停保留暂存目录');
});

test('runChapters stops after 3 consecutive network-failing chapters but continues past logic errors', async () => {
  const loads = [];
  const deps = {
    loadPages: async (ctx, ch) => {
      loads.push(ch.id);
      if (ch.id.startsWith('net')) throw new Error('HTTP 502 Bad Gateway');
      throw new Error('付费章节权限不足');
    },
    sleep: async () => {},
  };
  const chs = ['perm', 'net1', 'net2', 'net3', 'net4'].map((id, i) => ({ id, index: i + 1, title: id }));
  const out = await DL.runChapters(chs, { source: 's', comicId: 'c', comicTitle: '书' }, deps);
  assert.equal(loads.length, 4, '权限错误重置计数，3 个连续网络错误后停止，不拉第 5 话');
  assert.equal(out.stoppedEarly, true);
});

test('parseChapterNo normalizes real numbers; reversed chapter lists sort naturally; front insert + rename never re-downloads', () => {
  assert.equal(DL.parseChapterNo('第 007 话 开始'), '7');
  assert.equal(DL.parseChapterNo('第12.5话'), '12.5');
  assert.equal(DL.parseChapterNo('番外'), null);
  assert.equal(DL.parseChapterNo('番外', 'id123'), null);
  assert.equal(DL.parseChapterNo('番外', '003'), '3');
  assert.equal(DL.parseChapterNo('', '第9话'), '9');

  const rev = DL.chapterListOf({ chList: [{ id: 'c10', title: '第10话' }, { id: 'c1', title: '第1话' }] });
  assert.deepEqual(rev.map((c) => c.id), ['c1', 'c10']);
  assert.deepEqual(rev.map((c) => c.no), ['1', '10']);

  const sub = { chapters: { 'old-1': { title: '第1话', no: '1' }, 'old-2': { title: '第2话', no: '2' } } };
  const chapters = [
    { id: 'sp', index: 1, title: '番外', no: null },
    { id: 'new-1', index: 2, title: '第1话 精校', no: '1' },
    { id: 'new-2', index: 3, title: '第2话', no: '2' },
    { id: 'new-3', index: 4, title: '第3话', no: '3' },
  ];
  const fresh = DL.filterNewChapters(sub, chapters, {});
  assert.deepEqual(Array.from(fresh, (c) => c.id), ['sp', 'new-3'], '前插番外+标题加精校不重下老话');
  assert.equal(DL.isChapterDownloaded({ chapters: { x: { title: '番外', no: null } } }, { id: 'y', index: 1, title: '别的番外' }), false, '不能拿数组位置判同一话');
});

test('queueZipOk counts added/already as handed off and rejects empty result', () => {
  assert.equal(DL.queueZipOk({ ok: true, added: 1 }), true);
  assert.equal(DL.queueZipOk({ ok: true, added: 0, already: 1 }), true, '已在队列里也算成功交接');
  assert.equal(DL.queueZipOk({ ok: true, added: 0, already: 0 }), false);
  assert.equal(DL.queueZipOk({ ok: false, error: 'x' }), false);
});

test('paused resume keeps all remaining selected chapters (not degraded to default 1)', () => {
  const picked = [
    { id: 'a', index: 1, title: '第1话', no: '1' },
    { id: 'b', index: 2, title: '第2话', no: '2' },
    { id: 'c', index: 3, title: '第3话', no: '3' },
  ];
  const left = DL.reduceRemainingChapters(picked, [{ chapter: picked[0] }]);
  assert.deepEqual(Array.from(left, (c) => c.id), ['b', 'c']);
  assert.deepEqual(Array.from(DL.reduceRemainingChapters(picked, []), (c) => c.id), ['a', 'b', 'c']);
});

test('cloudQueued=false backfills next round after failure; historical records without marker are not backfilled', async () => {
  const code = fs.readFileSync(path.join(__dirname, 'download.js'), 'utf8');
  function runEnv(initialChapters) {
    const subsDoc = {
      version: 1,
      subs: [{
        id: 'src:1', sourceId: 'src', comicId: '1', title: '书', destDir: 'D:\\manga\\书',
        autoDl: true, autoCloud: true, storeKey: 'main', chapters: JSON.parse(JSON.stringify(initialChapters)),
      }],
    };
    const queueCalls = [];
    const api = async (u) => {
      if (u === '/api/online/dl/subs') return { ok: true, doc: JSON.parse(JSON.stringify(subsDoc)) };
      if (u === '/api/online/sources') return { ok: true, sources: [{ key: 'src', name: 'S' }] };
      if (u.startsWith('/api/online/src')) return { ok: true, js: 'x' };
      if (u.startsWith('/api/online/data')) return { ok: true, data: {} };
      throw new Error('unexpected api ' + u);
    };
    const post = async (u, body) => {
      if (u === '/api/online/dl/check') {
        const list = (body.chapters || []).map((c) => ({ id: c.id, index: c.index, title: c.title, exists: true, name: '书 第1话.zip' }));
        return { ok: true, dir: 'D:\\manga\\书', chapters: list };
      }
      if (u === '/api/online/dl/subs') {
        const patch = body.sub || {};
        const cur = subsDoc.subs.find((s) => s.id === patch.id);
        if (cur && patch.chapters) Object.assign(cur.chapters, patch.chapters);
        return { ok: true };
      }
      if (u === '/api/queue/add') { queueCalls.push(body); return { ok: true, added: 1 }; }
      if (u === '/api/queue/start') return { ok: true };
      throw new Error('unexpected post ' + u);
    };
    const ctx = { Blob, Uint8Array, Promise, setTimeout, clearTimeout, console, Date, Math, JSON, Error, Object, Array, String, Number, encodeURIComponent, localStorage: { getItem: () => null, setItem: () => {} }, api, post };
    ctx.window = ctx;
    vm.runInNewContext(code, ctx);
    const O = {
      instantiate: async () => ({
        __initJob: Promise.resolve(),
        comic: { loadInfo: async () => ({ title: '书', chapters: [{ id: 'c1', title: '第1话' }] }) },
      }),
      flatChapters: (x) => x,
    };
    return { api2: ctx.MHONLINE_DOWNLOAD(O), subsDoc, queueCalls };
  }

  const env = runEnv({ c1: { title: '第1话', no: '1', zip: 'D:\\manga\\书\\书 第1话.zip', doneAt: 1, cloudQueued: false } });
  let qOk = false;
  const makeDeps = (targetEnv, ok) => ({
    loadPages: async () => ({ pages: [{}], chained: false }),
    fetchBlob: async () => pngBlob(),
    startJob: async () => ({ ok: true, jobId: 'jx' }),
    postPage: async () => ({ ok: true }),
    finishJob: async () => ({ ok: true, zip: 'D:\\manga\\书\\书 第1话.zip' }),
    cancelJob: async () => {},
    saveSub: async (patch) => {
      const cur = targetEnv.subsDoc.subs.find((s) => s.id === patch.id);
      if (cur && patch.chapters) Object.assign(cur.chapters, patch.chapters);
    },
    queueZip: async (zip, store) => { targetEnv.queueCalls.push({ zip, store }); return ok ? { ok: true, added: 1 } : { ok: false, error: 'queue down' }; },
    sleep: async () => {},
  });
  const r1 = await env.api2.runAutoFollow({ deps: makeDeps(env, false) });
  assert.equal(r1.cloudQueued, 0);
  assert.equal(r1.cloudRetry, 1);
  assert.equal(env.subsDoc.subs[0].chapters.c1.cloudQueued, false, '入队失败必须保留 false 等下一轮补传');
  qOk = true;
  const r2 = await env.api2.runAutoFollow({ deps: makeDeps(env, true) });
  assert.equal(r2.cloudQueued, 1, '下一轮补传成功');
  assert.equal(r2.cloudRetry, 0);
  assert.equal(env.subsDoc.subs[0].chapters.c1.cloudQueued, true);
  assert.equal(env.queueCalls.length, 2);

  const envOld = runEnv({ c1: { title: '第1话', no: '1', zip: 'D:\\manga\\书\\书 第1话.zip', doneAt: 1 } });
  const rOld = await envOld.api2.runAutoFollow({ deps: makeDeps(envOld, true) });
  assert.equal(envOld.queueCalls.length, 0, '没标 cloudQueued 的历史记录不得自动补传');
  assert.equal(rOld.cloudQueued, 0);
});

test('runAutoFollow stops immediately on download conflict instead of spinning through all chapters', async () => {
  const code = fs.readFileSync(path.join(__dirname, 'download.js'), 'utf8');
  const subsDoc = {
    version: 1,
    subs: [{ id: 'src:1', sourceId: 'src', comicId: '1', title: '书', destDir: '', autoDl: true, autoCloud: false, chapters: {} }],
  };
  let loadPagesCalls = 0, startCalls = 0;
  const ctx = {
    Blob, Uint8Array, Promise, setTimeout, clearTimeout, console, Date, Math, JSON, Error, Object, Array, String, Number, encodeURIComponent,
    localStorage: { getItem: () => null, setItem: () => {} },
    api: async (u) => {
      if (u === '/api/online/dl/subs') return { ok: true, doc: JSON.parse(JSON.stringify(subsDoc)) };
      if (u === '/api/online/sources') return { ok: true, sources: [{ key: 'src', name: 'S' }] };
      if (u.startsWith('/api/online/src')) return { ok: true, js: 'x' };
      if (u.startsWith('/api/online/data')) return { ok: true, data: {} };
      throw new Error('unexpected api ' + u);
    },
    post: async (u) => {
      if (u === '/api/online/dl/check') return { ok: true, dir: '', chapters: [] };
      throw new Error('unexpected post ' + u);
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx);
  const O = {
    instantiate: async () => ({
      __initJob: Promise.resolve(),
      comic: { loadInfo: async () => ({ title: '书', chapters: [1, 2, 3, 4, 5].map((n) => ({ id: 'c' + n, title: '第' + n + '话' })) }) },
    }),
    flatChapters: (x) => x,
  };
  const api2 = ctx.MHONLINE_DOWNLOAD(O);
  const deps = {
    loadPages: async () => { loadPagesCalls++; return { pages: [{}], chained: false }; },
    startJob: async () => { startCalls++; return { ok: false, conflict: true, error: '该目标正在下载中' }; },
    fetchBlob: async () => pngBlob(),
    postPage: async () => ({ ok: true }),
    finishJob: async () => ({ ok: true }),
    cancelJob: async () => {},
    saveSub: async () => {},
    queueZip: async () => ({ ok: true, added: 1 }),
    sleep: async () => {},
  };
  const out = await api2.runAutoFollow({ deps });
  assert.equal(out.conflict, true);
  assert.equal(out.stoppedEarly, true);
  assert.equal(loadPagesCalls, 1, '冲突后立即中止，只尝试第一话');
  assert.equal(startCalls, 1);
});

test('manualAutoCheck is blocked by backend cooldown without starting any download loop', async () => {
  const code = fs.readFileSync(path.join(__dirname, 'download.js'), 'utf8');
  const posts = [], apis = [], toasts = [];
  const ctx = {
    Blob, Uint8Array, Promise, setTimeout, clearTimeout, console, Date, Math, JSON, Error, Object, Array, String, Number, encodeURIComponent,
    localStorage: { getItem: () => null, setItem: () => {} },
    api: async (u) => { apis.push(u); throw new Error('should not call api ' + u); },
    post: async (u, body) => { posts.push([u, body]); return { ok: false, cooldown: true, retryAfterSec: 21 }; },
    toast: (m) => toasts.push(String(m)),
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx);
  const api2 = ctx.MHONLINE_DOWNLOAD({ flatChapters: (x) => x });
  await api2.manualAutoCheck({
    deps: { loadPages: async () => { throw new Error('must not download'); } },
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], '/api/online/dl/subs');
  assert.equal(posts[0][1].action, 'checkManual');
  assert.equal(apis.length, 0, '被后端 cooldown 拒绝时不能拉账本/启动下载循环');
  assert.ok(toasts.some((t) => t.includes('刚检查过') && t.includes('稍候')), JSON.stringify(toasts));
});

test('syncDownloadedSets creates one book-named set at >=2 keys, updates on new chapter, and is idempotent', async () => {
  const b1 = { key: 'p:f:/lib/online/书 第1话.zip', path: 'F:/lib/online/书 第1话.zip', title: '书 第1话' };
  const b10 = { key: 'p:f:/lib/online/书 第10话.zip', path: 'F:/lib/online/书 第10话.zip', title: '书 第10话' };
  const b2 = { key: 'p:f:/lib/online/书 第2话.zip', path: 'F:/lib/online/书 第2话.zip', title: '书 第2话' };
  const dir = 'F:\\lib\\online';
  const keys = Array.from(DL.collectKeysForDir([b10, b2, b1], dir));
  assert.deepEqual(keys, [b1.key, b2.key, b10.key], '按话号自然排序且 key 稳定');

  assert.equal(DL.planDownloadedSet('书', [b1.key], []).action, 'none', '1 话不建合集（一卷不构成一套）');
  let sets = [];
  let writes = 0;
  const api = {
    all: () => sets.map((s) => ({ id: s.id, name: s.name, keys: s.keys.slice() })),
    load: async () => sets,
    create: (name, ks) => { writes++; const s = { id: 's1', name, keys: Array.from(ks) }; sets.push(s); return s; },
    setKeys: (id, ks) => { writes++; const s = sets.find((x) => x.id === id); if (!s) return false; s.keys = Array.from(ks); return true; },
    byId: (id) => sets.find((x) => x.id === id) || null,
    rename: (id, n) => { writes++; const s = sets.find((x) => x.id === id); if (!s) return false; s.name = n; return true; },
  };
  const changed1 = await DL.syncDownloadedSets({ title: '书', dir, books: [b1], setsApi: api, noRefresh: true });
  assert.equal(changed1, false);
  assert.equal(writes, 0);
  const changed2 = await DL.syncDownloadedSets({ title: '书', dir, books: [b1, b2], setsApi: api, noRefresh: true });
  assert.equal(changed2, true);
  assert.equal(sets.length, 1);
  assert.equal(sets[0].name, '书');
  assert.deepEqual(sets[0].keys, [b1.key, b2.key]);
  assert.equal(writes, 1, 'create 内部已持久化，只写一次');
  const writesAfterCreate = writes;
  const changed3 = await DL.syncDownloadedSets({ title: '书', dir, books: [b1, b2], setsApi: api, noRefresh: true });
  assert.equal(changed3, false, '幂等：无变化不写 config/不新建重复 set');
  assert.equal(writes, writesAfterCreate);
  const changed4 = await DL.syncDownloadedSets({ title: '书', dir, books: [b1, b2, b10], setsApi: api, noRefresh: true });
  assert.equal(changed4, true);
  assert.equal(sets.length, 1, '新下的这卷并入已有 set，不建第二套');
  assert.deepEqual(sets[0].keys, [b1.key, b2.key, b10.key]);
  assert.equal(writes, writesAfterCreate + 1);

  // 同名已有 set（成员完全重叠/同名）：复用 id 更新而不是再建一条
  const existing = [{ id: 'old', name: '书', keys: [b1.key, 'p:other'] }];
  const planSameName = DL.planDownloadedSet('书', [b1.key, b2.key], existing);
  assert.equal(planSameName.action, 'update');
  assert.equal(planSameName.setId, 'old');
  assert.ok(Array.from(planSameName.keys).includes('p:other'), '已有其它成员保留');

  // 没有 key 字段时按后端同口径兜底 bookKeyOf
  assert.equal(DL.bookKeyOf({ path: 'F:\\lib\\online\\书 第1话.zip', title: '书 第1话' }), 'p:f:/lib/online/书 第1话.zip');
});

test('daily auto reset stale dayTries on a new date and caps attempts at 3 per day', async () => {
  const code = fs.readFileSync(path.join(__dirname, 'download.js'), 'utf8');
  const store = {};
  let apiCalls = 0;
  const ctx = {
    Blob, Uint8Array, Promise, setTimeout, clearTimeout, console, Date, Math, JSON, Error, Object, Array, String, Number, encodeURIComponent,
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    api: async (u) => {
      if (u === '/api/online/dl/subs') { apiCalls++; return { ok: true, doc: { subs: [] } }; }
      throw new Error('unexpected api ' + u);
    },
    post: async (u) => { throw new Error('unexpected post ' + u); },
    toast: () => {},
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx);
  const api2 = ctx.MHONLINE_DOWNLOAD({ flatChapters: (x) => x });
  const today = api2.todayKey();
  store['mhOnlineDlDayTries'] = JSON.stringify({ date: today, tries: 3 });
  api2.onlineAutoFollowDaily();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls, 0, '当天已尝试 3 次不再自动跑');

  api2._AUTO.dayDone = false;
  store['mhOnlineDlDayTries'] = JSON.stringify({ date: '2000-01-01', tries: 3 });
  api2.onlineAutoFollowDaily();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiCalls, 1, '换新日期后 dayTries 重置为 1 并重新允许自动追新');
  assert.equal(JSON.parse(store['mhOnlineDlDayTries']).date, today);
  assert.equal(JSON.parse(store['mhOnlineDlDayTries']).tries, 1);
  assert.equal(store['mhOnlineDlDay'], today, '本轮正常结束后才写 dayDone');
});
