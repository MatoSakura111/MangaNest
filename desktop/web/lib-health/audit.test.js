'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const LH_TEST_WEB = path.join(__dirname, '..');
const lhTestRead = (rel) => fs.readFileSync(path.join(LH_TEST_WEB, rel), 'utf8');

const lhTestLoad = () => {
  const window = {};
  const sandbox = {
    window,
    console,
    performance: { now: () => 0 },
    normPath: (s) => String(s == null ? '' : s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
    DedupD2: {
      bookKeyOf: (b, norm, isArch) => {
        const p = norm(b.path || b.folder || '');
        return p ? ((isArch(b) ? 'p:' : 'f:') + p) : '';
      }
    }
  };
  window.normPath = sandbox.normPath;
  window.DedupD2 = sandbox.DedupD2;
  vm.createContext(sandbox);
  vm.runInContext(lhTestRead('lib-health/audit.js'), sandbox, { filename: 'audit.js' });
  vm.runInContext(lhTestRead('lib-health/export.js'), sandbox, { filename: 'export.js' });
  vm.runInContext(lhTestRead('lib-health/ui.js'), sandbox, { filename: 'ui.js' });
  return { window, LH: window.LIBHEALTH, sandbox };
};

const lhTestBooks = () => ([
  {
    id: 1, title: '星之旅 第1卷', path: 'F:/lib/未分类/星之旅 第1卷', folder: 'F:/lib/未分类',
    category: '', tags: [], totalImages: 10, uploaded: 2, pages: [], store: 'tg',
    thumbSource: 'none', localExists: true
  },
  {
    id: 2, title: '星之旅 第2卷', path: 'F:/lib/未分类/星之旅 第2卷', folder: 'F:/lib/未分类',
    category: '', tags: [], totalImages: 10, uploaded: 2, pages: [{ url: '/p/1' }], store: 'tg',
    thumbSource: 'local', localExists: true
  },
  {
    id: 3, title: '缺封面书', path: 'F:/lib/杂/缺封面书', folder: 'F:/lib/杂',
    category: '杂', tags: [], totalImages: 5, uploaded: 0, pages: [],
    thumbSource: 'none', localExists: true
  }
]);

const lhTestAnime = () => ({
  series: [
    {
      name: '进击的巨人', dir: 'F:/anime/进击的巨人', online: false, count: 2,
      bgmAired: 4, eps: [{ e: 1, path: 'F:/anime/1.mkv' }, { e: 2, path: 'F:/anime/2.mkv' }]
    },
    {
      name: '失效番', dir: 'F:/anime/gone', online: false, count: 0,
      localExists: false, eps: []
    },
    {
      name: '在线番', dir: 'F:/anime/在线番', online: true, source: 'girigiri',
      sid: '123', count: 12, eps: []
    },
    { name: '重复番', dir: 'F:/anime/dup1', online: false, count: 1, eps: [{ e: 1 }] },
    { name: '重复番', dir: 'F:/anime/dup2', online: false, count: 1, eps: [{ e: 1 }] },
    { name: '路径重复A', dir: 'F:/anime/same', online: false, count: 1, eps: [{ e: 1 }] },
    { name: '路径重复B', dir: 'F:/anime/same', online: false, count: 1, eps: [{ e: 1 }] }
  ]
});

test('audit 纯函数：缺阅读页独立问题类型，保留原问题类型与合集建议', () => {
  const { LH } = lhTestLoad();
  const a = LH.audit(lhTestBooks());
  assert.equal(a.total, 3);
  assert.equal(a.counts.missingPages, 1);
  assert.equal(a.counts.missingCover, 2);
  const first = a.issues.find((it) => it.book && it.book.id === 1);
  assert.ok(first);
  assert.equal(first.flags.missingPages, true);
  assert.equal(first.flags.metaIssue, true);
  assert.equal(first.flags.missingTags, true);
  assert.ok(first.reasons.some((r) => r.type === 'missingPages' && /缺阅读页/.test(r.text)));
  assert.equal(a.setSuggestions.length, 1);
  assert.equal(a.setSuggestions[0].name, '星之旅');
  assert.equal(a.setSuggestions[0].memberCount, 2);
  assert.equal(a.anime.hasData, false);
});

test('auditAnime 纯函数：缺集 / 路径失效 / 在线卡 / 重复条目与空态', () => {
  const { LH } = lhTestLoad();
  const an = LH.auditAnime(lhTestAnime());
  assert.equal(an.hasData, true);
  assert.equal(an.total, 7);
  assert.equal(an.localCount, 6);
  assert.equal(an.onlineCount, 1);
  assert.equal(an.counts.missingEpisodes, 1);
  assert.equal(an.counts.brokenPath, 1);
  assert.equal(an.counts.onlineCard, 1);
  assert.equal(an.counts.duplicate, 4);

  const miss = an.issues.find((it) => it.name === '进击的巨人');
  assert.equal(JSON.stringify(miss.missingEpisodes), '[3,4]');
  assert.ok(miss.reasons.some((r) => r.type === 'missingEpisodes' && /缺 2 集/.test(r.text)));

  const gone = an.issues.find((it) => it.name === '失效番');
  assert.equal(gone.flags.brokenPath, true);
  assert.ok(gone.reasons.some((r) => r.type === 'brokenPath'));

  const online = an.issues.find((it) => it.name === '在线番');
  assert.equal(online.flags.onlineCard, true);
  assert.ok(online.reasons.some((r) => /来源 girigiri/.test(r.text) && /记录 12 集/.test(r.text)));

  const dupTitle = an.issues.filter((it) => it.name === '重复番');
  assert.equal(dupTitle.length, 2);
  assert.ok(dupTitle.every((it) => it.reasons.some((r) => r.type === 'duplicate' && /标题重复/.test(r.text))));
  const dupPath = an.issues.filter((it) => /路径重复/.test(it.name));
  assert.equal(dupPath.length, 2);
  assert.ok(dupPath.every((it) => it.reasons.some((r) => r.type === 'duplicate' && /路径重复/.test(r.text))));

  const empty = LH.auditAnime(null);
  assert.equal(empty.hasData, false);
  assert.equal(empty.total, 0);
  assert.equal(empty.issues.length, 0);

  const full = LH.audit(lhTestBooks(), { anime: lhTestAnime() });
  assert.equal(full.anime.hasData, true);
  assert.equal(full.animeCount, 7);
  assert.equal(full.anime.issueEntries, an.issueEntries);
});

test('报告导出同步包含动画体检部分（JSON / Markdown）', () => {
  const { LH } = lhTestLoad();
  const a = LH.audit(lhTestBooks(), { anime: lhTestAnime() });
  const json = JSON.parse(LH._.buildJsonReport(a));
  assert.equal(json.summary.animeTotal, 7);
  assert.equal(json.anime.total, 7);
  assert.equal(json.anime.issues.length, a.anime.issueEntries);
  assert.ok(json.issues.length >= 1);
  const md = LH._.buildMarkdownReport(a);
  assert.match(md, /## 动画库体检/);
  assert.match(md, /进击的巨人/);
  assert.match(md, /问题清单/);
});

test('动作：组成合集需确认，成功写 MHUNDO 撤销并刷新，取消/失败不写入', async () => {
  const { window, LH } = lhTestLoad();
  const toasts = [];
  window.toast = (m) => toasts.push(String(m));
  let answer = true;
  const confirms = [];
  window.appConfirm = (m) => { confirms.push(String(m)); return Promise.resolve(answer); };
  let created = null, removed = null, refresh = 0, done = 0, undoObj = null;
  window.SETVIEW = { keyOf: (b) => b.key, refreshAll: () => { refresh++; } };
  window.LIBSET = {
    create: (name, keys) => { created = { name, keys }; return { id: 's1', name, keys }; },
    remove: (id) => { removed = id; return true; }
  };
  window.MHUNDO = { push: (o) => { undoObj = o; } };
  const group = {
    name: '星之旅',
    members: [{ rec: { book: { key: 'f:a' } } }, { rec: { book: { key: 'f:b' } } }]
  };

  const set = await LH._.createSetFromSuggestion(group, () => { done++; });
  assert.equal(set.id, 's1');
  assert.equal(confirms.length, 1);
  assert.equal(JSON.stringify(created), JSON.stringify({ name: '星之旅', keys: ['f:a', 'f:b'] }));
  assert.equal(refresh, 1);
  assert.equal(done, 1);
  assert.ok(undoObj && /已组成合集/.test(undoObj.msg));
  undoObj.undo();
  assert.equal(removed, 's1');
  assert.equal(refresh, 2);
  assert.equal(done, 2);

  created = null; undoObj = null; answer = false;
  const cancelled = await LH._.createSetFromSuggestion(group);
  assert.equal(cancelled, null);
  assert.equal(created, null);
  assert.equal(undoObj, null);

  answer = true;
  window.LIBSET.create = () => null;
  const failed = await LH._.createSetFromSuggestion(group);
  assert.equal(failed, null);
  assert.ok(toasts.some((t) => /组成合集失败/.test(t)));
});

test('动作：重生成封面确认后调用现有封面接口，失败如实提示，取消不加载', async () => {
  const { window, LH } = lhTestLoad();
  const toasts = [], confirms = [];
  window.toast = (m) => toasts.push(String(m));
  let answer = true;
  window.appConfirm = (m) => { confirms.push(String(m)); return Promise.resolve(answer); };
  window.libCoverUrl = (b) => '/api/thumb/' + b.id + '?w=300&fit=cover';
  const made = [];
  window.Image = function () {
    const self = this;
    made.push(self);
    Object.defineProperty(self, 'src', {
      set(v) {
        self._src = v;
        setTimeout(() => {
          if (String(v).indexOf('bad') >= 0) { if (self.onerror) self.onerror(); }
          else if (self.onload) self.onload();
        }, 0);
      }
    });
  };

  const r = await LH._.runCoverRegen([{ id: 1, title: '书' }]);
  assert.equal(r.ok, 1);
  assert.equal(r.failed.length, 0);
  assert.equal(made.length, 1);
  assert.ok(made[0]._src.indexOf('/api/thumb/1?w=300&fit=cover&_r=') === 0);
  assert.ok(toasts.some((t) => /已重生成 1 本书的封面/.test(t)));

  answer = false;
  await LH._.runCoverRegen([{ id: 1, title: '书' }]);
  assert.equal(made.length, 1);

  answer = true;
  window.libCoverUrl = () => '';
  const bad = await LH._.runCoverRegen([{ id: 1, title: '坏封面' }]);
  assert.equal(bad.ok, 0);
  assert.equal(bad.failed.length, 1);
  assert.ok(toasts.some((t) => /封面重生成：成功 0 本，失败 1 本/.test(t)));
});

test('动作：补生成阅读页确认后 POST /api/library/gen_missing，失败提示', async () => {
  const { window, LH } = lhTestLoad();
  const toasts = [], confirms = [], posts = [];
  window.toast = (m) => toasts.push(String(m));
  let answer = true;
  window.appConfirm = (m) => { confirms.push(String(m)); return Promise.resolve(answer); };
  window.post = (p, b) => { posts.push([p, b]); return Promise.resolve({ books: 1 }); };
  let watched = 0, done = 0;
  window.watchGen = () => { watched++; };

  const r = await LH._.runGenMissingPages([{ path: 'F:/lib/a', title: 'A' }], () => { done++; });
  assert.equal(r.ok, true);
  assert.equal(confirms.length, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], '/api/library/gen_missing');
  assert.equal(JSON.stringify(posts[0][1]), JSON.stringify({ folders: ['F:/lib/a'] }));
  assert.equal(watched, 1);
  assert.equal(done, 1);
  assert.ok(toasts.some((t) => /已开始为 1 本书生成阅读页/.test(t)));

  answer = false;
  await LH._.runGenMissingPages([{ path: 'F:/lib/a' }]);
  assert.equal(posts.length, 1);

  answer = true;
  window.post = () => Promise.reject(new Error('boom'));
  const bad = await LH._.runGenMissingPages([{ path: 'F:/lib/b' }]);
  assert.equal(bad.ok, false);
  assert.ok(toasts.some((t) => /补生成阅读页失败：boom/.test(t)));
});

test('动作：改分类复用现有弹窗，缺失时提示失败；动画补缺集需确认且缺接口仅提示', async () => {
  const { window, LH } = lhTestLoad();
  const toasts = [];
  window.toast = (m) => toasts.push(String(m));
  let answer = true;
  window.appConfirm = () => Promise.resolve(answer);
  let recat = null;
  window.mhRecategorize = (books) => { recat = books; return Promise.resolve(); };
  const ok = await LH._.runRecategorize([{ title: 'A' }]);
  assert.equal(ok, true);
  assert.equal(recat.length, 1);
  delete window.mhRecategorize;
  const bad = await LH._.runRecategorize([{ title: 'A' }]);
  assert.equal(bad, false);
  assert.ok(toasts.some((t) => /改分类失败/.test(t)));

  let filled = null;
  window.MHANIME = { checkAndFill: (s) => { filled = s; } };
  const okFill = await LH._.fillAnimeMissing({ title: '番', series: { name: '番' } });
  assert.equal(okFill, true);
  assert.equal(filled.name, '番');

  filled = null; answer = false;
  await LH._.fillAnimeMissing({ title: '番', series: { name: '番' } });
  assert.equal(filled, null);

  answer = true;
  window.MHANIME = {};
  await LH._.fillAnimeMissing({ title: '番', series: { name: '番' } });
  assert.ok(toasts.some((t) => /仅提示/.test(t)));
});

test('空态文案：未获取动画数据 / 动画库为空 / 无问题', () => {
  const { LH } = lhTestLoad();
  assert.match(LH._.animeEmptyCopy({ hasData: false }).title, /未获取动画库数据/);
  assert.match(LH._.animeEmptyCopy({ hasData: true, total: 0, issues: [] }).title, /动画库暂无条目/);
  assert.match(LH._.animeEmptyCopy({ hasData: true, total: 3, issues: [] }).title, /未发现明显问题/);
});
