import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_PATH = path.join(ROOT, 'desktop', 'online_seed', 'onsrc_sites.json');
const SHIM_DIR = path.join(ROOT, 'webapp', 'web-shim');
const seedJson = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));

function loadWebOnsrc({ injected = undefined, mockRequest = async () => ({ ok: false, text: '' }) } = {}) {
  const ctx = {
    console,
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
    URLSearchParams,
    MHWEB: {
      onlineBridge: { request: mockRequest },
      playerSurface: { open: async () => ({ ok: true }) },
      idb: { get: async () => null, set: async () => {} },
    },
  };
  if (injected !== undefined) ctx.__MH_ONSRC_SITES = injected;
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of ['online-search.js', 'online-onsrc.js', 'online-detail.js', 'online-anime.js']) {
    const code = fs.readFileSync(path.join(SHIM_DIR, file), 'utf8');
    vm.runInContext(code, ctx, { filename: file });
  }
  return {
    ctx,
    OA: ctx.MHWEB.onlineAnime,
    onsrcMod: ctx.MHONLINE_ONSRC({
      ONSRC_SITES: (injected || seedJson).sites,
      DEFAULT_ONSRC_SOURCE: (injected || seedJson).default_source,
      MHWEB: ctx.MHWEB,
      lruSet: (m, k, v) => m.set(k, v),
    }),
  };
}

function assertMatchesSeed(got) {
  const expectedSites = [...seedJson.sites].sort((a, b) => a.order - b.order);
  assert.equal(got.ok, true);
  assert.equal(got.default, seedJson.default_source);
  assert.equal(got.default, 'girigiri');
  assert.deepEqual(Array.from(got.ranked), expectedSites.map((s) => s.id));
  assert.equal(got.sources.length, expectedSites.length);
  for (let i = 0; i < expectedSites.length; i += 1) {
    const e = expectedSites[i];
    const g = got.sources[i];
    assert.equal(g.id, e.id);
    assert.equal(g.label, e.label);
    assert.equal(g.icon, e.icon);
    assert.equal(g.tier, e.tier);
    assert.equal(g.order, e.order);
    assert.equal(g.base, e.base);
    assert.equal(g.api, e.api);
  }
}

test('injected onsrc_sites.json matches Web registry order/default/metadata', () => {
  const { OA } = loadWebOnsrc({ injected: seedJson });
  assertMatchesSeed(OA.getOnsrcSources({}));
});

test('inline fallback in online-anime.js stays in exact parity with onsrc_sites.json', () => {
  const { OA } = loadWebOnsrc();
  assertMatchesSeed(OA.getOnsrcSources({}));
});

test('custom injected __MH_ONSRC_SITES drives default, order, and vip_lines without hardcoding', async () => {
  const custom = {
    default_source: 'age',
    sites: [
      { id: 'age', label: 'AGE-Custom', icon: '/x/age.ico', tier: 0, order: 0, base: 'https://age.example', api: '', vip_lines: ['customvip'] },
      { id: 'girigiri', label: 'GG-Custom', icon: '/x/gg.png', tier: 1, order: 1, base: 'https://gg.example', api: 'https://api.gg.example', vip_lines: [] },
    ],
  };
  const ageDetailHtml = [
    '<title>Test - AGE动漫</title>',
    '<a data-bs-target="#playlist-source-customvip" data-bs-toggle="tab" href="#">VIP线</a>',
    '<a data-bs-target="#playlist-source-ffm3u8" data-bs-toggle="tab" href="#">非凡</a>',
    '<div id="playlist-source-customvip"><a href="/play/1/1/1">第01集</a></div>',
    '<div id="playlist-source-ffm3u8"><a href="/play/1/2/1">第01集</a></div>',
  ].join('');
  const { OA } = loadWebOnsrc({
    injected: custom,
    mockRequest: async ({ url }) => ({ ok: true, text: url.includes('/detail/1') ? ageDetailHtml : '' }),
  });
  const srcs = OA.getOnsrcSources({});
  assert.equal(srcs.default, 'age');
  assert.equal(srcs.current, 'age');
  assert.deepEqual(Array.from(srcs.ranked), ['age', 'girigiri']);
  const det = await OA.onsrcDetail('1', '');
  assert.equal(det.source, 'age');
  assert.equal(det.lines.find((l) => l.key === 'customvip').vip, true);
  assert.equal(det.lines.find((l) => l.key === 'ffm3u8').vip, false);
});

// Fixtures below mirror desktop/crates/server/src/onsrc_sites/part_c.rs.
const AGE_SEARCH = `<div class="card cata_video_item py-4">
<div class="d-flex"><div class="video_cover"><div class="video_cover_wrapper">
<a href="http://www.agedm.io/detail/20260029" class="d-block" title="葬送的芙莉莲 第二季"><img class="video_thumbs lazyload" src="https://p1.bdxiguaimg.com/origin/137860000e3053288f11f" data-original="https://gimg4.baidu.com/gimg/app=2001&amp;n=0&amp;fmt=jpeg&amp;src=https%3A%2F%2Fcdn.aqdstatic.com%3A966%2Fage%2Fcovers%2F20260029.jpg" alt="葬送的芙莉莲 第二季"></a>
<span class="video_play_status rounded text-truncate">第10集(完结)</span>
</div></div>
<div class="card-body">
<h5 class="card-title"><a href="http://www.agedm.io/detail/20260029">葬送的芙莉莲 第二季</a></h5>
<div class="video_detail_info"><span>动画种类：</span>TV</div><div class="video_detail_info"><span>首播时间：</span>2026-01-16</div>
<div class="video_detail_info"><span>简介：</span>勇者一行击败魔王之后的故事。</div>
</div></div></div>`;

const AGE_DETAIL = `<title>葬送的芙莉莲 第二季 - AGE动漫</title>
<a data-bs-target="#playlist-source-xigua" data-bs-toggle="tab" href="#">&nbsp;</a>
<a data-bs-target="#playlist-source-ffm3u8" data-bs-toggle="tab" href="#">非凡</a>
<a data-bs-target="#playlist-source-bfzym3u8" data-bs-toggle="tab" href="#">暴风</a>
<div class="tab-pane" id="playlist-source-xigua">
<ul class="video_detail_episode"><li><a href="/play/20260029/1/1" class="x">第01集</a></li><li><a href="/play/20260029/1/2" class="x">第02集</a></li></ul></div>
<div class="tab-pane" id="playlist-source-ffm3u8">
<ul class="video_detail_episode"><li><a href="/play/20260029/2/1" class="x">第01集</a></li><li><a href="/play/20260029/2/2" class="x">第02集</a></li><li><a href="/play/20260029/2/3" class="x">第03集</a></li></ul></div>
<div class="tab-pane" id="playlist-source-bfzym3u8">
<ul class="video_detail_episode"><li><a href="/play/20260029/3/1" class="x">第1集</a></li></ul></div>`;

test('shared fixtures: AGE search & detail match Rust parser expectations', async () => {
  const { OA } = loadWebOnsrc({
    injected: seedJson,
    mockRequest: async ({ url }) => {
      if (url.includes('/search?query=')) return { ok: true, text: AGE_SEARCH };
      if (url.includes('/detail/20260029')) return { ok: true, text: AGE_DETAIL };
      return { ok: false, text: '' };
    },
  });
  const sr = await OA.onsrcSearch('葬送的芙莉莲', 'age', {});
  assert.equal(sr.ok, true);
  assert.equal(sr.items.length, 1);
  assert.equal(sr.items[0].sid, '20260029');
  assert.equal(sr.items[0].title, '葬送的芙莉莲 第二季');
  assert.equal(sr.items[0].eps, 10);
  assert.ok(sr.items[0].cover.startsWith('https://gimg4.baidu.com/'));
  assert.equal(sr.items[0].cover.includes('&amp;'), false);

  const det = await OA.onsrcDetail('20260029', 'age');
  assert.equal(det.title, '葬送的芙莉莲 第二季');
  assert.equal(det.lines.length, 3);
  const ff = det.lines.find((l) => l.key === 'ffm3u8');
  assert.equal(ff.label, '非凡');
  assert.equal(ff.line, 2);
  assert.equal(ff.count, 3);
  assert.equal(ff.eps[0].no, 1);
  assert.equal(ff.eps[0].label, '第01集');
  assert.equal(ff.vip, false);
  const xg = det.lines.find((l) => l.key === 'xigua');
  assert.equal(xg.vip, true);
  assert.equal(xg.label, 'xigua');
  assert.equal(xg.line, 1);
});

test('shared fixtures: Anime7 double-decode & player_aaaa match Rust parser expectations', () => {
  const { onsrcMod } = loadWebOnsrc({ injected: seedJson });
  const vip = 'JTY4JTc0JTc0JTcwJTczJTNBJTJGJTJGJTc2JTY5JTcwJTJFJTY0JTc5JTc0JTc0JTJEJTYzJTY5JTZFJTY1JTZEJTYxJTJFJTYzJTZGJTZEJTJGJTMyJTMw';
  assert.equal(onsrcMod.decodeA7PlayUrl(vip), '');
  assert.equal(
    onsrcMod.decodeA7PlayUrl('JTY4JTc0JTc0JTcwJTczJTNBJTJGJTJGJTc4JTJGJTYxJTJFJTZEJTMzJTc1JTM4'),
    'https://x/a.m3u8',
  );
  assert.equal(
    onsrcMod.decodeA7PlayUrl('JTY4JTc0JTc0JTcwJTczJTNBJTJGJTJGJTc4JTJGJTYxJTJFJTZEJTcwJTM0JTNGJTZCJTNEJTMx'),
    'https://x/a.mp4?k=1',
  );
  assert.equal(onsrcMod.decodeA7PlayUrl('https://x/a.m3u8'), 'https://x/a.m3u8');
  assert.equal(onsrcMod.decodeA7PlayUrl('https://x/a.mp4?tok=1'), 'https://x/a.mp4?tok=1');
  assert.equal(onsrcMod.decodeA7PlayUrl('https://vip.dytt-cinema.com/20'), '');
  assert.equal(onsrcMod.decodeA7PlayUrl('https://x/a.mp4.html'), '');
  assert.equal(onsrcMod.decodeA7PlayUrl('!!!not-base64!!!'), '');
  assert.equal(onsrcMod.decodeA7PlayUrl(''), '');
  assert.equal(onsrcMod.decodeA7PlayUrl('aGVsbG8='), '');

  assert.equal(
    onsrcMod.parsePlayerAaaaUrl(`<script>var player_aaaa={"flag":"play","encrypt":2,"url":"${vip}","url_next":"x"}</script>`),
    '',
  );
  assert.equal(
    onsrcMod.parsePlayerAaaaUrl('<script>player_aaaa={"flag":"play","encrypt":0,"url":"https://cdn/x/index.m3u8"}</script>'),
    'https://cdn/x/index.m3u8',
  );
  assert.equal(onsrcMod.parsePlayerAaaaUrl('<p>挂了</p>'), '');
  assert.equal(onsrcMod.parsePlayerAaaaUrl('<script>player_aaaa={"a":1}</script>'), '');
});

test('shared fixtures: GiriGiri, AkiAnime, and MX detail/play match Rust parser expectations', async () => {
  const ggDetail = JSON.stringify({
    info: {
      vod_name: '葬送的芙莉莲 第二季',
      vod_play_from: 'chs$$$cht',
      vod_play_url: '01$https://ana/a1.mp4#02$https://ana/a2.mp4$$$01$https://ana/b1.mp4',
    },
  });
  const akiDetail = '<h3 class="slide-info-title hide">葬送的芙莉莲</h3><li><a href="/bgmplay/dPDDDE-1-1.html">01</a></li><li><a href="/bgmplay/dPDDDE-1-2.html">02</a></li><li><a href="/bgmplay/dPDDDE-5-1.html">01</a></li>';
  const mxDetail = '<h1>葬送的芙莉莲第二季</h1><a href="/play/18338-1-1/">01</a><a href="/play/18338-1-2/">02</a><a href="/play/18338-2-1/">01</a>';
  const mxPlayEscaped = '<script>var player_aaaa={"url":"https:\\/\\/svip.yzzy33-play.vip\\/20260116\\/4703_ac4395ad\\/index.m3u8?a=1&amp;b=2"};</script>';

  const { OA } = loadWebOnsrc({
    injected: seedJson,
    mockRequest: async ({ url }) => {
      if (url.includes('get_detail?vod_id=26879')) return { ok: true, text: ggDetail };
      if (url.includes('/bgmdetail/dPDDDE.html')) return { ok: true, text: akiDetail };
      if (url.includes('/detail/18338/')) return { ok: true, text: mxDetail };
      if (url.includes('/play/18338-1-1/')) return { ok: true, text: mxPlayEscaped };
      return { ok: false, text: '' };
    },
  });

  const gd = await OA.onsrcDetail('26879', 'girigiri');
  assert.equal(gd.title, '葬送的芙莉莲 第二季');
  assert.equal(gd.lines.length, 2);
  assert.equal(gd.lines[0].label, '简中');
  assert.equal(gd.lines[0].eps[1].no, 2);
  const gp = await OA.onsrcPlay('26879', 2, 1, 'girigiri');
  assert.equal(gp.url, 'https://ana/b1.mp4');

  const ad = await OA.onsrcDetail('dPDDDE', 'akianime');
  assert.equal(ad.title, '葬送的芙莉莲');
  assert.equal(ad.lines.length, 2);
  assert.equal(ad.lines[0].line, 1);
  assert.equal(ad.lines[0].eps.length, 2);
  assert.equal(ad.lines[1].line, 5);

  const md = await OA.onsrcDetail('18338', 'mxdm');
  assert.equal(md.lines.length, 2);
  assert.equal(md.lines[0].eps[1].no, 2);
  const mp = await OA.onsrcPlay('18338', 1, 1, 'mxdm');
  assert.equal(mp.url, 'https://svip.yzzy33-play.vip/20260116/4703_ac4395ad/index.m3u8?a=1&b=2');
});

test('Rust part_a.rs and build_web.ps1 reference desktop/online_seed/onsrc_sites.json', () => {
  const partA = fs.readFileSync(path.join(ROOT, 'desktop', 'crates', 'server', 'src', 'onsrc_sites', 'part_a.rs'), 'utf8');
  assert.ok(partA.includes('include_str!("../../../../online_seed/onsrc_sites.json")'));
  const m = partA.match(/pub const DEFAULT_SOURCE: &str = "([^"]+)";/);
  assert.ok(m, 'DEFAULT_SOURCE const missing');
  assert.equal(m[1], seedJson.default_source);

  const buildPs1 = fs.readFileSync(path.join(ROOT, 'tools', 'build_web.ps1'), 'utf8');
  assert.ok(buildPs1.includes('onsrc_sites.json'));
  assert.ok(buildPs1.includes('window.__MH_ONSRC_SITES'));
});
