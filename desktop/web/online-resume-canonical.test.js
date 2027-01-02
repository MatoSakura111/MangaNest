'use strict';

/* ROOT-ONLINE-RESUME：在线续播统一复用动画库里的 canonical 在线系列（真实字段完整保留），
   无对应在线系列时走 DTO 浅拷贝兜底，不再手写 eps:[]/score:0 的残缺假详情。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const eventsSrc = fs.readFileSync(path.join(__dirname, 'anime', 'events.js'), 'utf8');

function makeEnv(extraSeries) {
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
    key: 'bgm:501963', dir: 'D:\\lib\\无职转生 第三季', path: 'D:\\lib\\无职转生 第三季\\S03E14.mkv',
    name: '无职转生 第三季', online: false, sourceKind: 'local', bgmSid: 501963,
    eps: [{ e: 14, path: 'D:\\lib\\无职转生 第三季\\S03E14.mkv' }], count: 14, score: 7.1,
  };
  const state = { series: [localSameTitle].concat(extraSeries || []) };
  const AC = {
    body,
    data() { return state; },
    onlineKeyOf(n) {
      return String(n || '').trim().toLowerCase().replace(/[\s\u3000·•:：;；/／\\\-—–_()（）【】\[\]「」『』《》<>!?！？,.，。'"‘’“”~～+]+/g, '');
    },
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
  return { api, opened, state, localSameTitle };
}

function canonicalOnline() {
  return {
    key: 'bgm:501963',
    dir: 'D:\\AnimeRoot\\无职转生 第三季',
    folder: '无职转生 第三季',
    name: '无职转生 第三季',
    tag: 'TV',
    count: 14,
    bytes: 0,
    latest: 1700000000,
    eps: [],
    online: true,
    sourceKind: 'online',
    sites: [{ source: 'girigiri', sid: '27119' }],
    score: 8.6,
    seenLabel: '第 5 集',
    bgmSid: 501963,
    bgmEps: 14,
    bgmFinished: false,
    bgmScore: 8.6,
    bgmName: '无职转生 第三季',
    bgmCover: 'https://example.test/bgm.jpg',
    _unkept: false,
    sid: '27119',
    source: 'girigiri',
    cover: 'https://example.test/cover.jpg',
    year: '2024',
    kind: 'TV',
    status: '连载',
    desc: '简介',
    subject: '无职转生',
  };
}

function railPlayItem(over) {
  const base = {
    key: 'bgm:501963',
    displayTitle: '无职转生 第三季',
    name: '无职转生 第三季',
    sourceKind: 'online', online: true,
    sid: '27119', source: 'girigiri', subject: '无职转生 第三季',
    ep: 3, onlineEp: 3, label: '第 3 集', count: 14, pos: 6, duration: 100,
    done: false, nextUp: false, dir: '', path: '', cover: '',
  };
  return Object.assign(base, over || {});
}

test('库内存在真实在线系列时，续播传 openDetail 的是真实系列浅拷贝且原对象不被修改', () => {
  const canonical = canonicalOnline();
  const env = makeEnv([canonical]);
  const item = railPlayItem();
  const snapshot = JSON.parse(JSON.stringify(canonical));

  const hit = env.api.findSeriesForResume(item);
  assert.ok(hit, 'online resume should resolve a series');
  assert.notEqual(hit, canonical, 'must return a shallow copy, not the canonical object itself');
  assert.notEqual(hit, env.localSameTitle, 'must not pick same-title local series');
  assert.equal(hit.score, 8.6);
  assert.equal(hit.seenLabel, '第 5 集');
  assert.equal(hit.bgmSid, 501963);
  assert.equal(hit.bgmEps, 14);
  assert.equal(hit.bgmFinished, false);
  assert.equal(hit.bgmScore, 8.6);
  assert.equal(hit.bgmName, '无职转生 第三季');
  assert.equal(hit.bgmCover, 'https://example.test/bgm.jpg');
  assert.equal(hit._unkept, false);
  assert.equal(hit.dir, canonical.dir);
  assert.equal(hit.count, 14);
  assert.equal(hit.cover, canonical.cover);
  assert.equal(hit.sites, canonical.sites);
  assert.equal(hit.eps, canonical.eps);
  assert.equal(hit.online, true);
  assert.equal(hit.sourceKind, 'online');
  assert.equal(hit.onlineEp, 3);
  assert.equal(hit.ep, 3);
  assert.equal(hit.target, item);
  assert.equal(hit.sid, '27119');
  assert.equal(hit.source, 'girigiri');

  env.api.resumeOnline(item, { start: 6, ep: 3 });
  assert.equal(env.opened.length, 1);
  const call = env.opened[0];
  assert.equal(call.s.score, 8.6);
  assert.equal(call.s.seenLabel, '第 5 集');
  assert.equal(call.s.bgmEps, 14);
  assert.equal(call.s._unkept, false);
  assert.equal(call.s.dir, canonical.dir);
  assert.equal(call.s.onlineEp, 3);
  assert.equal(call.s.ep, 3);
  assert.equal(call.o.autoPlay, true);
  assert.equal(call.o.resumeEp, 3);
  assert.equal(call.o.resumeStart, 6);

  assert.deepEqual(JSON.parse(JSON.stringify(canonical)), snapshot, 'canonical series must stay untouched');
});

test('同一在线系列的多个 target 按身份命中 canonical 系列，不误配同名本地系列', () => {
  const canonical = canonicalOnline();
  const env = makeEnv([canonical]);

  const first = railPlayItem({ sid: '27119', source: 'girigiri', ep: 3, onlineEp: 3 });
  const explicitOther = {
    sourceKind: 'online', online: true, sid: 'age-9', source: 'age',
    onlineEp: 7, ep: 7, name: '另一来源条目', dir: '', path: '',
  };
  env.api.resumeOnline(first, { start: 6, ep: 3, target: explicitOther });
  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].s.sid, 'age-9');
  assert.equal(env.opened[0].s.source, 'age');
  assert.equal(env.opened[0].s.onlineEp, 7);
  assert.equal(env.opened[0].s.ep, 7);
  assert.equal(env.opened[0].s.score, 8.6);
  assert.equal(env.opened[0].s.seenLabel, '第 5 集');
  assert.equal(env.opened[0].s.dir, canonical.dir);

  const bySid = {
    sourceKind: 'online', online: true, name: '改了名的在线记录',
    sid: '27119', source: 'girigiri', ep: 4, onlineEp: 4,
  };
  env.api.resumeOnline(bySid, { start: 12, ep: 4 });
  assert.equal(env.opened.length, 2);
  assert.equal(env.opened[1].s.name, '无职转生 第三季');
  assert.equal(env.opened[1].s.score, 8.6);
  assert.equal(env.opened[1].s.onlineEp, 4);
  assert.notEqual(env.opened[1].s, env.localSameTitle);

  const byName = {
    sourceKind: 'online', online: true, name: '无职转生 第三季',
    ep: 5, onlineEp: 5, dir: '', path: '',
  };
  const hit = env.api.findSeriesForResume(byName);
  assert.ok(hit);
  assert.notEqual(hit, env.localSameTitle, 'name fallback must only match online canonical series');
  assert.equal(hit.online, true);
  assert.equal(hit.score, 8.6);
  assert.equal(hit.bgmEps, 14);
});

test('库内无对应在线系列时不造假详情字段、走统一兜底路径且不崩溃', () => {
  const env = makeEnv([]);
  const item = railPlayItem({
    key: '', sid: 'age-9', source: 'age', ep: 5, onlineEp: 5,
    name: '未收藏的在线番', displayTitle: '未收藏的在线番',
  });
  delete item.bgmSid;
  const ser = env.api.findSeriesForResume(item);
  assert.ok(ser);
  assert.notEqual(ser, env.localSameTitle);
  assert.equal(ser.online, true);
  assert.equal(ser.sourceKind, 'online');
  assert.equal(ser.sid, 'age-9');
  assert.equal(ser.source, 'age');
  assert.equal(ser.onlineEp, 5);
  assert.equal(ser.ep, 5);
  assert.equal(ser.target, item);
  assert.equal('score' in ser, false, 'must not fabricate score:0 fake detail metadata');
  assert.equal('seenLabel' in ser, false, 'must not fabricate seenLabel');
  assert.equal('sites' in ser, false, 'must not fabricate sites');
  assert.equal('bgmSid' in ser, false, 'must not fabricate bgmSid');
  assert.equal(ser.name, '未收藏的在线番');

  env.api.resumeOnline(item, { start: 30, ep: 5 });
  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].s.online, true);
  assert.equal(env.opened[0].s.sourceKind, 'online');
  assert.equal(env.opened[0].s.onlineEp, 5);
  assert.equal(env.opened[0].s.target, item);
  assert.equal(env.opened[0].o.autoPlay, true);
  assert.equal(env.opened[0].o.resumeEp, 5);
  assert.equal(env.opened[0].o.resumeStart, 30);

  env.api.openSeries(item);
  assert.equal(env.opened.length, 2);
  assert.equal(env.opened[1].o.autoPlay, false);
  assert.equal(env.opened[1].s.onlineEp, 5);
});
