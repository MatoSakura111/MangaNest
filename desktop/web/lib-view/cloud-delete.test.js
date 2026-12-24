'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('./cloud-list.js');

test('cloudDelKey separates stores and keeps cid stable', () => {
  assert.equal(C.cloudDelKey('r2', 'abc'), 'r2|abc');
  assert.equal(C.cloudDelKey('', 'abc'), '|abc');
  assert.notEqual(C.cloudDelKey('main', 'abc'), C.cloudDelKey('r2', 'abc'));
  assert.equal(C.cloudDelKey(undefined, null), '|');
});

test('cloudDelBtnText shows idle label and running progress', () => {
  assert.equal(C.cloudDelBtnText(null), '删除');
  assert.equal(C.cloudDelBtnText({ done: 0, total: 0 }), '删除中 0/0');
  assert.equal(C.cloudDelBtnText({ done: 2, total: 5 }), '删除中 2/5');
  assert.equal(C.cloudDelBtnText({ done: '7', total: '9' }), '删除中 7/9');
});

test('cloudDelApplyStatus merges progress, finishes, and drops vanished tasks', () => {
  const job = { taskId: 't1', cid: 'c1', store: 'r2', label: '书', done: 0, total: 0 };
  const running = C.cloudDelApplyStatus(job, { ok: true, done: 2, total: 5, finished: false });
  assert.equal(running.keep, true);
  assert.equal(running.finished, false);
  assert.equal(running.job.done, 2);
  assert.equal(running.job.total, 5);
  assert.equal(running.job.label, '书');
  assert.equal(running.job.taskId, 't1');

  const done = C.cloudDelApplyStatus(job, {
    ok: true, done: 5, total: 5, deleted: 5, finished: true, success: true, failed: 0,
  });
  assert.equal(done.keep, false);
  assert.equal(done.finished, true);
  assert.equal(done.job.done, 5);
  assert.equal(done.status.success, true);

  const gone404 = C.cloudDelApplyStatus(job, { ok: false, error: '任务不存在或已清理' });
  assert.equal(gone404.keep, false);
  assert.equal(gone404.finished, false);
  assert.equal(gone404.gone, true);
  assert.equal(C.cloudDelApplyStatus(job, null).gone, true);
});

test('cloudDeleteVerdict reports full success only when success=true and failed=0', () => {
  const v = C.cloudDeleteVerdict('书A', {
    ok: true, finished: true, success: true, done: 3, total: 3, deleted: 3, ledger: 1,
    failed: 0, messages: true, errors: [],
    notes: ['已删新图消息 3 张'],
  });
  assert.equal(v.ok, true);
  assert.match(v.text, /已从云端删除《书A》/);
  assert.match(v.text, /删掉 3 个对象/);
  assert.match(v.text, /清理 1 条书库记录/);
  assert.match(v.text, /已删新图消息 3 张/);
  assert.equal(v.detail, '');

  const tgLegacy = C.cloudDeleteVerdict('旧书', {
    ok: true, finished: true, success: true, done: 4, total: 4, deleted: 3, ledger: 1,
    failed: 0, messages: true, errors: [],
    notes: ['已删新图消息 3 张；早期未记录消息 ID 的 1 张原图保留在频道中'],
  });
  assert.equal(tgLegacy.ok, true);
  assert.match(tgLegacy.text, /早期未记录消息 ID 的 1 张原图保留在频道中/);
});

test('cloudDeleteVerdict reports partial failure without claiming full deletion', () => {
  const v = C.cloudDeleteVerdict('书B', {
    ok: true, finished: true, success: false, done: 3, total: 3, deleted: 2, ledger: 0,
    failed: 1, messages: true, errors: ['mh/b/2.jpg：HTTP 500'], notes: [],
  });
  assert.equal(v.ok, false);
  assert.equal(v.text, '部分删除失败（成功 2 / 共 3，已保留重试记录）');
  assert.doesNotMatch(v.text, /已从云端删除/);
  assert.match(v.detail, /HTTP 500/);
  assert.equal(v.refresh, true);

  const legacyFailed = C.cloudDeleteVerdict('书C', {
    ok: true, finished: true, success: false, done: 2, total: 2, deleted: 1,
    failed: 1, errors: ['boom'],
  });
  assert.equal(legacyFailed.ok, false);
  assert.match(legacyFailed.text, /成功 1 \/ 共 2/);

  const defensive = C.cloudDeleteVerdict('书D', {
    ok: true, finished: true, success: true, done: 1, total: 1, deleted: 1,
    failed: 1, errors: ['不应算全成功'],
  });
  assert.equal(defensive.ok, false, '即使 success 为 true，failed>0 也不能报全成功');
});
