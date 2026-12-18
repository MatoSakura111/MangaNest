// 构建时预烤弹幕静态文件（只读公开接口，构建时抓一次、运行时纯静态）：
//   1) B站 PGC 番剧（本机直连，Cloudflare 会被 412）
//   2) 巴哈姆特 gamer（经本机代理）
//   3) 弹弹play 公开镜像 api.danmaku.weeblify.app（按标题搜番 → 剧集 → 合并弹幕池，最丰富）
//   4) Animeko 公益弹幕服务器（按 Bangumi 条目 id 直取，补冷门/港澳台没有的番）
// 产出 <outDir>/index.json + <outDir>/<bgmId>.json，供网页版静态直取、桌面端本地兜底/加速。
// 缓存目录 webapp/.prebake-cache/danmaku 复用已抓取的单番文件，避免每次构建重抓。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = process.argv[2] || path.join(ROOT, 'webapp', 'dist', 'prebaked', 'danmaku');
const PREBAKED_DIR = path.dirname(OUT_DIR);
const CACHE_DIR = path.join(ROOT, 'webapp', '.prebake-cache');
const DM_CACHE = path.join(CACHE_DIR, 'danmaku');
const BGM_DATA_CACHE = path.join(CACHE_DIR, 'bangumi-data.json');
const MAX_SHOWS = Number(process.env.MH_DM_SHOWS || 140);
const MAX_EPS = Number(process.env.MH_DM_EPS || 16);
const MAX_ITEMS = Number(process.env.MH_DM_ITEMS || 1500);
/* 分源池每集上限：四家各存一份会成倍放大体积，700 条足够观感，总包体积可控。 */
const POOL_MAX_ITEMS = Number(process.env.MH_DM_POOL_ITEMS || 700);
const CONCURRENCY = Number(process.env.MH_DM_CONCURRENCY || 6);
const PROXY = process.env.MH_LOCAL_PROXY || 'http://127.0.0.1:7890';
const REFRESH = process.env.MH_DM_REFRESH === '1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

function curlRaw(url, { proxy = false, referer = '', timeout = 25, ua = UA } = {}) {
  return new Promise((resolve) => {
    const args = ['-s', '-m', String(timeout), '--compressed', '-H', 'User-Agent: ' + ua];
    if (referer) args.push('-H', 'Referer: ' + referer);
    if (proxy) args.push('-x', PROXY);
    args.push(url);
    execFile('curl', args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve('');
      resolve(stdout.toString('utf8'));
    });
  });
}
async function curlJson(url, opts) {
  const txt = await curlRaw(url, opts);
  if (!txt) return null;
  try { return JSON.parse(txt); } catch (e) { return null; }
}
/* 新源（弹弹play 镜像 / Animeko）走 Node 自带 fetch（继承环境代理），超时即放弃不阻塞整轮。 */
async function httpJson(url, { timeout = 20000, headers = {} } = {}) {
  try {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e) { } }, timeout) : 0;
    const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: ctrl ? ctrl.signal : undefined });
    if (timer) clearTimeout(timer);
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
}
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let idx = 0;
  async function worker() {
    while (idx < list.length) {
      const i = idx++;
      try { out[i] = await fn(list[i], i); } catch (e) { out[i] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[\s!！?？:：·\-～~,，.。「」《》【】()（）]/g, '');
}
function stripSeason(s) {
  return String(s || '').replace(/\s*(?:第\s*[一二三四五六七八九十\d]+\s*[季期部]|season\s*\d+|\(第\d+期\)|第\d+クール|[ⅡⅢ]).*$/i, '').trim();
}
function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n) || 32))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16) || 32))
    .replace(/&amp;/g, '&');
}
function sortDedupe(items) {
  items.sort((a, b) => a[0] - b[0]);
  const out = [];
  const seen = new Map();
  for (const it of items) {
    const key = it[3].toLowerCase().replace(/\s+/g, '');
    const prev = seen.get(key);
    if (prev !== undefined && it[0] - prev < 2.2) continue;
    seen.set(key, it[0]);
    out.push(it);
  }
  return out;
}
function evenSample(items, max) {
  if (items.length <= max) return items;
  const out = [];
  const step = items.length / max;
  for (let i = 0; i < max; i += 1) out.push(items[Math.floor(i * step)]);
  return out;
}
function parseBiliXml(xml) {
  const out = [];
  const re = /<d\s+[^>]*p="([^"]+)"[^>]*>([\s\S]*?)<\/d>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const parts = m[1].split(',');
    const t = parseFloat(parts[0]);
    const rawMode = parseInt(parts[1], 10) || 1;
    const color = parseInt(parts[3], 10);
    const body = decodeXmlEntities(m[2]).replace(/[\r\n]+/g, ' ').trim();
    if (!isFinite(t) || t < 0 || !body) continue;
    out.push([Math.round(t * 100) / 100, (rawMode === 4 || rawMode === 5) ? rawMode : 1, isFinite(color) ? color : 0xffffff, body]);
  }
  return sortDedupe(out);
}
function parseBahaJson(doc) {
  const arr = (doc && doc.data && doc.data.danmu) || [];
  const out = [];
  for (const d of arr) {
    if (!d || !d.text) continue;
    const t = (Number(d.time) || 0) / 10;
    const pos = Number(d.position) || 0;
    const mode = pos === 1 ? 5 : (pos === 2 ? 4 : 1);
    const color = /^#?[0-9a-fA-F]{6}$/.test(String(d.color || '')) ? parseInt(String(d.color).replace('#', ''), 16) : 0xffffff;
    const text = String(d.text).replace(/[\r\n]+/g, ' ').trim();
    if (!isFinite(t) || t < 0 || !text) continue;
    out.push([Math.round(t * 100) / 100, mode, color, text]);
  }
  return sortDedupe(out);
}
function pickMainEpisodes(episodes) {
  const list = (episodes || []).filter((e) => {
    const badge = String(e.badge || '');
    const longT = String(e.long_title || '');
    const title = String(e.title || '');
    return !/预告|預告|PV/i.test(badge) && !/预告|預告/i.test(longT) && !/预告|預告/i.test(title);
  });
  return list.length ? list : (episodes || []);
}

async function loadBangumiData() {
  ensureDir(CACHE_DIR);
  if (fs.existsSync(BGM_DATA_CACHE) && fs.statSync(BGM_DATA_CACHE).size > 100000) {
    try { return JSON.parse(fs.readFileSync(BGM_DATA_CACHE, 'utf8')); } catch (e) { }
  }
  console.log('[prebake_danmaku] fetching bangumi-data…');
  const txt = await curlRaw('https://cdn.jsdelivr.net/npm/bangumi-data@0.3/dist/data.json', { timeout: 60 });
  if (!txt) throw new Error('bangumi-data 下载失败');
  fs.writeFileSync(BGM_DATA_CACHE, txt);
  return JSON.parse(txt);
}

function buildBgmMap(items) {
  const byBgm = new Map();
  for (const it of items) {
    for (const s of (it.sites || [])) {
      if (s && s.site === 'bangumi' && s.id != null) byBgm.set(String(s.id), it);
    }
  }
  return byBgm;
}
function entryIds(entry) {
  const out = { bili: '', biliHk: '', gamer: '' };
  if (!entry) return out;
  for (const s of (entry.sites || [])) {
    if (!s) continue;
    if ((s.site === 'bilibili' || s.site === 'bilibili_hk_mo_tw') && !out.bili) out.bili = String(s.id || '');
    if (s.site === 'bilibili_hk_mo_tw' && !out.biliHk) out.biliHk = String(s.id || '');
    if ((s.site === 'gamer' || s.site === 'gamer_hk') && !out.gamer) out.gamer = String(s.id || '');
  }
  return out;
}
function entryNames(entry, fallback) {
  const names = [];
  const push = (x) => { const s = String(x || '').trim(); if (s && !names.includes(s)) names.push(s); };
  if (entry) {
    push(entry.title);
    for (const x of ((entry.titleTranslate && entry.titleTranslate['zh-Hans']) || [])) push(x);
    for (const x of ((entry.titleTranslate && entry.titleTranslate['zh-Hant']) || [])) push(x);
  }
  for (const x of (fallback || [])) push(x);
  return names;
}

function biliSpecPen(t) {
  let p = 0;
  if (/中配|粤配|粵配|国配/i.test(t)) p -= 45;
  if (/剧场版|劇場版|总集篇|總集篇|ova|oad|特别篇|特別篇|movie/i.test(t)) p -= 40;
  return p;
}
/* bangumi-data 里只有约 1/3 的番挂了 bilibili 站点；缺 id 时用 B站搜索兜底，
   否则「默认弹幕源=B站」的番大部分没有 B站预烤池，只能回退实时联网。 */
async function resolveBiliSid(names) {
  for (const nm of names) {
    if (!nm) continue;
    const txt = await curlRaw('https://api.bilibili.com/x/web-interface/search/type?search_type=media_bangumi&keyword=' + encodeURIComponent(nm), { referer: 'https://www.bilibili.com/', timeout: 15 });
    if (!txt) continue;
    let doc = null;
    try { doc = JSON.parse(txt); } catch (e) { continue; }
    const arr = (doc && doc.data && doc.data.result) || [];
    if (!arr.length) continue;
    const tgt = normKey(nm);
    let best = '', bestSc = -999;
    for (const it of arr.slice(0, 10)) {
      const title = String(it.title || '').replace(/<[^>]+>/g, '');
      const k = normKey(title);
      if (!it.season_id || !k) continue;
      let sc = biliSpecPen(title);
      if (k === tgt) sc += 120;
      else if (k.startsWith(tgt) || tgt.startsWith(k) || k.includes(tgt)) sc += 50;
      if (sc > bestSc) { bestSc = sc; best = String(it.season_id); }
    }
    if (best && bestSc >= 50) return best;
  }
  return '';
}

async function fetchBiliShow(id) {
  if (!id) return null;
  /* B站接口对 Chrome 完整 UA 会返回风控页，用最简单的 UA 才稳定拿 JSON/XML。 */
  const BUA = 'Mozilla/5.0';
  const biliGet = (url) => curlJson(url, { referer: 'https://www.bilibili.com/', ua: BUA });
  let sid = String(id);
  let sv = await biliGet('https://api.bilibili.com/pgc/view/web/season?season_id=' + encodeURIComponent(sid));
  let eps = (sv && sv.result && sv.result.episodes) || [];
  if (!eps.length) {
    /* bangumi-data 的 bilibili 站点 id 是 media_id（不是 season_id），直接查 season 会 404；
       与 Rust season_from_media_id / 网页版 biliSearchSid 一样，先换成真正的 season_id。 */
    let realSid = '';
    const rv = await biliGet('https://api.bilibili.com/pgc/review/user?media_id=' + encodeURIComponent(sid));
    if (rv && rv.result && rv.result.media && rv.result.media.season_id) realSid = String(rv.result.media.season_id);
    if (!realSid) {
      /* 风控时 review/user 会回 HTML：改从媒体页 HTML 里抠 season_id（实测稳定）。 */
      const html = await curlRaw('https://www.bilibili.com/bangumi/media/md' + encodeURIComponent(sid) + '/', { referer: 'https://www.bilibili.com/', ua: UA, timeout: 20 });
      const m = /"season_id"\s*:\s*(\d+)/.exec(html || '');
      if (m) realSid = m[1];
    }
    if (!realSid) return null;
    sid = realSid;
    sv = await biliGet('https://api.bilibili.com/pgc/view/web/season?season_id=' + encodeURIComponent(sid));
    eps = (sv && sv.result && sv.result.episodes) || [];
    if (!eps.length) return null;
  }
  const main = pickMainEpisodes(eps).slice(0, MAX_EPS);
  const rows = await mapLimit(main, CONCURRENCY, async (e, i) => {
    const cid = e.cid;
    if (!cid) return null;
    /* comment.bilibili.com 在部分网络连不上；api 的 list.so 同源且更稳，失败再退回旧域名。 */
    let xml = await curlRaw('https://api.bilibili.com/x/v1/dm/list.so?oid=' + cid, { referer: 'https://www.bilibili.com/', timeout: 20, ua: BUA });
    if (!xml) xml = await curlRaw('https://comment.bilibili.com/' + cid + '.xml', { referer: 'https://www.bilibili.com/', timeout: 20, ua: BUA });
    if (!xml) return null;
    const items = evenSample(parseBiliXml(xml), MAX_ITEMS);
    return items.length ? [String(i + 1), items] : null;
  });
  const map = {};
  for (const r of rows) if (r) map[r[0]] = r[1];
  if (!Object.keys(map).length) return null;
  return { src: 'bili', sid: String(sid), eps: map };
}

async function resolveGamerVideoSn(acgId, keywords) {
  if (acgId) {
    const raw = await curlRaw('https://api.gamer.com.tw/mobile_app/anime/v1/search.php?kw=' + encodeURIComponent(keywords[0] || ''), { proxy: true });
    const doc = raw ? (() => { try { return JSON.parse(raw); } catch (e) { return null; } })() : null;
    const arr = (doc && doc.anime) || [];
    const hit = arr.find((a) => String(a.acg_sn) === String(acgId) && a.video_sn);
    if (hit) return hit.video_sn;
  }
  for (const kw of keywords) {
    if (!kw) continue;
    const doc = await curlJson('https://api.gamer.com.tw/mobile_app/anime/v1/search.php?kw=' + encodeURIComponent(kw), { proxy: true });
    const arr = (doc && doc.anime) || [];
    if (!arr.length) continue;
    if (acgId) {
      const hit = arr.find((a) => String(a.acg_sn) === String(acgId) && a.video_sn);
      if (hit) return hit.video_sn;
    }
    const first = arr.find((a) => a.video_sn);
    if (first) return first.video_sn;
  }
  return 0;
}
async function fetchGamerShow(acgId, keywords) {
  const videoSn = await resolveGamerVideoSn(acgId, keywords);
  if (!videoSn) return null;
  const vdoc = await curlJson('https://api.gamer.com.tw/anime/v1/video.php?videoSn=' + videoSn, { proxy: true });
  const list = (vdoc && vdoc.data && vdoc.data.anime && vdoc.data.anime.episodes && vdoc.data.anime.episodes['0']) || [];
  if (!list.length) return null;
  const main = list.slice(0, MAX_EPS);
  const rows = await mapLimit(main, CONCURRENCY, async (e, i) => {
    const sn = (e && e.videoSn) || (i === 0 ? videoSn : 0);
    if (!sn) return null;
    const doc = await curlJson('https://api.gamer.com.tw/anime/v1/danmu.php?videoSn=' + sn + '&geo=TW,HK', { proxy: true });
    const items = evenSample(parseBahaJson(doc), MAX_ITEMS);
    if (!items.length) return null;
    /* 前端按本季相对集号请求（第 1 集 = 1）；巴哈的 episode 是系列绝对集号（第二季从 29 起），
       这里统一按列表顺序归一成 1..N，与 B 站分支一致。 */
    return [String(i + 1), items];
  });
  const map = {};
  for (const r of rows) if (r) map[r[0]] = r[1];
  if (!Object.keys(map).length) return null;
  return { src: 'gamer', sid: String(acgId || videoSn), eps: map };
}

/* ---- 弹弹play 公开镜像（danmaku-anywhere）：按标题搜 → 详情剧集 → 合并弹幕池 ---- */
const DANDAN_MIRROR = 'https://api.danmaku.weeblify.app/ddp/v1?path=';
function dandanUrl(path) { return DANDAN_MIRROR + encodeURIComponent(path); }
function parsePComment(p, m) {
  const parts = String(p || '').split(',');
  const t = parseFloat(parts[0]);
  const mode = parseInt(parts[1], 10) || 1;
  const color = parseInt(parts[2], 10);
  const text = String(m || '').replace(/[\r\n]+/g, ' ').trim();
  if (!isFinite(t) || t < 0 || !text) return null;
  return [Math.round(t * 100) / 100, (mode === 4 || mode === 5) ? mode : 1, isFinite(color) ? color : 0xffffff, text];
}
async function fetchDandanShow(names) {
  let anime = null;
  for (const nm of names) {
    if (!nm) continue;
    const doc = await httpJson(dandanUrl('/v2/search/anime?keyword=' + encodeURIComponent(nm)), { timeout: 15000 });
    const arr = (doc && doc.animes) || [];
    if (!arr.length) continue;
    const target = normKey(nm);
    anime = arr.find((a) => normKey(a.animeTitle) === target)
      || arr.find((a) => {
        const k = normKey(a.animeTitle);
        return k && target && (k.startsWith(target) || target.startsWith(k));
      })
      || arr[0];
    if (anime) break;
  }
  if (!anime) return null;
  const detail = await httpJson(dandanUrl('/v2/bangumi/' + anime.animeId), { timeout: 15000 });
  const eps = (detail && detail.bangumi && detail.bangumi.episodes) || [];
  const main = eps.filter((e) => !/PV|预告|預告/i.test(String(e.episodeTitle || ''))).slice(0, MAX_EPS);
  if (!main.length) return null;
  const rows = await mapLimit(main, 3, async (e, i) => {
    const doc = await httpJson(dandanUrl('/v2/comment/' + e.episodeId + '?from=0&withRelated=true&chConvert=0'), { timeout: 20000 });
    const list = (doc && doc.comments) || [];
    const items = [];
    for (const c of list) {
      const row = parsePComment(c && c.p, c && c.m);
      if (row) items.push(row);
    }
    const out = evenSample(sortDedupe(items), MAX_ITEMS);
    return out.length ? [String(i + 1), out] : null;
  });
  const map = {};
  for (const r of rows) if (r) map[r[0]] = r[1];
  if (!Object.keys(map).length) return null;
  return { src: 'dandan', sid: String(anime.animeId), eps: map };
}

/* ---- Animeko 公益弹幕服务器：Bangumi 条目 id 直取（V2 详情 + V1 弹幕） ---- */
const ANIMEKO_HOSTS = [
  'https://danmaku-cn.myani.org',
  'https://api.animeko.org',
  'https://danmaku-global.myani.org',
  'https://s1.animeko.openani.org',
];
async function fetchAnimekoShow(bgmId) {
  if (!bgmId) return null;
  let host = '', subj = null;
  for (const h of ANIMEKO_HOSTS) {
    const doc = await httpJson(h + '/v2/subjects/' + encodeURIComponent(bgmId), { timeout: 12000 });
    if (doc && doc.id) { host = h; subj = doc; break; }
  }
  if (!subj) return null;
  const eps = (subj.episodes || []).filter((e) => !e.type || e.type === 'MAIN').slice(0, MAX_EPS);
  if (!eps.length) return null;
  const locMap = { NORMAL: 1, TOP: 5, BOTTOM: 4 };
  const rows = await mapLimit(eps, 4, async (e, i) => {
    const doc = await httpJson(host + '/v1/danmaku/' + encodeURIComponent(e.episodeId), { timeout: 12000 });
    const list = (doc && doc.danmakuList) || [];
    const items = [];
    for (const it of list) {
      const info = it && it.danmakuInfo;
      if (!info || !info.text) continue;
      const t = Number(info.playTime) / 1000;
      const color = Number(info.color) === -1 ? 0xffffff : (Number(info.color) || 0xffffff);
      const text = String(info.text).replace(/[\r\n]+/g, ' ').trim();
      if (!isFinite(t) || t < 0 || !text) continue;
      items.push([Math.round(t * 100) / 100, locMap[info.location] || 1, color, text]);
    }
    const out = evenSample(sortDedupe(items), MAX_ITEMS);
    return out.length ? [String(i + 1), out] : null;
  });
  const map = {};
  for (const r of rows) if (r) map[r[0]] = r[1];
  if (!Object.keys(map).length) return null;
  return { src: 'animeko', sid: String(bgmId), eps: map };
}

async function main() {
  ensureDir(OUT_DIR);
  ensureDir(DM_CACHE);
  let season = null, shelf = null;
  try { season = JSON.parse(fs.readFileSync(path.join(PREBAKED_DIR, 'bgm-season.json'), 'utf8')); } catch (e) { }
  try { shelf = JSON.parse(fs.readFileSync(path.join(PREBAKED_DIR, 'bgm-shelf.json'), 'utf8')); } catch (e) { }
  if (!season && !shelf) {
    console.warn('[prebake_danmaku] 没有 bgm-season/bgm-shelf，跳过');
    return;
  }
  const ordered = [];
  const seen = new Set();
  const add = (it) => {
    if (!it || it.id == null || seen.has(it.id)) return;
    seen.add(it.id);
    ordered.push(it);
  };
  if (shelf && shelf.groups) {
    for (const key of ['recommend', 'top', 'classic']) {
      for (const it of ((shelf.groups[key] && shelf.groups[key].items) || [])) add(it);
    }
  }
  if (season && Array.isArray(season.days)) {
    for (const d of season.days) for (const it of (d.items || [])) add(it);
  }

  const bgmDoc = await loadBangumiData();
  const byBgm = buildBgmMap((bgmDoc && bgmDoc.items) || []);

  const indexShows = {};
  const aliasToFile = {};
  let bakedShows = 0;
  let skipped = 0;
  /* 先筛出真正能烤的番（按榜单/季度顺序取前 MAX_SHOWS 个），再并发烤：
     以前逐部串行，140 部要跑几十分钟；单部内部各源已经并发，部与部之间也并发后快数倍。
     结果仍按原顺序回填索引，保证 index/alias 顺序确定。 */
  const candidates = [];
  for (const it of ordered) {
    const entry = byBgm.get(String(it.id));
    if (!entry) { skipped += 1; continue; }
    if (candidates.length >= MAX_SHOWS) break;
    candidates.push({ it, entry });
  }
  const SHOW_CONCURRENCY = Number(process.env.MH_DM_SHOW_CONCURRENCY || 4);
  const baked = await mapLimit(candidates, SHOW_CONCURRENCY, async ({ it, entry }) => {
    const ids = entryIds(entry);
    const names = entryNames(entry, [it.name, it.jp]);
    const file = String(it.id) + '.json';
    const cacheFile = path.join(DM_CACHE, file);
    let show = null;
    if (!REFRESH && fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 50) {
      try { show = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (e) { show = null; }
      /* 旧缓存（v<=2）只有合并池：用户单独选某家源时会被判成来源不符而跳过预烤，
         必须重抓一次把分源池（pools）补齐。 */
      if (show && (Number(show.v) < 3 || !show.pools || typeof show.pools !== 'object')) show = null;
    }
    if (show && show.pools) {
      /* 归一化旧 v3 缓存：去掉与分源池重复的合并 eps，并把每集裁到 POOL_MAX_ITEMS。 */
      let changed = false;
      if (show.eps) { delete show.eps; changed = true; }
      for (const p of Object.values(show.pools)) {
        if (!p || !p.eps) continue;
        for (const [k, arr] of Object.entries(p.eps)) {
          if (Array.isArray(arr) && arr.length > POOL_MAX_ITEMS) { p.eps[k] = evenSample(arr, POOL_MAX_ITEMS); changed = true; }
        }
      }
      /* 补 B站分源池：早期 v3 烘焙把 media_id 当 season_id 用，bili 池全空。 */
      if (!show.pools.bili && ids.bili) {
        const bs = await fetchBiliShow(ids.bili);
        if (bs && Object.keys(bs.eps).length) {
          const capped = {};
          for (const [k, arr] of Object.entries(bs.eps)) capped[k] = Array.isArray(arr) ? evenSample(arr, POOL_MAX_ITEMS) : arr;
          show.pools.bili = { sid: String(bs.sid || ''), eps: capped };
          changed = true;
          console.log(`[prebake_danmaku] bili-pool ${it.id} ${show.title} eps=${Object.keys(capped).length}`);
        }
      }
      if (changed) fs.writeFileSync(cacheFile, JSON.stringify(show));
    }
    if (!show) {
      const biliSid = ids.bili || (process.env.MH_DM_BILI_SEARCH === '1' ? await resolveBiliSid(names) : '');
      const jobs = [
        fetchDandanShow(names),
        fetchAnimekoShow(String(it.id)),
      ];
      if (biliSid) jobs.push(fetchBiliShow(biliSid));
      if (ids.gamer) jobs.push(fetchGamerShow(ids.gamer, names));
      const res = (await Promise.all(jobs)).filter(Boolean);
      if (!res.length) return null;
      /* 优先级：弹弹play（多平台聚合，条数最多）→ B站 PGC → 巴哈 → Animeko。 */
      const order = ['dandan', 'bili', 'gamer', 'animeko'];
      const found = order.map((k) => res.find((x) => x.src === k)).filter(Boolean);
      const pick = found[0];
      /* 分源池：每个源各存一份自己的分集弹幕（每集裁剪到 POOL_MAX_ITEMS），
         桌面端/网页版按默认弹幕源偏好直接取，不必因为「预烤来源 ≠ 偏好」回退实时联网。
         v3 不再另存合并 eps（与 dandan 池重复，白占近一倍体积），auto 由读取端按优先级取池。 */
      const pools = {};
      for (const src of found) {
        const capped = {};
        for (const [k, arr] of Object.entries(src.eps)) capped[k] = Array.isArray(arr) ? evenSample(arr, POOL_MAX_ITEMS) : arr;
        pools[src.src] = { sid: String(src.sid || ''), eps: capped };
      }
      show = { v: 3, title: it.name || (entry.title || ''), sid: pick.sid, src: pick.src, pools };
      const bytes = JSON.stringify(show);
      fs.writeFileSync(cacheFile, bytes);
      const epSet = new Set();
      for (const p of Object.values(pools)) for (const k of Object.keys(p.eps)) epSet.add(k);
      console.log(`[prebake_danmaku] baked ${it.id} ${show.title} (${found.map((x) => x.src + ':' + Object.keys(x.eps).length).join('+')}) eps=${epSet.size} size=${(bytes.length / 1024).toFixed(0)}KB`);
    }
    return { it, names, file, show };
  });
  for (const row of baked) {
    if (!row) { skipped += 1; continue; }
    const { it, names, file, show } = row;
    // 写进输出目录（缓存文件直接复制/改写）
    fs.writeFileSync(path.join(OUT_DIR, file), JSON.stringify(show));
    const epSet = new Set();
    if (show.pools) for (const p of Object.values(show.pools)) for (const k of Object.keys((p && p.eps) || {})) epSet.add(k);
    else for (const k of Object.keys(show.eps || {})) epSet.add(k);
    indexShows[file] = { title: show.title || it.name || '', eps: epSet.size };
    for (const n of names) {
      const full = normKey(n);
      if (full && !aliasToFile[full]) aliasToFile[full] = file;
      const base = normKey(stripSeason(n));
      if (base && !aliasToFile[base]) aliasToFile[base] = file;
    }
    const full = normKey(it.name), base = normKey(stripSeason(it.name));
    if (full && !aliasToFile[full]) aliasToFile[full] = file;
    if (base && !aliasToFile[base]) aliasToFile[base] = file;
    bakedShows += 1;
  }
  fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify({ v: 1, updated: new Date().toISOString(), shows: indexShows, alias: aliasToFile }));
  // 清掉不在本次索引里的旧文件，避免目录里越积越多
  for (const f of fs.readdirSync(OUT_DIR)) {
    if (f !== 'index.json' && f.endsWith('.json') && !indexShows[f]) {
      try { fs.unlinkSync(path.join(OUT_DIR, f)); } catch (e) { }
    }
  }
  let totalBytes = 0;
  for (const f of fs.readdirSync(OUT_DIR)) totalBytes += fs.statSync(path.join(OUT_DIR, f)).size;
  console.log(`[prebake_danmaku] ${bakedShows} shows baked, skipped ${skipped}, total ${(totalBytes / 1048576).toFixed(1)}MB -> ${OUT_DIR}`);
}

main().catch((e) => {
  console.error('[prebake_danmaku] failed:', e && e.message || e);
  process.exitCode = 1;
});
