'use strict';

/* 02 §8.1 / §G：events.js 续播身份跳转契约（DTO 字段消费、不丢 sid/source/onlineEp、不跨源换算）。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const eventsSrc = fs.readFileSync(path.join(__dirname, 'anime', 'events.js'), 'utf8');

function makeEnv() {
  const opened = [];
  const stubEl = () => ({
    addEventListener() {},
    querySelectorAll() { return []; },
    contains() { return false; },
    getAttribute() { return ''; },
    hidden: false,
    innerHTML: '',
  });
  const body = Object.assign(stubEl(), { getAttribute() { return ''; } });
  const document = {
    readyState: 'complete',
    body,
    getElementById() { return null; },
    addEventListener() {},
    removeEventListener() {},
  };
  const localSameTitle = {
    key: 'bgm:1', dir: 'D:\\lib\\同名本地', path: 'D:\\lib\\同名本地\\e1.mkv',
    name: '无职转生Ⅲ 到了异世界就拿出真本事', online: false, bgmSid: 1,
    eps: [{ e: 1 }], count: 1,
  };
  const localMerged = {
    key: 'bgm:501963', dir: 'F:\\无职转生 第三季', path: 'F:\\无职转生 第三季\\S03E14.mkv',
    name: '无职转生 第三季', online: false, bgmSid: 501963,
    eps: [], count: 14, s: 3, e: 14,
  };
  const state = { series: [localSameTitle, localMerged] };
  const AC = {
    body,
    data() { return state; },
    onlineKeyOf(n) { return String(n || '').toLowerCase().replace(/\s+/g, ''); },
    byDir() { return null; },
    SELSET: {},
    syncFilterUI() {},
    selCount() { return 0; },
    view() { return 'card'; },
    sort() { return 'recent'; },
    openDetail(s, o) { opened.push({ s, o }); },
    openUrl() {},
    openSite() {},
  };
  const sandbox = {
    window: null,
    document,
    console,
    setTimeout() { return 0; },
    clearTimeout() {},
    toast() {},
    esc(x) { return String(x || ''); },
    api() { return Promise.resolve({ ok: true }); },
    post() { return Promise.resolve({ ok: true }); },
    MARQUEE: null,
    localStorage: { getItem() { return null; }, setItem() {} },
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = function () {};
  vm.runInNewContext(eventsSrc, sandbox, { filename: 'anime/events.js' });
  const api = sandbox.MHANIME_EVENTS(AC);
  return { api, opened, state, localSameTitle, localMerged };
}

function railPlayItem(over) {
  const base = {
    key: 'bgm:501963',
    displayTitle: '无职转生Ⅲ 到了异世界就拿出真本事',
    name: '无职转生Ⅲ 到了异世界就拿出真本事',
    sourceKind: 'online', online: true,
    sid: '27119', source: 'girigiri', subject: '无职转生Ⅲ 到了异世界就拿出真本事',
    ep: 3, onlineEp: 3, label: '第 3 集', count: 14, pos: 6, duration: 100,
    done: false, nextUp: false, dir: '', path: '', cover: '',
  };
  return Object.assign(base, over || {});
}

test('同标题本地存在时，在线 target 仍走自己的 sid/source 与 onlineEp，不被本地吞掉', () => {
  const env = makeEnv();
  const item = railPlayItem();
  const hit = env.api.findSeriesForResume(item);
  assert.ok(hit, 'online item should resolve to online open params');
  assert.equal(hit.online, true);
  assert.equal(hit.sourceKind, 'online');
  assert.equal(hit.sid, '27119');
  assert.equal(hit.source, 'girigiri');
  assert.equal(hit.onlineEp, 3);
  assert.notEqual(hit, env.localSameTitle);
  assert.notEqual(hit, env.localMerged);
  assert.equal(hit.path, '');
  assert.deepEqual(Array.isArray(hit.eps) ? hit.eps : [], [], 'must not fabricate local eps');

  env.api.resumeOnline(item, { start: 6, ep: 3 });
  assert.equal(env.opened.length, 1);
  const call = env.opened[0];
  assert.equal(call.s.online, true);
  assert.equal(call.s.sid, '27119');
  assert.equal(call.s.source, 'girigiri');
  assert.equal(call.s.onlineEp, 3);
  assert.equal(call.s.dir, '');
  assert.equal(call.s.path, '');
  assert.equal(call.o.autoPlay, true);
  assert.equal(call.o.resumeEp, 3, 'online resumeEp must equal target onlineEp');
  assert.equal(call.o.resumeStart, 6);
  assert.notEqual(call.s.dir, env.localMerged.dir);
});

test('不同名合并卡不造错本地 path/eps，在线 target 用自身集号而非本地集号', () => {
  const env = makeEnv();
  const onlineTarget = {
    sourceKind: 'online', online: true, source: 'age', sid: 'age-9',
    name: '完全不同的标题', ep: 5, onlineEp: 5, pos: 40, count: 12,
    done: false, nextUp: false, dir: '', path: '', at: '2026-01-02T00:00:00',
  };
  const localTarget = {
    sourceKind: 'local', online: false, dir: 'F:\\无职转生 第三季',
    path: 'F:\\无职转生 第三季\\S03E14.mkv', name: '无职转生 第三季', ep: 14, pos: 10,
  };
  const card = {
    key: 'bgm:999', displayTitle: '完全不同的标题', name: '完全不同的标题',
    online: true, primaryTarget: onlineTarget, targets: [onlineTarget, localTarget],
    alternates: [localTarget], ep: 5, pos: 40, dir: '', path: '', count: 12,
  };
  const ser = env.api.findSeriesForResume(card);
  assert.equal(ser.online, true);
  assert.equal(ser.sid, 'age-9');
  assert.equal(ser.source, 'age');
  assert.equal(ser.onlineEp, 5);
  assert.equal(ser.path, '');
  assert.equal(ser.dir, '');
  assert.equal(ser.eps.length, 0, 'card must not get fabricated local eps/path');
  assert.equal(ser.key, 'bgm:999');

  env.api.resumeOnline(card, {});
  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].o.resumeEp, 5, 'must use onlineEp 5, never local ep 14');
  assert.equal(env.opened[0].o.resumeStart, 40);
  assert.equal(env.opened[0].s.sid, 'age-9');
  assert.equal(env.opened[0].s.source, 'age');
  assert.equal(env.opened[0].s.path, '');
});

test('rail 传精确 target/opts 时原样按该 target 打开，不跨源换算', () => {
  const env = makeEnv();
  const item = railPlayItem({
    sid: '27119', source: 'girigiri', ep: 3, onlineEp: 3,
  });
  const explicitTarget = {
    sourceKind: 'online', online: true, sid: '999', source: 'mxdm',
    onlineEp: 7, ep: 7, dir: '', path: '', name: '另一来源条目',
  };
  env.api.resumeOnline(item, { target: explicitTarget, noAutoPlay: false });
  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].s.sid, '999');
  assert.equal(env.opened[0].s.source, 'mxdm');
  assert.equal(env.opened[0].s.onlineEp, 7);
  assert.equal(env.opened[0].o.resumeEp, 7);
  assert.equal(env.opened[0].o.autoPlay, true);

  // rail 合并后的 item 自身带 sourceKind/ep（无 opts.target）时按 item 字段原样打开
  const merged = railPlayItem({
    key: 'bgm:777', sid: '777-sid', source: 'girigiri',
    ep: 4, onlineEp: 4, pos: 12,
  });
  env.api.resumeOnline(merged, { start: 12, ep: 4 });
  const second = env.opened[1];
  assert.equal(second.s.sid, '777-sid');
  assert.equal(second.s.source, 'girigiri');
  assert.equal(second.o.resumeEp, 4);
  assert.equal(second.o.resumeStart, 12);
});

test('本地 target 仍按精确 dir/path 命中库内系列，不因改名丢失', () => {
  const env = makeEnv();
  const localItem = {
    key: '', name: '改了名的本地番', sourceKind: 'local', online: false,
    dir: '', path: 'F:\\无职转生 第三季\\S03E14.mkv', ep: 14, pos: 10,
    sid: 'stale-sid', source: 'stale-source',
  };
  const hit = env.api.findSeriesForResume(localItem);
  assert.equal(hit, env.localMerged, 'local path under series dir must hit local series');
  env.api.resumeOnline(localItem, { start: 10 });
  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].s, env.localMerged);
  assert.equal(env.opened[0].o.resumeEp, 14);
  assert.equal(env.opened[0].o.resumeStart, 10);
  assert.equal(env.opened[0].o.autoLocal, 'F:\\无职转生 第三季\\S03E14.mkv',
    'local branch must use autoLocal path instead of online autoPlay');
  assert.equal(env.opened[0].o.autoPlay, undefined, 'local branch must not trigger online autoPlay');
  assert.equal(env.opened[0].s.online, false);
});

test('本地 series 命中且 target 只有集号时，autoLocal 按本番真实剧集路径定位', () => {
  const env = makeEnv();
  const item = {
    key: 'bgm:501963', name: '无职转生 第三季', sourceKind: 'local', online: false,
    dir: 'F:\\无职转生 第三季', ep: 14, pos: 33,
  };
  env.api.resumeOnline(item, { start: 33 });
  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].s, env.localMerged);
  assert.equal(env.opened[0].o.autoLocal, undefined,
    '既无 path 又无本地 eps 时不臆造路径，安全降级为只开详情');
  assert.equal(env.opened[0].o.resumeStart, 33);
  assert.equal(env.opened[0].o.resumeEp, 14);

  const baseDir = env.localSameTitle.dir;
  env.localSameTitle.eps = [
    { e: 1, path: baseDir + '\\e1.mkv' },
    { e: 2, path: baseDir + '\\e2.mkv' },
  ];
  const withEps = {
    key: 'bgm:1', name: '同标题不同季', sourceKind: 'local', online: false,
    dir: baseDir, ep: 2, pos: 8,
  };
  env.api.resumeOnline(withEps, { start: 8 });
  const second = env.opened[1];
  assert.equal(second.s, env.localSameTitle);
  assert.equal(second.o.autoLocal, baseDir + '\\e2.mkv', '按集号命中本番真实剧集路径');
  assert.equal(second.o.resumeStart, 8);
});
