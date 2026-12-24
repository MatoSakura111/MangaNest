import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const outDir = process.argv[2];
if (!outDir) process.exit(0);
fs.mkdirSync(outDir, { recursive: true });

const BGM_API = 'https://api.bgm.tv';
const WEEK_CN = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];

function pickImg(imgs) {
  if (!imgs || typeof imgs !== 'object') return '';
  return imgs.large || imgs.common || imgs.medium || imgs.small || '';
}

function mdHm() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 预烘焙只存去重后的原始 items；quarters/years 由前端按需分组生成，避免 6 倍体积膨胀。

function mapSubjectItem(it) {
  const nameCn = (it && it.name_cn) || '';
  const rawName = (it && it.name) || '';
  const rating = (it && it.rating) || {};
  const col = (it && it.collection) || {};
  return {
    id: it.id,
    name: nameCn || rawName,
    jp: rawName,
    date: String(it.date || it.air_date || '').slice(0, 10),
    score: Number(rating.score) || 0,
    rank: Number(rating.rank) || 0,
    votes: Number(rating.total) || 0,
    collect: Number(col.collect) || 0,
    cover: pickImg(it.images),
    url: it.url || `https://bgm.tv/subject/${it.id}`,
  };
}

const BGM_BASES = ['https://bgmapi.anibt.net', 'https://api.bgm.tv'];

async function bgmJson(p, init = {}) {
  let lastErr = new Error('Bangumi request failed');
  for (const base of BGM_BASES) {
    try {
      const res = await fetch(base + p, {
        ...init,
        signal: AbortSignal.timeout(25000),
        headers: {
          Accept: 'application/json',
          'User-Agent': 'MangaNest-Web/0.1.0 (https://manganest-web.pages.dev)',
          ...(init.headers || {}),
        },
      });
      if (res.ok) return await res.json();
      lastErr = new Error(`Bangumi HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// ---------------- 封面静态化 ----------------
// 发现页的封面以前每次都由浏览器经 /api/proxy 现拉上游（一张几百 KB、慢且常空白）。
// Pages 静态空间足够：构建时把当季 / 榜单要用的封面取 400px 规格（约 15KB）
// 存成 /prebaked/covers/<name>，前端直接走同源静态文件 + CDN/SW 缓存。
// 以前用 c 规格（约 150px），宽屏 / 高分屏下拉伸发糊。
const COVER_DIR_NAME = 'covers';
const COVER_CACHE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'webapp',
  '.prebake-cache',
  COVER_DIR_NAME
);

function coverFileName(coverUrl) {
  let base = '';
  try {
    base = path.posix.basename(new URL(coverUrl).pathname);
  } catch (e) { base = ''; }
  base = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!base || base.length < 3) base = crypto.createHash('sha1').update(String(coverUrl)).digest('hex') + '.jpg';
  if (base.length > 96) {
    const ext = path.posix.extname(base).slice(0, 8) || '.jpg';
    base = base.slice(0, 80) + '_' + crypto.createHash('sha1').update(String(coverUrl)).digest('hex').slice(0, 8) + ext;
  }
  return base;
}

// 候选下载地址：镜像 r/<width> 优先（800px 约 40–90KB / 400px 约 15KB / 200px 约 8KB），
// 拿不到再退回 large 原图。注：Bangumi 的 `/pic/cover/m/` 只有 100px，不要用它。
function coverCandidates(coverUrl, width = 800) {
  const out = [];
  const push = (u) => { if (u && !out.includes(u)) out.push(u); };
  let u = null;
  try { u = new URL(coverUrl); } catch (e) { return out; }
  const host = u.hostname.toLowerCase();
  const mirrorHost = (host === 'lain.bgm.tv' || host === 'bgm.tv' || host === 'chii.in' || host === 'api.bgm.tv')
    ? 'bgmimg.anibt.net' : host;
  const lPath = u.pathname.replace(new RegExp('\x2fpic\x2fcover\x2f[lcms]\x2f'), '/pic/cover/l/');
  const rPath = `/r/${width}` + lPath.replace(new RegExp('^/r/\\d+'), '');
  push(`https://${mirrorHost}${rPath}`);
  if (host !== 'bgmimg.anibt.net') push(`https://${host}${rPath}`);
  push(`https://${mirrorHost}${lPath}`);
  if (host !== 'bgmimg.anibt.net') push(`https://${host}${lPath}`);
  push(coverUrl.replace(/^http:/i, 'https:'));
  return out;
}

function looksLikeImage(buf) {
  if (!buf || buf.length < 128) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8) return true;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return true;
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return true;
  return false;
}

async function fetchCoverBytes(coverUrl, width = 800) {
  for (const cand of coverCandidates(coverUrl, width)) {
    try {
      const res = await fetch(cand, {
        signal: AbortSignal.timeout(12000),
        headers: {
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          Referer: 'https://bgm.tv/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      });
      if (!res.ok) continue;
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (looksLikeImage(buf)) return buf;
    } catch (e) { /* try next candidate */ }
  }
  return null;
}

// 封面三档：l=800（主目录，兼容旧路径）、m=400、s=200（小缩略图/占位）。
const COVER_TIERS = [
  { sub: '', width: 800 },
  { sub: 'm', width: 400 },
  { sub: 's', width: 200 },
];
// 整个预烤流程的总时间预算：超时后跳过未完成项，不再 12s×5×N 一直拖下去。
// 250 个标签 + 封面三档需要更长时间，预算放到 10 分钟。
const PREBAKE_BUDGET_MS = 600000;
const PREBAKE_DEADLINE = Date.now() + PREBAKE_BUDGET_MS;

function coverCachePath(tierSub, name) {
  return tierSub ? path.join(COVER_CACHE_DIR, tierSub, name) : path.join(COVER_CACHE_DIR, name);
}

const bakedCoverLookup = new Map();

async function bakeCovers(urls, coversOutDir, maxUrls) {
  fs.mkdirSync(coversOutDir, { recursive: true });
  for (const t of COVER_TIERS) {
    fs.mkdirSync(t.sub ? path.join(COVER_CACHE_DIR, t.sub) : COVER_CACHE_DIR, { recursive: true });
    if (t.sub) fs.mkdirSync(path.join(coversOutDir, t.sub), { recursive: true });
  }
  const map = new Map();
  const tasks = [];
  const cap = Number(maxUrls) > 0 ? Number(maxUrls) : Infinity;
  for (const url of urls) {
    if (tasks.length >= cap) break;
    if (!url || typeof url !== 'string') continue;
    if (url.charAt(0) === '/') continue;
    if (map.has(url)) continue;
    const name = coverFileName(url);
    const localRel = `/prebaked/${COVER_DIR_NAME}/${name}`;
    map.set(url, localRel);
    tasks.push({ url, name, localRel });
  }
  let ok = 0;
  let failed = 0;
  let failedTiers = 0;
  let idx = 0;
  const worker = async () => {
    while (idx < tasks.length) {
      if (Date.now() > PREBAKE_DEADLINE) return;
      const t = tasks[idx++];
      let mainOk = false;
      /* 三档各自独立缓存（covers/<name>、covers/m/<name>、covers/s/<name>）：
         干净构建删 dist 后直接从 .prebake-cache 复制，不重下 m/s。 */
      for (const tier of COVER_TIERS) {
        const outFile = tier.sub
          ? path.join(coversOutDir, tier.sub, t.name)
          : path.join(coversOutDir, t.name);
        const cacheFile = coverCachePath(tier.sub, t.name);
        try {
          if (fs.existsSync(outFile) && fs.statSync(outFile).size > 128) {
            if (!tier.sub) mainOk = true;
            continue;
          }
          if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 128) {
            fs.copyFileSync(cacheFile, outFile);
            if (!tier.sub) mainOk = true;
            continue;
          }
          /* 主档没拿到就不做小档：前端只认主档存在才改成本地路径。 */
          if (!tier.sub && Date.now() > PREBAKE_DEADLINE) continue;
          if (tier.sub && !mainOk) continue;
          const buf = await fetchCoverBytes(t.url, tier.width);
          if (!buf) {
            /* 失败不复制主档冒充小档：前端/服务端按缺档回退到下一档。 */
            if (!tier.sub) failed += 1; else failedTiers += 1;
            continue;
          }
          fs.writeFileSync(outFile, buf);
          try { fs.writeFileSync(cacheFile, buf); } catch (e) { }
          if (!tier.sub) mainOk = true;
        } catch (e) {
          if (!tier.sub) failed += 1; else failedTiers += 1;
        }
      }
      if (mainOk) ok += 1;
    }
  };
  const workers = [];
  for (let i = 0; i < 8; i += 1) workers.push(worker());
  await Promise.all(workers);
  /* 把「主档确实烤成功落在磁盘上」的原图 URL → 本地静态路径 累计到全局索引，
     稍后统一写成 /prebaked/covers/map.json，供前端实时搜索/翻页结果直接查本地静态封面。 */
  for (const u of map.keys()) {
    const fname = coverFileName(u);
    if (fs.existsSync(path.join(coversOutDir, fname))) {
      bakedCoverLookup.set(String(u).replace(/^https?:/i, ''), `/prebaked/${COVER_DIR_NAME}/${fname}`);
    }
  }
  return { map, ok, failed, failedTiers, total: tasks.length };
}

const now = Date.now();
const at = mdHm();
const JSON_CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'webapp', '.prebake-cache');

function readCacheJson(name) {
  try {
    const p = path.join(JSON_CACHE_DIR, name);
    if (!fs.existsSync(p)) return null;
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    return doc && doc.ok ? doc : null;
  } catch (e) { return null; }
}
function writeCacheJson(name, doc) {
  try {
    fs.mkdirSync(JSON_CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(JSON_CACHE_DIR, name), JSON.stringify(doc));
  } catch (e) { }
}

function dedup(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const it of list) {
      if (it.id && seen.has(it.id)) continue;
      if (it.id) seen.add(it.id);
      out.push(it);
    }
  }
  return out;
}

// 1) 当季放送表
let seasonDoc = null;
try {
  const cal = await bgmJson('/calendar');
  const days = (cal || []).map((row, i) => ({
    cn: (row.weekday && row.weekday.cn) || WEEK_CN[i] || `星期${i + 1}`,
    items: (row.items || []).map((it) => ({
      id: it.id,
      name: it.name_cn || it.name || '',
      jp: it.name || '',
      score: Number(it.rating && it.rating.score) || 0,
      cover: pickImg(it.images),
      url: it.url || `https://bgm.tv/subject/${it.id}`,
    })),
  }));
  if (days.length && days.some((d) => d.items.length)) {
    seasonDoc = { ok: true, _ts: now, days, at, via: 'prebaked' };
    writeCacheJson('bgm-season.json', seasonDoc);
  }
} catch (e) {
  console.warn(`[prebake_bgm] season fetch failed (${e.message || e})`);
}
if (!seasonDoc) seasonDoc = readCacheJson('bgm-season.json');

// 2) 榜单（当季 / 经典 / 排行）
let shelfDoc = null;
try {
  const fetchPage = (offset, query) =>
    bgmJson(`/v0/subjects?type=2&limit=50&offset=${offset}&${query}`)
      .then((d) => (d && Array.isArray(d.data) ? d.data.map(mapSubjectItem) : []))
      .catch(() => []);

  const curYear = new Date().getFullYear();
  const prevYear = curYear - 1;
  const maxClassicYear = curYear - 5;

  const [r0, r50, r100, r150] = await Promise.all([
    fetchPage(0, 'sort=rank'),
    fetchPage(50, 'sort=rank'),
    fetchPage(100, 'sort=rank'),
    fetchPage(150, 'sort=rank'),
  ]);
  const [c0, c50, p0, p50] = await Promise.all([
    fetchPage(0, `sort=rank&year=${curYear}`),
    fetchPage(50, `sort=rank&year=${curYear}`),
    fetchPage(0, `sort=rank&year=${prevYear}`),
    fetchPage(50, `sort=rank&year=${prevYear}`),
  ]);

  const rankAll = dedup([r0, r50, r100, r150]);
  const topItems = rankAll.slice(0, 100);
  const classicItems = rankAll
    .filter((it) => {
      const y = Number(String(it.date || '').slice(0, 4));
      return y > 0 && y <= maxClassicYear;
    })
    .sort((a, b) => (b.collect || 0) - (a.collect || 0))
    .slice(0, 100);
  const recItems = dedup([c0, c50, p0, p50])
    .sort((a, b) => (b.collect || 0) - (a.collect || 0))
    .slice(0, 100);

  if (topItems.length > 0 && recItems.length > 0) {
    shelfDoc = {
      ok: true,
      /* 与桌面 Rust `SHELF_RECIPE`、网页版 `online-anime.js` 的 SHELF_RECIPE 保持同一口径：
         任一端拒绝该版本号，预烤榜单就会在离线/弱网时被丢掉、发现页只剩空白。 */
      recipe: 3,
      _ts: now,
      at,
      stale: false,
      groups: {
        recommend: { items: recItems },
        classic: { items: classicItems },
        top: { items: topItems },
      },
    };
    writeCacheJson('bgm-shelf.json', shelfDoc);
  } else {
    console.warn(`[prebake_bgm] shelf incomplete (rec:${recItems.length} classic:${classicItems.length} top:${topItems.length})`);
  }
} catch (e) {
  console.warn(`[prebake_bgm] shelf fetch failed (${e.message || e})`);
}
if (!shelfDoc) shelfDoc = readCacheJson('bgm-shelf.json');
/* 旧缓存文件里的 recipe 可能是旧口径；输出前统一盖成当前版本（数据结构未变，只是版本号对齐）。 */
if (shelfDoc) shelfDoc.recipe = 3;

// 3) 封面静态化：当季 + 三个榜单用到的封面都落到 /prebaked/covers/
const coverUrls = [];
function collectCovers(doc) {
  if (!doc) return;
  if (Array.isArray(doc.days)) {
    for (const d of doc.days) for (const it of (d.items || [])) if (it.cover) coverUrls.push(it.cover);
  }
  if (doc.groups) {
    for (const k of ['recommend', 'classic', 'top']) {
      const grp = doc.groups[k];
      if (grp && Array.isArray(grp.items)) for (const it of grp.items) if (it.cover) coverUrls.push(it.cover);
    }
  }
}
collectCovers(seasonDoc);
collectCovers(shelfDoc);
let baked = { map: new Map(), ok: 0, failed: 0, total: 0 };
if (coverUrls.length) {
  baked = await bakeCovers(coverUrls, path.join(outDir, COVER_DIR_NAME));
}
const localCover = (u) => {
  if (!u || typeof u !== 'string' || u.charAt(0) === '/') return u;
  const local = baked.map.get(u);
  if (!local) return u;
  return fs.existsSync(path.join(outDir, COVER_DIR_NAME, coverFileName(u))) ? local : u;
};
/* 封面改写：`cover` 变成本地静态路径时，把上游原图地址留在 `cover_remote`。
   安装包不带 covers/（255MB）：服务端缺本地文件时按 cover_remote 走代理取图，
   不保留这份原图地址，装好的版本首屏三榜封面就是 404 空白。 */
function setCover(it) {
  if (!it || !it.cover) return;
  const orig = it.cover;
  const local = localCover(orig);
  if (local !== orig) {
    it.cover_remote = orig;
    it.cover = local;
  }
}
function rewriteCovers(doc) {
  if (!doc) return;
  if (Array.isArray(doc.days)) {
    for (const d of doc.days) for (const it of (d.items || [])) setCover(it);
  }
  if (doc.groups) {
    for (const k of ['recommend', 'classic', 'top']) {
      const grp = doc.groups[k];
      if (grp && Array.isArray(grp.items)) for (const it of grp.items) setCover(it);
    }
  }
}
rewriteCovers(seasonDoc);
rewriteCovers(shelfDoc);

if (seasonDoc) {
  fs.writeFileSync(path.join(outDir, 'bgm-season.json'), JSON.stringify(seasonDoc));
  writeCacheJson('bgm-season.json', seasonDoc);
}
if (shelfDoc) {
  fs.writeFileSync(path.join(outDir, 'bgm-shelf.json'), JSON.stringify(shelfDoc));
  writeCacheJson('bgm-shelf.json', shelfDoc);
}
// 4) 标签页预烤：热门标签前 3 页（最多 60 条）+ 封面三档；前端/桌面端点击即开。
const TAG_SEEDS = [
  '日本', '原创', '漫画改', '轻小说改', '游戏改', '科幻', '奇幻', '恋爱', '校园',
  '日常', '搞笑', '热血', '机战', '悬疑', '治愈', '异世界', '剧场版', '冒险',
  /* 创作者 / 制作公司标签：详情页标签区点得最多的就是这类 */
  '藤本树', '宫崎骏', '新海诚', '今敏', '庵野秀明', '汤浅政明', '新房昭之',
  '虚渊玄', '细田守', '几原邦彦', 'MAPPA', 'ufotable', '京都动画', '动画工房',
  '吉卜力', '骨头社', '节操社', '扳机社',
];
const TAG_PAGES = 3;
const TAG_PAGE_SIZE = 20;
/* 预烤标签总量：先烤 36 个种子标签，再从它们的条目标签里统计高频词自动补到 250 个。 */
const TAG_TOTAL_MAX = Number(process.env.MH_TAG_MAX || 250);
/* 标签页封面静态化上限（按 URL 去重）：防止 250 个标签把封面文件数顶爆（Pages 部署上限 2 万文件）。 */
const TAG_COVER_MAX = Number(process.env.MH_TAG_COVER_MAX || 1200);
const TAG_API_CACHE_DIR = path.join(JSON_CACHE_DIR, 'tags');
const TAG_API_TTL_MS = 7 * 86400000;

function tagApiCachePath(tag) {
  return path.join(TAG_API_CACHE_DIR, crypto.createHash('sha1').update(tag).digest('hex').slice(0, 16) + '.json');
}

async function bakeTags() {
  const tagDir = path.join(outDir, 'tags');
  fs.mkdirSync(tagDir, { recursive: true });
  fs.mkdirSync(TAG_API_CACHE_DIR, { recursive: true });
  const docs = [];
  const bakedTags = new Set();
  /* 标签展示顺序按「种子 → 高频补全」的入队顺序固定；并发抓取谁先回来不影响 index。 */
  const tagRank = new Map();
  const mapTagItem = (it) => {
    const name = it && it.name ? String(it.name) : '';
    const cn = it && it.name_cn ? String(it.name_cn) : '';
    const title = (cn.trim() ? cn : name).trim();
    if (!it || !it.id || !title) return null;
    const images = it.images || {};
    return {
      id: it.id,
      title,
      cover: images.large || images.common || images.medium || images.small || '',
      year: String(it.date || '').slice(0, 4),
      score: Number(it.rating && it.rating.score) || 0,
      platform: String(it.platform || ''),
      kind: String(it.platform || ''),
      desc: String(it.summary || '').slice(0, 1200),
      tags: (it.tags || []).slice(0, 12).map((t) => t && t.name).filter(Boolean),
      eps: Number(it.eps) || 0,
    };
  };
  const bakeOneTag = async (tag) => {
    if (!tag || bakedTags.has(tag)) return;
    bakedTags.add(tag);
    /* 标签 API 结果本地缓存 7 天：多次构建（网页版 + 自用版 + 纯净版）不重复打 Bangumi。 */
    const cacheFile = tagApiCachePath(tag);
    try {
      if (fs.existsSync(cacheFile)) {
        const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (c && Array.isArray(c.items) && c.items.length && Date.now() - (Number(c.at) || 0) < TAG_API_TTL_MS) {
          docs.push({ tag, items: c.items, total: Number(c.total) || c.items.length });
          return;
        }
      }
    } catch (e) { }
    const items = [];
    const seen = new Set();
    let total = 0;
    for (let page = 0; page < TAG_PAGES; page += 1) {
      if (Date.now() > PREBAKE_DEADLINE) break;
      try {
        const d = await bgmJson(`/v0/search/subjects?limit=${TAG_PAGE_SIZE}&offset=${page * TAG_PAGE_SIZE}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ keyword: '', filter: { type: [2], tag: [tag], nsfw: false }, sort: 'heat' }),
        });
        const arr = d && Array.isArray(d.data) ? d.data : [];
        total = Number(d && d.total) || total;
        for (const it of arr) {
          const m = mapTagItem(it);
          if (!m || seen.has(m.id)) continue;
          seen.add(m.id);
          items.push(m);
        }
        if (arr.length < TAG_PAGE_SIZE) break;
      } catch (e) {
        console.warn(`[prebake_bgm] tag ${tag} page ${page} failed: ${e.message || e}`);
        break;
      }
    }
    if (items.length) {
      docs.push({ tag, items, total: Math.max(total, items.length) });
      try {
        fs.writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), total: Math.max(total, items.length), items }));
      } catch (e) { }
    }
  };
  const runWave = async (tags) => {
    for (const t of tags) if (t && !tagRank.has(t)) tagRank.set(t, tagRank.size);
    let i = 0;
    const worker = async () => {
      while (i < tags.length) await bakeOneTag(tags[i++]);
    };
    const workers = [];
    for (let w = 0; w < 4; w += 1) workers.push(worker());
    await Promise.all(workers);
  };

  /* 第一波：固定种子标签。 */
  await runWave(TAG_SEEDS);

  /* 第二波：从已烤条目的 tags 字段统计高频词，自动补到 250 个（长尾继续走实时 + 本地磁盘缓存）。 */
  const freq = new Map();
  for (const d of docs) {
    for (const it of d.items) {
      for (const t of (it.tags || [])) {
        if (typeof t === 'string' && t) freq.set(t, (freq.get(t) || 0) + 1);
      }
    }
  }
  const extra = [...freq.entries()]
    .filter(([t]) => t && !bakedTags.has(t) && t.length <= 20 && !/[\/\\\s]/.test(t))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map((x) => x[0]);
  const wave2 = extra.slice(0, Math.max(0, TAG_TOTAL_MAX - docs.length));
  if (wave2.length) await runWave(wave2);

  /* 并发完成顺序不确定：按入队 rank（种子 → 高频补全）排好再写，index 顺序才确定。 */
  docs.sort((a, b) => (tagRank.get(a.tag) ?? 0) - (tagRank.get(b.tag) ?? 0));

  const tagCovers = [];
  for (const d of docs) for (const it of d.items) if (it.cover) tagCovers.push(it.cover);
  let tb = { map: new Map(), ok: 0, failed: 0, failedTiers: 0, total: 0 };
  if (tagCovers.length) tb = await bakeCovers(tagCovers, path.join(outDir, COVER_DIR_NAME), TAG_COVER_MAX);
  const localTagCover = (u) => {
    if (!u || typeof u !== 'string' || u.charAt(0) === '/') return u;
    const local = tb.map.get(u);
    if (!local) return u;
    return fs.existsSync(path.join(outDir, COVER_DIR_NAME, coverFileName(u))) ? local : u;
  };
  for (const d of docs) {
    for (const it of d.items) {
      if (!it.cover) continue;
      const orig = it.cover;
      const local = localTagCover(orig);
      if (local !== orig) {
        it.cover_remote = orig;
        it.cover = local;
      }
    }
    const key = crypto.createHash('sha1').update(d.tag).digest('hex').slice(0, 12);
    /* 预烤文件只含前 3 页（最多 60 条）；total 写 API 返回的真实总数，hasMore 如实标记：
       前端先 0ms 上屏这 60 条，滚到底再按 offset 走实时接口续页（预烤本身不回源）。 */
    const out = {
      ok: true, tag: d.tag, offset: 0, total: Math.max(Number(d.total) || 0, d.items.length),
      hasMore: d.items.length < Math.max(Number(d.total) || 0, d.items.length), items: d.items,
    };
    fs.writeFileSync(path.join(tagDir, `${key}.json`), JSON.stringify(out));
  }
  const index = {
    ok: true, at, recipe: 2,
    tags: docs.map((d) => ({ tag: d.tag, key: crypto.createHash('sha1').update(d.tag).digest('hex').slice(0, 12), count: d.items.length })),
  };
  fs.writeFileSync(path.join(tagDir, 'index.json'), JSON.stringify(index));
  console.log(`[prebake_bgm] Tags: ${docs.length}/${Math.max(TAG_TOTAL_MAX, TAG_SEEDS.length)} baked (seeds ${TAG_SEEDS.length} + auto ${wave2.length}), covers ${tb.ok}/${tb.total}${tb.failed ? ` (${tb.failed} failed)` : ''}${tb.failedTiers ? `, ${tb.failedTiers} small tiers skipped` : ''}`);
}

if (seasonDoc || shelfDoc) {
  try {
    await bakeTags();
  } catch (e) {
    console.warn(`[prebake_bgm] tag prebake failed: ${e.message || e}`);
  }
} else {
  console.warn('[prebake_bgm] Skip tag prebake (season/shelf both unavailable)');
}

/* 单文件封面映射表（key = 去掉 http(s): 协议头的原图 URL），同源静态 CDN 分发，
   前端加载一次即可把命中的远程封面直接替换为本地 /prebaked/covers/ 静态文件。 */
if (bakedCoverLookup.size) {
  try {
    fs.mkdirSync(path.join(outDir, COVER_DIR_NAME), { recursive: true });
    const mapFile = path.join(outDir, COVER_DIR_NAME, 'map.json');
    fs.writeFileSync(mapFile, JSON.stringify(Object.fromEntries(bakedCoverLookup)));
    console.log(`[prebake_bgm] Cover map.json written: ${bakedCoverLookup.size} entries`);
  } catch (e) {
    console.warn(`[prebake_bgm] cover map.json write failed: ${e.message || e}`);
  }
}

if (!seasonDoc && !shelfDoc) {
  console.warn('[prebake_bgm] Skipped (no fresh or cached data)');
} else {
  const recN = shelfDoc && shelfDoc.groups && shelfDoc.groups.recommend ? shelfDoc.groups.recommend.items.length : 0;
  const clsN = shelfDoc && shelfDoc.groups && shelfDoc.groups.classic ? shelfDoc.groups.classic.items.length : 0;
  const topN = shelfDoc && shelfDoc.groups && shelfDoc.groups.top ? shelfDoc.groups.top.items.length : 0;
  const dayN = seasonDoc && seasonDoc.days ? seasonDoc.days.length : 0;
  console.log(
    `[prebake_bgm] Pre-baked season (${dayN} days) and shelf (rec:${recN} classic:${clsN} top:${topN}) into ${outDir}`
  );
  console.log(`[prebake_bgm] Covers: ${baked.ok}/${baked.total} baked as static files${baked.failed ? ` (${baked.failed} kept remote)` : ''}${baked.failedTiers ? `, ${baked.failedTiers} small tiers skipped` : ''}`);
}
