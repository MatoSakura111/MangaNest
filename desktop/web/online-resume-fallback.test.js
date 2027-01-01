'use strict';
/* 在线下载续传定位兜底：chapterId→chapterNo→chapterTitle 全不匹配时不再静默取最后一话，
   返回失败并走 handleResumeFail 提示用户回详情页重新发起。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'online-src', 'download-resume.js'), 'utf8');

const CHAPTERS = [
  { id: 'c1', no: '1', title: '第一话' },
  { id: 'c2', no: '2', title: '第二话' },
  { id: 'c3', no: '3', title: '第三话' },
];

function loadResume(chapters = CHAPTERS) {
  const calls = { toasts: [], statusBar: [], started: [], posts: [], opened: [], picks: [] };
  const RUN = { status: 'idle', pendingBatch: null, pendingHint: null };
  const inst = {
    comic: {
      loadInfo() { return Promise.resolve({ title: '测试漫画', chapters: chapters.slice() }); },
    },
  };
  const sandbox = {
    console,
    Promise,
    Object,
    JSON,
    setTimeout,
    clearTimeout,
    toast(msg, ms) { calls.toasts.push({ msg, ms }); },
    post(url, body) { calls.posts.push({ url, body }); return Promise.resolve({ ok: true, chapters: [] }); },
    api() { return Promise.resolve({ items: [{ source: 'jm', comicId: '9', status: 'paused' }] }); },
    DedupD2: { chapterPayload: (list) => list },
  };
  sandbox.window = sandbox;
  let pendingItems = [];
  sandbox.api = (url) => {
    if (url === '/api/online/dl/pending') return Promise.resolve({ items: pendingItems });
    return Promise.resolve({});
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);

  const O = {
    S: { cur: '', inst: null },
    flatChapters(list) { return list; },
    openComic(id) { calls.opened.push(id); },
  };
  const D = {
    RUN,
    chapterListOf(obj) { return obj.chList; },
    clearPendingSession() {},
    cloneChap(c) { return Object.assign({}, c); },
    instantiateSource() { return Promise.resolve(inst); },
    isBatchRunning() { return false; },
    isWebClient() { return false; },
    loadPendingSession() { return null; },
    normTitle(s) { return String(s == null ? '' : s).trim(); },
    setStatusBar(msg, busy, warn) { calls.statusBar.push({ msg, busy, warn }); },
    startBatchRun(batch) { calls.started.push(batch); return Promise.resolve(); },
  };
  const mod = sandbox.MHONLINE_DL_RESUME(O, D);
  mod._wire();
  return { mod, calls, RUN, setPendingItems(items) { pendingItems = items; } };
}

test('buildBatchFromBackend：三要素全不匹配返回 null，不取最后一话', async () => {
  const t = loadResume();
  const batch = await t.mod.buildBatchFromBackend({
    source: 'jm', comicId: '9', comicTitle: '测试漫画',
    chapterId: 'nope-id', chapterNo: '99', chapterTitle: '不存在的话',
  });
  assert.equal(batch, null);
});

test('buildBatchFromBackend：chapterId 命中优先，不串到最后一话', async () => {
  const t = loadResume();
  const batch = await t.mod.buildBatchFromBackend({
    source: 'jm', comicId: '9', comicTitle: '测试漫画',
    chapterId: 'c2', chapterNo: '1', chapterTitle: '第一话',
  });
  assert.ok(batch);
  assert.equal(batch.picked.length, 1);
  assert.equal(batch.picked[0].id, 'c2');
});

test('buildBatchFromBackend：chapterNo / chapterTitle 依次兜底匹配', async () => {
  const t = loadResume();
  const byNo = await t.mod.buildBatchFromBackend({
    source: 'jm', comicId: '9', comicTitle: '测试漫画',
    chapterId: 'missing', chapterNo: '3', chapterTitle: '第一话',
  });
  assert.ok(byNo);
  assert.equal(byNo.picked[0].id, 'c3');

  const byTitle = await t.mod.buildBatchFromBackend({
    source: 'jm', comicId: '9', comicTitle: '测试漫画',
    chapterId: 'missing', chapterNo: '99', chapterTitle: '第二话',
  });
  assert.ok(byTitle);
  assert.equal(byTitle.picked[0].id, 'c2');
});

test('resumePendingDownload：无法定位暂停的话时走 handleResumeFail，不续传', async () => {
  const t = loadResume();
  t.setPendingItems([{
    source: 'jm', comicId: '9', comicTitle: '测试漫画', status: 'paused',
    chapterId: 'nope-id', chapterNo: '99', chapterTitle: '不存在的话',
    destDir: '',
  }]);
  await t.mod.resumePendingDownload();
  assert.equal(t.calls.started.length, 0, '全不匹配不得启动续传');
  assert.equal(t.calls.posts.length, 0, '不得继续探测/下载错误章节');
  assert.ok(t.calls.toasts.some((x) => x.msg.indexOf('继续下载失败') === 0 && x.msg.includes('无法定位暂停的话')),
    '应提示继续下载失败');
  assert.ok(t.calls.statusBar.some((x) => x.msg === '有未完成的漫画下载' && x.warn === true),
    '应保留未完成任务状态提示');
});

test('resumePendingDownload：命中章节时正常续传', async () => {
  const t = loadResume();
  t.setPendingItems([{
    source: 'jm', comicId: '9', comicTitle: '测试漫画', status: 'paused',
    chapterId: 'c2', chapterNo: '2', chapterTitle: '第二话',
    destDir: '',
  }]);
  await t.mod.resumePendingDownload();
  assert.equal(t.calls.started.length, 1);
  assert.equal(t.calls.started[0].picked.length, 1);
  assert.equal(t.calls.started[0].picked[0].id, 'c2');
  assert.equal(t.calls.toasts.length, 0);
});
