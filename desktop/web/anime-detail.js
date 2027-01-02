/* 动画库 · 详情弹层（从 anime.js 拆出来的第二块）
   双击卡片 / 右键「详情」打开的那张居中卡片：大封面 + 事实表 + 集数列表，
   点一行就播；底栏三颗「去外面看」和「在线看」页签也在这里。

   为什么是工厂函数：它要用列表那边的 helper（epHtml / pendLine / scoreBadge /
   dayStr / fillMissing / openSite / openFinder / reveal / play / load /
   wireBrush）和 SITES 表，这些是 anime.js 的私有实现。工厂把它们当参数收进来，
   不往 window 上撒。
   共享状态只有一份：`ctx.state`（DSTATE）—— 「现在有没有详情开着、开的是哪一部」，
   anime.js 的 pollDl 也要读它，所以它留在那边，这里只读写同一个对象。 */
(function () {
  'use strict';

  /* ================= 模块级共享：Bangumi 元数据加载器 window.MHANIMEMETA =================
     加载本脚本（IIFE 顶层）即初始化 window.MHANIMEMETA，不必先打开任何详情 create。
     META_CACHE / INFLIGHT_META / metaFetch / loadAired / loadSubject 是模块级单例：
     详情工厂（下方 window.MHANIME_DETAIL）与在线面板（onsrc/run.js 读 window.MHANIMEMETA）
     共用同一份缓存，绝不各建一套互不共享的 Map。
     出网依赖全局 api/post（base.js 顶层函数，经 window 暴露），运行时按需解析，与加载顺序无关。 */
  function mhApi() {
    if (typeof api === 'function') return api;
    if (typeof window !== 'undefined' && typeof window.api === 'function') return window.api;
    return function () { return Promise.resolve({ ok: false, error: 'api 不可用' }); };
  }
  function mhPost() {
    if (typeof post === 'function') return post;
    if (typeof window !== 'undefined' && typeof window.post === 'function') return window.post;
    return function () { return Promise.resolve({ ok: false, error: 'post 不可用' }); };
  }

  var META_CACHE = new Map();
  var INFLIGHT_META = new Map();
  var META_TTL = 10 * 60 * 1000;
  var META_MAX = 80;

  function metaIdentity(s) {
    s = s || {};
    /* 本地卡最强身份是目录；其次 Bangumi id；在线源 s.sid 只作最后兜底 ——
       它是「在线源字符串 id」，不是 Bangumi 数字 id（Bangumi id 在 s.bgmSid）。 */
    var id = s.dir || s.bgmSid || s.sid || '';
    if (id) return String(id);
    return String(s.name || '') + '|' + String(s.year || '')
      + '|' + String(s.bgmEps || s.bgmAired || '');
  }
  function metaKey(kind, s, extra) {
    return kind + '|' + metaIdentity(s) + (extra ? ('|' + extra) : '');
  }
  /* 只认正整数当 Bangumi 数字 id：s.bgmSid 优先，其次 s.subject（prepare 返回的数字），
     **绝不**把 s.sid（在线源字符串 id）当 Bangumi id。 */
  function normSid(v) {
    var n = Number(v);
    return (isFinite(n) && Math.floor(n) === n && n > 0) ? n : 0;
  }
  function bgmIdOf(s) {
    s = s || {};
    return normSid(s.bgmSid) || normSid(s.subject) || 0;
  }
  /* 区分「系列对象 s」（有 eps/online/count/bgmSid 等）与「调用参数 {q,dir,sid}」，
     避免把系列对象上的在线源 s.sid 误当 Bangumi 数字 id。 */
  function isSeriesObj(o) {
    return !!(o && typeof o === 'object'
      && (Array.isArray(o.eps) || 'online' in o || 'bgmSid' in o
        || 'bgmAired' in o || 'bgmEps' in o || 'count' in o));
  }
  /* 统一规范化 loadAired 入参：兼容「系列对象 s」「字符串 name」「{name,q,dir,sid}」。 */
  function normAired(opts) {
    if (typeof opts === 'string') return { q: opts.trim(), dir: '', sid: 0 };
    opts = opts || {};
    var q = String((opts.q != null && opts.q !== '') ? opts.q : (opts.name || '')).trim();
    var dir = String(opts.dir || '').trim();
    var sid = isSeriesObj(opts) ? bgmIdOf(opts) : normSid(opts.sid);
    return { q: q, dir: dir, sid: sid };
  }
  function buildMetaUrl(path, q, dir, sid) {
    var url = path + '?q=' + encodeURIComponent(q || '') + '&dir=' + encodeURIComponent(dir || '');
    var n = normSid(sid);
    return n > 0 ? (url + '&sid=' + encodeURIComponent(n)) : url;
  }
  function metaKeyStr(kind, q, dir, sid) {
    return kind + '|q:' + q + '|dir:' + String(dir || '').toLowerCase()
      + '|sid:' + (normSid(sid) || 0);
  }
  /* 共享 URL 纯函数：原 ?q=&dir= 基础上，sid 为正整数时追加 &sid=。fill.js 复用同一份。 */
  function buildAiredUrl(q, dir, sid) { return buildMetaUrl('/api/anime/aired', q, dir, sid); }
  function airedKey(q, dir, sid) { return metaKeyStr('aired', q, dir, sid); }
  /* 兼容旧 D.airedUrl(s)：输入系列对象，输出其 aired GET URL。 */
  function airedUrl(s) {
    s = s || {};
    return buildAiredUrl(s.name, s.dir, bgmIdOf(s));
  }
  function metaGet(key) {
    var hit = META_CACHE.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > hit.ttl) { META_CACHE.delete(key); return null; }
    return hit.val;
  }
  function metaSet(key, val, ttl) {
    if (META_CACHE.size >= META_MAX && !META_CACHE.has(key)) {
      var oldestK = null, oldestAt = Infinity;
      META_CACHE.forEach(function (v, k) { if (v && v.at < oldestAt) { oldestAt = v.at; oldestK = k; } });
      if (oldestK != null) META_CACHE.delete(oldestK);
    }
    META_CACHE.set(key, { at: Date.now(), ttl: ttl || META_TTL, val: val });
  }
  function metaFetch(key, producer, ttl) {
    var cached = metaGet(key);
    if (cached !== null && cached !== undefined) return Promise.resolve(cached);
    if (INFLIGHT_META.has(key)) return INFLIGHT_META.get(key);
    var p = Promise.resolve().then(producer).then(function (v) {
      metaSet(key, v, ttl);
      INFLIGHT_META.delete(key);
      return v;
    }, function (e) {
      INFLIGHT_META.delete(key);
      throw e;
    });
    INFLIGHT_META.set(key, p);
    return p;
  }
  /* ---- bundle 单飞联动：loadAired / loadSubject 在 bundle 在途时挂到同一个 bundle Promise，
     避免「先调 bundle 再调 loadAired」并发双发。BUNDLE_WAIT 仅在 bundle 在途期间登记，
     bundle 落定即删；命中它的 loadAired/loadSubject 成员直接取子对象，失败则回退各自直连。 ---- */
  var BUNDLE_WAIT = new Map();
  function subjectKeyOf(q, sid) {
    var sidN = normSid(sid);
    return sidN > 0 ? ('subject|sid:' + sidN) : ('subject|name:' + String(q || '').trim());
  }
  function bundleKeyOf(o) {
    return metaKeyStr('bundle', o.q, o.dir, o.sid);
  }
  /* 与 buildAiredUrl 同一套 q/dir/sid 编码规则，换成 detail-bundle 端点。 */
  function buildBundleUrl(q, dir, sid) { return buildMetaUrl('/api/anime/detail-bundle', q, dir, sid); }
  /* Bangumi 条目别名：拿到数字 r.sid 后额外写一份 subject|sid 缓存。 */
  function aliasSubject(r) {
    var rsid = normSid(r.sid);
    if (rsid > 0) {
      var ak = 'subject|sid:' + rsid;
      if (metaGet(ak) === null) metaSet(ak, r);
    }
  }
  /* 把 bundle 的 subject 子对象写进与 loadSubject 完全相同的缓存 key（含 r.sid 别名）。 */
  function cacheSubject(q, sid, subj) {
    if (!subj || !subj.ok) return;
    metaSet(subjectKeyOf(q, sid), subj);
    aliasSubject(subj);
  }
  /* aired 统一入口：带缓存 + 单飞；fill.js / 预热 / openDetail 共用同一 URL / key。
     入参兼容系列对象（D.loadAired(s) 旧签名）与 {name,q,dir,sid}。
     若同 key 的 bundle 已在途，优先挂到该 bundle 上取 aired，不再单独出网。 */
  function loadAired(opts) {
    var o = normAired(opts);
    var key = airedKey(o.q, o.dir, o.sid);
    var cached = metaGet(key);
    if (cached !== null && cached !== undefined) return Promise.resolve(cached);
    var fetchOwn = function () {
      return metaFetch(key, function () { return mhApi()(buildAiredUrl(o.q, o.dir, o.sid)); });
    };
    var bp = BUNDLE_WAIT.get('A|' + key) || null;
    if (bp) {
      return bp.then(function (b) {
        if (b && b.aired && b.aired.ok) return b.aired;   /* bundle 已带回 aired */
        return fetchOwn();                                 /* bundle 未带 aired：回退直连 */
      }, function () {
        return fetchOwn();                                 /* bundle 网络失败：回退直连 */
      });
    }
    return fetchOwn();
  }

  /* Bangumi 条目简介 / 标签 / 评分：带缓存 + 单飞 + sid 别名互通。
     · sid 正数时 key = subject|sid:<sid>，否则 subject|name:<trim(name)>（name 必须含
       季别，防串季）；成功后若拿到数字 r.sid，额外写一份 subject|sid:<r.sid> 别名，
       实现「先按名字查到 sid → 下次按 sid 直接命中」双向互通。
     · 成功返回原始 r JSON；失败不吞成 reject —— 让调用方 .then 拿 {ok:false} 或自行 catch，
       与 metaFetch 行为一致。同 key 的 bundle 在途时优先复用其 subject 子对象。 */
  function loadSubject(name, sid) {
    name = String(name == null ? '' : name);
    var sidN = normSid(sid);
    var key = subjectKeyOf(name, sidN);
    var finish = function (r) {
      if (r && r.ok) aliasSubject(r);
      return r;
    };
    var cached = metaGet(key);
    if (cached !== null && cached !== undefined) return Promise.resolve(finish(cached));
    var fetchOwn = function () {
      var body = sidN > 0 ? { name: name, sid: sidN } : { name: name };
      return metaFetch(key, function () { return mhPost()('/api/anime/subject', body); })
        .then(finish);
    };
    var bp = BUNDLE_WAIT.get('S|' + key) || null;
    if (bp) {
      return bp.then(function (b) {
        if (b && b.subject && b.subject.ok) return finish(b.subject);
        return fetchOwn();
      }, function () {
        return fetchOwn();
      });
    }
    return fetchOwn();
  }

  /* 单包加载：一次 HTTP 同时拿 subject + aired，写进与 loadAired/loadSubject 相同的缓存，
     之后任何调用（含 fill.js fetchAired、onsrc/run.js、prewarm）在 TTL 内直接命中。
     规则：① 两半都新鲜 → 不发请求直接回缓存；② 并发同 series 只发一次（INFLIGHT_META）；
     ③ 失败（网络/非 200/老后端）吞成 {ok:false}，绝不以 reject 抛未处理异常——挂在其上的
     loadAired/loadSubject 会各自回退到原端点，保证向后兼容。onsrc 目前多为 null，不覆盖在线线路。 */
  function loadBundle(opts) {
    var o = normAired(opts);
    var airedK = airedKey(o.q, o.dir, o.sid);
    var subjK = subjectKeyOf(o.q, o.sid);
    var ca = metaGet(airedK);
    var cs = metaGet(subjK);
    if (ca !== null && ca !== undefined && cs !== null && cs !== undefined) {
      return Promise.resolve({ ok: true, subject: cs, aired: ca, cached: true });
    }
    var bkey = bundleKeyOf(o);
    if (INFLIGHT_META.has(bkey)) return INFLIGHT_META.get(bkey);
    var p = Promise.resolve().then(function () {
      return mhApi()(buildBundleUrl(o.q, o.dir, o.sid));
    }).then(function (r) {
      var out = { ok: true, subject: null, aired: null, onsrc: null };
      if (r && r.subject && r.subject.ok) { cacheSubject(o.q, o.sid, r.subject); out.subject = r.subject; }
      if (r && r.aired && r.aired.ok) { metaSet(airedK, r.aired); out.aired = r.aired; }
      if (r && r.onsrc) out.onsrc = r.onsrc;
      if (!out.subject && !out.aired) out.ok = false;   /* 非预期结构（老后端/空对象）→ 让调用方各自回退 */
      return out;
    }, function (e) {
      return { ok: false, error: (e && e.message) || String(e || 'bundle failed'), subject: null, aired: null, onsrc: null };
    }).then(function (out) {
      INFLIGHT_META.delete(bkey);
      BUNDLE_WAIT.delete('A|' + airedK);
      BUNDLE_WAIT.delete('S|' + subjK);
      return out;
    });
    INFLIGHT_META.set(bkey, p);
    BUNDLE_WAIT.set('A|' + airedK, p);
    BUNDLE_WAIT.set('S|' + subjK, p);
    return p;
  }

  window.MHANIMEMETA = { loadSubject: loadSubject, loadAired: loadAired, loadBundle: loadBundle };

  window.MHANIME_DETAIL = function (ctx) {
  'use strict';

  var esc = ctx.esc;
  var api = ctx.api, post = ctx.post;
  var toast = ctx.toast, appConfirm = ctx.appConfirm;
  var MHMOTION = ctx.MHMOTION, escPush = ctx.escPush;
  var epHtml = ctx.epHtml, pendLine = ctx.pendLine, scoreBadge = ctx.scoreBadge;
  var dayStr = ctx.dayStr, fillMissing = ctx.fillMissing, openSite = ctx.openSite;
  var openFinder = ctx.openFinder, reveal = ctx.reveal, play = ctx.play;
  var load = ctx.load, wireBrush = ctx.wireBrush, SITES = ctx.SITES;
  var onsrcByName = ctx.onsrcByName, onsrcTweenScroll = ctx.onsrcTweenScroll;
  /* 源名只在在线源注册表里有一份；详情页不再自己写死「AGE 在线源」 */
  var onsrcSrcLabel = ctx.onsrcSrcLabel || function () { return '在线'; };
  var onsrcSkeleton = ctx.onsrcSkeleton, onsrcScrollToHost = ctx.onsrcScrollToHost;
  var removeLocalAnime = ctx.removeLocalAnime;
  var S = ctx.state;

  /* ================= F-DETAIL：秒开 / 预热 / 代数守卫 =================
     · DET_SEQ：每次 openDetail 领一个单调序号，关闭时递增作废旧序号；所有异步回调
       在写 DOM 前先验 seq，快速切换不会让前一部的慢响应盖到后一部上。
     · META_CACHE / INFLIGHT_META / metaFetch / loadAired / loadSubject：**模块级单例**
       （见文件顶部 window.MHANIMEMETA 区块），详情工厂与在线面板共用同一份缓存，
       此处不再声明，直接复用闭包里的那一份。
     · PREWARM_AT：同 key 5 分钟内不重复预热。 */
  var DET_SEQ = 0;
  var PREWARM_AT = new Map();
  var PREWARM_TTL = 5 * 60 * 1000;
  var PREWARM_MAX = 256;
  var PREWARM_QUEUE = { q: [], active: 0, lastAt: 0, timer: 0 };
  var PREWARM_COVER_SEEN = new Set();
  var PREWARM_COVER_MAX = 256;

  /* 把 loadSubject 结果原位补进左栏（标签 / 简介 / 评分 / 年份），只补空缺不造重复块；
     合并不了就不硬塞，至少把 s 字段补上，供切 tab / 再开命中。 */
  function mergeSubjectIntoCard(wrap, s, r) {
    if (!s || !r || !r.ok) return;
    if ((s.score == null || s.score === '') && r.score != null && r.score !== '') s.score = r.score;
    if (!s.year && r.year) s.year = r.year;
    if (!s.kind && r.kind) s.kind = r.kind;
    if (!s.desc && r.desc) s.desc = r.desc;
    if ((!s.tags || !s.tags.length) && Array.isArray(r.tags) && r.tags.length) s.tags = r.tags;
    if (!wrap || !wrap.querySelector) return;
    /* 简介：只在占位容器为空时填，避免和 onsrc 搬进来的正文打架。 */
    var descEl = wrap.querySelector('[data-slot-desc]');
    if (descEl && !String(descEl.textContent || '').trim()
        && !(descEl.children && descEl.children.length)) {
      var d = r.desc || s.desc || '';
      if (d) descEl.textContent = d;
    }
    /* 标签：仅当现有标签块还没绘制（hidden 且空）时补画，不新建第二块。 */
    var tagsBox = wrap.querySelector('[data-card-tags]');
    var tagList = wrap.querySelector('[data-card-taglist]');
    if (tagsBox && tagList && tagsBox.hidden && !String(tagList.innerHTML || '').trim()) {
      var tags = (r.tags || []).map(function (t) {
        return typeof t === 'string' ? t : (t && t.name) || '';
      }).filter(Boolean);
      if (tags.length) {
        tagList.innerHTML = tags.map(function (t) {
          return '<button class="ostag" type="button" data-ostag="' + esc(t) + '">'
            + esc(t) + '</button>';
        }).join('');
        tagsBox.hidden = false;
      }
    }
  }

  function coverUrlOf(s) {
    if (!s) return '';
    var first = (s.eps && s.eps[0] && s.eps[0].path) || '';
    if (first) {
      return '/api/anime/cover?dir=' + encodeURIComponent(s.dir || '')
        + '&path=' + encodeURIComponent(first) + '&w=480';
    }
    if (s.online && s.cover) {
      return (typeof window !== 'undefined' && window.mhAnimeCoverSrc)
        ? window.mhAnimeCoverSrc(s.cover, 480) : String(s.cover);
    }
    return '';
  }
  function prewarmCover(url) {
    if (!url || typeof Image === 'undefined') return;
    if (PREWARM_COVER_SEEN.has(url)) return;
    if (PREWARM_COVER_SEEN.size >= PREWARM_COVER_MAX) {
      var oldestCover = PREWARM_COVER_SEEN.values().next().value;
      if (oldestCover !== undefined) PREWARM_COVER_SEEN.delete(oldestCover);
    }
    PREWARM_COVER_SEEN.add(url);
    try {
      var img = new Image();
      img.onload = img.onerror = function () { try { img.onload = img.onerror = null; } catch (e) { } };
      img.src = url;
    } catch (e) { /* 预加载失败无妨 */ }
  }
  /* 温和队列：最多 2 并发、相邻两次出网间隔 ≥150ms，绝不打爆主详情请求。 */
  function drainPrewarm() {
    if (PREWARM_QUEUE.active >= 2) return;
    if (!PREWARM_QUEUE.q.length) return;
    var gap = 150 - (Date.now() - PREWARM_QUEUE.lastAt);
    if (gap > 0) {
      if (!PREWARM_QUEUE.timer) {
        PREWARM_QUEUE.timer = setTimeout(function () {
          PREWARM_QUEUE.timer = 0; drainPrewarm();
        }, gap);
        if (PREWARM_QUEUE.timer && PREWARM_QUEUE.timer.unref) PREWARM_QUEUE.timer.unref();
      }
      return;
    }
    var fn = PREWARM_QUEUE.q.shift();
    PREWARM_QUEUE.active++;
    PREWARM_QUEUE.lastAt = Date.now();
    Promise.resolve().then(fn).catch(function () { }).then(function () {
      PREWARM_QUEUE.active--;
      drainPrewarm();
    });
    drainPrewarm();
  }
  function prewarmRun(fn) { PREWARM_QUEUE.q.push(fn); drainPrewarm(); }

  /** 预热，全是 fire-and-forget，绝不进 UI、绝不抛错。
   *  mode 分轻重三级，避免「打开一次动画库就后台并发打几十个外网站点」：
   *   · 'idle' ：首屏可见卡 idle —— 只预热封面 + aired（aired 走 META_CACHE 供详情复用），
   *              绝不打 fill/warm 或 onsrc/prepare（12 张卡 × 5 RSS/在线比赛会打爆外站）。
   *   · 'hover'：悬停去抖 —— 封面 + aired + onsrc/prepare（悬停后点开在线页命中后端 6h 缓存），
   *              不搜种子（鼠标扫过一堆卡不该搜一堆种子）。
   *   · 'open' ：详情打开 —— 封面 + aired + fill/warm（搜索页预热，配合后端单飞+60s 短路），
   *              不再发 onsrc/prepare（detOpen(true) 对无本地集的番本就会发，别重复打两趟）。
   *  默认 'open'，向后兼容旧的单参调用。 */
  function prewarm(s, mode) {
    if (!s || !s.name) return;
    mode = mode || 'open';
    try {
      if (typeof document !== 'undefined' && document.hidden) return;
      var id = metaIdentity(s);
      /* 同 key 5min 去重按场景分开：同一部番的 idle/hover/open 各自生效，互不吞掉。 */
      var warmKey = mode + '|' + id;
      var now = Date.now();
      if (now - (PREWARM_AT.get(warmKey) || 0) < PREWARM_TTL) return;
      if (PREWARM_AT.size >= PREWARM_MAX && !PREWARM_AT.has(warmKey)) {
        var oldestWarm = PREWARM_AT.keys().next().value;
        if (oldestWarm !== undefined) PREWARM_AT.delete(oldestWarm);
      }
      PREWARM_AT.set(warmKey, now);
      var cov = coverUrlOf(s);
      if (cov) prewarmRun(function () { prewarmCover(cov); });
      /* 三个场景都预热 aired —— loadAired 内部走 META_CACHE + 单飞，
         详情打开时 fill.js 的 fetchAired 直接命中这份缓存，不会二次出网。 */
      prewarmRun(function () {
        var o = normAired({ q: s.name, dir: s.dir || '', sid: bgmIdOf(s) });
        if (metaGet(airedKey(o.q, o.dir, o.sid)) !== null) return Promise.resolve();
        return loadAired(o).catch(function () { });
      });
      /* idle / hover / open 都预热 subject（简介 / 标签 / 评分）—— 走 META_CACHE 10min
         去重，悬停 / 空闲即预进前端缓存与后端磁盘缓存；仍受预热队列 ≤2 并发 + 150ms
         间隔保护。idle 绝不因此打 fill/warm 或 onsrc/prepare（防限流铁律保持）。 */
      prewarmRun(function () {
        var sid = bgmIdOf(s);
        var skey = sid > 0 ? ('subject|sid:' + sid) : ('subject|name:' + String(s.name || '').trim());
        if (metaGet(skey) !== null) return Promise.resolve();
        return loadSubject(s.name, sid).catch(function () { });
      });
      /* idle：到此为止，绝不 fill/warm 或 onsrc/prepare。 */
      if (mode === 'idle') return;
      if (mode === 'hover') {
        prewarmRun(function () {
          var okey = metaKey('onsrc', s, [s.dir || '', s.year || '', s.subject || '',
            s.sid || '', s.source || '', s.cover || ''].join('~'));
          if (metaGet(okey) !== null) return Promise.resolve();
          return metaFetch(okey, function () {
            return post('/api/anime/onsrc/prepare', {
              q: s.name, dir: s.dir || '', year: s.year || '',
              subject: s.subject || '', jp: '', source: s.source || '', sid: s.sid || '',
              cover: s.cover || '', exclude: ''
            });
          }).catch(function () { });
        });
        return;
      }
      /* open：仅额外预热 fill/warm。 */
      prewarmRun(function () {
        return post('/api/anime/fill/warm', { name: s.name }).catch(function () { });
      });
    } catch (e) { /* 预热永不外抛 */ }
  }

  /* 在库未下载：先用已知集数（bgmEps/bgmAired，可回落到缓存 aired）立即铺基础编号占位，
     不让首屏停在空白骨架上；真实在线线路回来由 onsrc 原位替换。 */
  function paintBaseEps(epList, s) {
    if (!epList) return;
    var n = Number(s && (s.bgmAired || s.bgmEps)) || 0;
    if (!(n > 0)) {
      var _o = normAired({ q: (s && s.name), dir: (s && s.dir) || '', sid: bgmIdOf(s) });
      var ca = metaGet(airedKey(_o.q, _o.dir, _o.sid));
      if (ca && (ca.aired || (Array.isArray(ca.eps) && ca.eps.length))) {
        n = Number(ca.aired) || (ca.eps ? ca.eps.length : 0) || 0;
      }
    }
    if (!(n > 0)) return;
    var html = '';
    for (var i = 1; i <= n; i++) {
      html += '<div class="eprow eprow-ph" data-ph="1"><span class="tpep">E'
        + (i < 10 ? '0' : '') + i + '</span><span class="epname">第 ' + i
        + ' 集 · 在线线路加载中…</span></div>';
    }
    epList.innerHTML = html;
    epList.hidden = false;
  }

  var D = {
    ctx: ctx, esc: esc, post: post, escPush: escPush, pageIn: pageIn,
    openDetail: function (s, o) { return openDetail(s, o); },
    refreshDetail: function () { return refreshDetail(); },
    prewarm: function (s, mode) { return prewarm(s, mode); },
    loadAired: function (s) { return loadAired(s); },
    airedUrl: airedUrl,
    buildAiredUrl: buildAiredUrl,
    api: api, toast: toast, appConfirm: appConfirm, MHMOTION: MHMOTION,
    epHtml: epHtml, pendLine: pendLine, scoreBadge: scoreBadge,
    dayStr: dayStr, fillMissing: fillMissing, openSite: openSite,
    wireBrush: wireBrush, load: load, play: play, SITES: SITES,
    onsrcSrcLabel: onsrcSrcLabel, removeLocalAnime: removeLocalAnime
  };
  var TAGPICK = window.MHANIME_DETAIL_TAGPICK(D);
  var CARD = window.MHANIME_DETAIL_CARD(D);
  var SELECT = window.MHANIME_DETAIL_SELECT(D);
  var FILL = window.MHANIME_DETAIL_FILL(D);
  var openTagPick = TAGPICK.openTagPick;

  /** 停靠态只关左页后播放器根节点仍挂在宿主壳 wrap 里；播放器真正关闭时只把宿主壳摘掉。
   *  独立成工厂级轻闭包（仅捕获 wrap），不把详情卡的重闭包挂在 document 上。 */
  function armHostGone(wrap) {
    function onGone() {
      if (window.MHPLAYER && MHPLAYER.isOpen()) return;
      document.removeEventListener('mh-player-gone', onGone);
      if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    document.addEventListener('mh-player-gone', onGone);
    return function () { document.removeEventListener('mh-player-gone', onGone); };
  }

  /** 换页/回港只给左页卡片原位淡入，零纵向位移，播放器与底层卡片像素不动。 */
  function pageIn(el) {
    if (!el) return;
    var box = el.querySelector && el.querySelector('.modalbox');
    if (!box) return;
    if (window.ANIM && ANIM.floatIn) ANIM.floatIn(box);
  }

  /** 标签页（详情卡左栏 / 搜索页在线看左栏共用）。
   *
   *  **点下去先开页，再取数**：2026-12-01 用户反馈「标签点击后加载等待半天才出弹层」。
   *  以前整窗那条路要等第一页回来才建弹层，网络慢时点击完全没有反馈。现在无论
   *  停靠还是整窗，都先同步建页（标题 + 三点），第一页回来再铺卡片 ——
   *  弹层出现不再受 Bangumi 响应时间影响。
   *
   *  `window.MH_TAG_OPEN` 给 anime-onsrc.js 用 —— 搜索页没有详情卡，也需要这块。 */

    /** 补的集下完 → 重拉列表（后端把已完成的补集并进剧集）→ 原地重开详情。
        `fresh=1` 绕过后端 3 秒的并集缓存：刚下完那一刻列表可能还是旧的。 */
    function refreshDetail() {
      if (!S.close || !S.dir) return;
      /* 播放器就挂在详情弹层里（右侧停靠）。重开详情 = 拆掉整张卡 = 正在播的
         画面一起没了，所以播放中不重开；等用户关掉播放器再刷新。 */
      if (window.MHPLAYER && MHPLAYER.isOpen()) return;
      api('/api/anime/list?fresh=1').then(function (d) {
        ctx.setData(d);
        ctx.render();
        var s = (d.series || []).filter(function (x) { return x.dir === S.dir; })[0];
        if (s && S.close) openDetail(s);
      }).catch(function () {});
    }


    /* 双击 / 右键「详情」= 居中详情页。
       「双击我不是不要侧边栏而是详情页吗」—— 以前这里开的是
       **右侧抽屉**（PANEL），跟书库的「详情 / 属性」卡根本不是一回事。现在照
       `libShowInfo` 那套来：大封面 + 事实表 + 集数列表，点一行就播。
       选集能力留在同一张卡里，所以抽屉整条不再需要。 */
    function openDetail(s, opts) {
      if (!s) return;
      opts = opts || {};
      /* keepPrev：从标签页叠上来的详情 —— 不关下面那页，Esc 一层层退回去。
         普通打开照旧，先走正规 close（含 escPop），别在 Esc 栈里留孤儿。 */
      var stacked = !!opts.keepPrev;
      var prevClose = S.close, prevDir = S.dir;
      /* 先关上一张（close() 内部会 DET_SEQ++ 作废旧回调），再领本次序号 —— 否则
         「打开 A 紧接打开 B」时 B 会被自己这一次关闭动作多推进的序号误判为 stale，
         它自己的异步升级（集行/subject）全被丢弃。 */
      if (!stacked && S.close) { S.close(); S.close = null; }
      /* 代数令牌：本次打开的序号；关闭/下一次打开会推进 DET_SEQ，令旧回调变 stale。 */
      var openSeq = ++DET_SEQ;
      function isStale() { return openSeq !== DET_SEQ; }
      S.dir = s.dir || '';
      var inLib = !!((!s.online && s.dir) || (s.online && !s._unkept));
      var built = CARD.build({ s: s, stacked: stacked, inLib: inLib });
      var wrap = built.wrap;
      var first = built.first;
      var covSrc = built.covSrc;
      var haveEps = built.haveEps;
      var missing = built.missing;
      var done = false;
      var closed = false;
      var leftClosed = false;
      var tornDown = false;
      var liveT = 0;
      var osScrollT = 0;   /* detOpen 里 16ms 滚动校正的 setTimeout 句柄，关闭时清掉 */
      var unbindPeek = null;
      var unbindHostGone = null;
      var cardBox = wrap.querySelector('.modalbox');
      /* Esc / 顶栏返回：停靠播放器时（含 stacked 详情）先退播放器回到完整详情页，
         再按一次才关详情页；一次返回只退一层，绝不连带退回下层页。 */
      function onPageBack() {
        if (window.MHPLAYER && MHPLAYER.isDockedIn && MHPLAYER.isDockedIn(wrap)) {
          if (MHPLAYER.escape) MHPLAYER.escape();
          return;
        }
        close();
      }
      var escPop = escPush(onPageBack, { page: true, el: wrap, dismiss: close });
      /* 播放器自己关掉之后（它派 mh-player-gone）：左页已关闭时把宿主壳整层收掉。 */
      function onPlayerGone() {
        if (!leftClosed) return;
        if (window.MHPLAYER && MHPLAYER.isOpen()) return;   // 还有别的播放器实例：不管
        close();
      }
      function onWatchProg() {
        if (closed || !wrap.isConnected) return;
        syncWatchUI();
      }
      function bindDetailWatchers() {
        document.addEventListener('mh-player-gone', onPlayerGone);
        window.addEventListener('mh:anime-progress', onWatchProg);
        window.addEventListener('mh:anime-finished', onWatchProg);
      }
      bindDetailWatchers();
      function pushDetailUndo() {
        if (!window.MHUNDO) return;
        var msg = '已关闭「' + (s.name || '详情') + '」';
        window.MHUNDO.push({ msg: msg, label: msg, undo: restoreDetail, duration: 6000, ttl: 6000 });
      }
      function restoreDetail() {
        if (leftClosed && wrap.isConnected && wrap.parentNode && cardBox) {
          leftClosed = false;
          done = false;
          closed = false;
          S.cardClosed = false;
          wrap.insertBefore(cardBox, wrap.firstChild);
          S.dir = s.dir || '';
          S.close = close;
          openSeq = ++DET_SEQ;   /* 重新挂回：刷新代数，让 liveTick 等回调继续生效 */
          if (tornDown) {
            tornDown = false;
            if (unbindHostGone) { unbindHostGone(); unbindHostGone = null; }
            epList = wrap.querySelector('.eplist');
            fill = makeFill();
            fill.bindFill();
            fill.paintAirBadge();
            fill.fetchAired();
            select.paintLocalEps(false);
            bindDetailWatchers();
            unbindPeek = window.MHPEEK ? MHPEEK.attach(wrap) : null;
            startLiveTick();
          }
          escPop = escPush(onPageBack, { page: true, el: wrap, dismiss: close });
          if (window.MHPEEK && window.MHPEEK.syncTog) MHPEEK.syncTog(wrap);
          if (window.MHPLAYER) {
            var restorePeek = wrap.classList.contains('pd-peek');
            if (MHPLAYER.reopenCard) MHPLAYER.reopenCard(wrap, restorePeek);
            else if (MHPLAYER.dockTo) MHPLAYER.dockTo(wrap, { keepOld: true, peek: restorePeek });
          }
          if (window.MHPLAYER && MHPLAYER.watchLayout) MHPLAYER.watchLayout();
          return;
        }
        if (stacked && opts.below && opts.below.isConnected) {
          openDetail(s, { keepPrev: true, below: opts.below });
        } else openDetail(s);
      }
      /* 统一幂等收尾：所有关闭/早退路径都走这里，解绑 document/window 监听、清定时器、
         解绑 peek、销毁 select/fill、清掉 fill/epList 引用并退掉 Esc 层。 */
      function teardown() {
        if (unbindHostGone) { unbindHostGone(); unbindHostGone = null; }
        if (tornDown) return;
        tornDown = true;
        DET_SEQ++;   /* 作废本卡所有在途回调 */
        document.removeEventListener('mh-player-gone', onPlayerGone);
        window.removeEventListener('mh:anime-progress', onWatchProg);
        window.removeEventListener('mh:anime-finished', onWatchProg);
        if (unbindPeek) { try { unbindPeek(); } catch (e) { } unbindPeek = null; }
        if (liveT) { clearInterval(liveT); liveT = 0; }
        if (osScrollT) { clearTimeout(osScrollT); osScrollT = 0; }
        if (select) {
          try { select.destroyList(); } catch (e) { }
          try { select.releaseEsc(); } catch (e) { }
        }
        if (fill && fill.dispose) { try { fill.dispose(); } catch (e) { } }
        fill = null;
        epList = null;
        if (window.MHEPLIST) { try { MHEPLIST.closePop(); } catch (e) { } }
        if (escPop) { escPop(); escPop = null; }
      }
      function startLiveTick() {
        if (liveT) return;
        if (fill) fill.liveTick();
        liveT = setInterval(function () {
          if (document.hidden) return;
          if (isStale()) { if (liveT) { clearInterval(liveT); liveT = 0; } return; }
          if (fill) fill.liveTick();
        }, 1800);
      }
      function close(fromBtn) {
        if (done) return;
        /* 停靠播放器时（stacked 与非 stacked 一致），关闭只关左页：摘下左卡片，
           播放器留在全宽继续播；所有监听/定时器/peek/fill 当场收尾，不再依赖
           mh-player-gone；只留一个轻闭包等播放器真正关闭时摘掉宿主壳。 */
        if (!leftClosed && window.MHPLAYER && MHPLAYER.isDockedIn
            && MHPLAYER.isDockedIn(wrap)) {
          leftClosed = true;
          if (CARD.closeDrawer) CARD.closeDrawer(wrap);
          if (S.close === close) S.close = null;
          if (cardBox && cardBox.parentNode) cardBox.parentNode.removeChild(cardBox);
          teardown();
          unbindHostGone = armHostGone(wrap);
          if (MHPLAYER.cardClosed) MHPLAYER.cardClosed();
          if (MHPLAYER.watchLayout) MHPLAYER.watchLayout();
          if (fromBtn) pushDetailUndo();
          return;
        }
        done = true;
        closed = true;
        if (CARD.closeDrawer) CARD.closeDrawer(wrap);
        teardown();
        /* 顺序：先停播放器（quit → join → 销毁视频子窗），再拆卡片。
           反了的话子窗还挂在已销毁的父窗上，关应用时会崩。 */
        /* 只收“停在这张详情卡里”的播放器；它可能已经被搜索页接管了。
           从标签页叠上来的详情只退一层：播放器交还给下面的标签页继续播。 */
        if (window.MHPLAYER && MHPLAYER.isDockedIn && MHPLAYER.isDockedIn(wrap)) {
          MHPLAYER.close();
        }
        if (stacked && opts.below && opts.below.isConnected) pageIn(opts.below);
        if (S.close === close) {
          if (stacked && prevClose) { S.close = prevClose; S.dir = prevDir; }
          else S.close = null;
        }
        if (fromBtn && !leftClosed) pushDetailUndo();
        
        if (stacked) {
          if (OSON) detLeave();
          if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
        } else {
          MHMOTION.leave(wrap, function () {
            
            if (OSON) detLeave();
            if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          });
        }
      }
      S.close = close;
      unbindPeek = window.MHPEEK ? MHPEEK.attach(wrap) : null;
      if (window.MHPEEK && MHPEEK.syncTog) MHPEEK.syncTog(wrap);
      (function wireFactsTog() {
        var factsTog = wrap.querySelector('[data-pd-facts-tog]');
        var dlLeft = wrap.querySelector('.dlleft');
        if (factsTog && dlLeft) {
          factsTog.onclick = function () {
            if (wrap.classList.contains('pd-split')) {
              if (CARD.toggleFactsDrawer) CARD.toggleFactsDrawer({ s: s, wrap: wrap });
              return;
            }
            var open = dlLeft.classList.toggle('pd-facts-open');
            var ch = factsTog.querySelector('i');
            if (ch) ch.innerHTML = open ? (window.ICON ? ICON.svg('chevron-up', 16) : '') : (window.ICON ? ICON.svg('chevron-down', 16) : '');
          };
        }
      })();
      /* 剧集行：单击 = 选中（给删除用），按住拖动 = 批量划选，双击 = 播放 / 在线播放。
         单击与双击由下面那套 185ms 分发器统一判定，wireBrush 只管划选。 */
      var epList = wrap.querySelector('.eplist');
      /* 基础编号占位行（在库未下载、真实线路未回）：点它提示加载中，不报错不卡死。 */
      if (epList) epList.addEventListener('click', function (ev) {
        var ph = ev.target && ev.target.closest && ev.target.closest('[data-ph]');
        if (ph) { ev.stopPropagation(); if (toast) toast('线路加载中，请稍候…'); }
      }, true);
      var delBtn = wrap.querySelector('[data-a="del"]');
      var epModeBtn = wrap.querySelector('[data-a="epmode"]');
      var epAllBtn = wrap.querySelector('[data-a="epall"]');
      var epCancelBtn = wrap.querySelector('[data-a="epcancel"]');
      var bgmUrl = '', bgmSid = 0;
      var select = SELECT.create({
        s: s, wrap: wrap, epList: epList,
        delBtn: delBtn, epModeBtn: epModeBtn, epAllBtn: epAllBtn,
        epCancelBtn: epCancelBtn,
        isOSON: function () { return OSON; },
        detScrollBox: detScrollBox,
        paintAirBadge: function () { fill.paintAirBadge(); }
      });
      function makeFill() {
        return FILL.create({
          s: s, wrap: wrap, haveEps: haveEps, missing: missing,
          bindResearch: function (scope) { return bindResearch(scope); },
          bindCancelDl: function (scope) { return bindCancelDl(scope); },
          isClosed: function () { return closed; },
          isInLib: function () { return inLib; },
          isStale: isStale,
          setBgm: function (url, sid) { bgmUrl = url; bgmSid = sid; }
        });
      }
      var fill = makeFill();
      var keepK = {
        s: s, wrap: wrap,
        close: close,
        isStale: isStale,
        isOSON: function () { return OSON; },
        detOpen: function () { detOpen(); },
        paintLocalEps: function () { select.paintLocalEps(); },
        getInLib: function () { return inLib; },
        setInLib: function (v) { inLib = v; },
        setFinBtnHidden: function (h) { if (finBtn) finBtn.hidden = h; },
        setDirBtnHidden: function (h) { if (dirBtn) dirBtn.hidden = h; }
      };
      var finBtn = wrap.querySelector('[data-a="finished"]');
      var dirBtn = wrap.querySelector('[data-a="dir"]');
      if (finBtn) finBtn.hidden = !inLib;
      if (dirBtn) dirBtn.hidden = !inLib;
      function syncFinishedUI() {
        if (!finBtn || !ctx.completionInfo) return;
        var ci = ctx.completionInfo(s);
        finBtn.classList.toggle('on', !!ci.done);
        finBtn.setAttribute('aria-pressed', ci.done ? 'true' : 'false');
        var sp = finBtn.querySelector('span');
        if (sp) sp.textContent = ci.done ? '已看完' : '标为已看完';
        finBtn.title = ci.reason || '';
      }
      if (finBtn) {
        finBtn.onclick = function () {
          if (!ctx.toggleSeriesFinished) return;
          finBtn.disabled = true;
          Promise.resolve(ctx.toggleSeriesFinished(s)).finally(function () {
            finBtn.disabled = false;
            syncFinishedUI();
          });
        };
        syncFinishedUI();
      }

      function syncWatchUI() {
        var wi = ctx.seriesWatchInfo ? ctx.seriesWatchInfo(s) : null;
        var dd = wrap.querySelector('[data-seen-fact]');
        if (dd && wi) dd.textContent = wi.summary;
        if (playBtn && wi) playBtn.textContent = wi.playLabel;
        syncFinishedUI();
        fill.paintAirBadge();
        if (!OSON) select.paintLocalEps();
      }
      select.paintLocalEps(false);

      fill.bindFill();

      fill.paintAirBadge();
      /* 单包加载：一次 HTTP 同时预热 subject + aired 并写进 META_CACHE。必须在 fetchAired /
         prewarm 之前发起，这样 fill.fetchAired 的 loadAired 会挂到同一个 bundle（在途合并），
         预热的 aired/subject 也会命中刚填好的缓存，整条打开链路只发 1 次 bundle、0 次独立 aired/subject。 */
      var bundleP = loadBundle({ q: s.name, dir: s.dir || '', sid: bgmIdOf(s) });
      /* 详情一打开就即时预热（fill-warm + aired + 封面），不等 fetchAired 返回。
         onsrc/prepare 交给下面 detOpen(true) 对无本地集的番本来就会发的那一次，别重复。 */
      prewarm(s, 'open');
      fill.fetchAired();

      if (dirBtn) dirBtn.onclick = function () { reveal(s.dir, s.online); };
 /*：剧集 / 在线看是并列的两页，用软件自己的分段滑块切 —— 不再是一颗
         孤立白胶囊，也不再靠改按钮文字（「查源站…」/「看剧集」）来回变。 */
      var OSON = false;
      var andetSeg = wrap.querySelector('[data-andetseg]');
      function detSegOn(on) {
        Array.prototype.forEach.call(andetSeg.querySelectorAll('button'), function (b) {
          b.classList.toggle('on', (b.getAttribute('data-osw') === 'online') === on);
        });
        if (window.SEG) SEG.sync(andetSeg);
      }
      function detRestore() {
        var wasOnline = OSON;
        OSON = false;
        detSegOn(false);
        var host = wrap.querySelector('[data-osh]');
        if (host && host.parentNode) host.parentNode.removeChild(host);
        /* 在线看那一页把番名 / 源站事实表 / 简介搬进了卡片
           （onsrcHoist 的 data-slot-*）。它们已经不在 host 里，host 被摘掉收不走 ——
           必须在这里清，否则切回剧集会剩一张源站事实表挂在本地页。 */
        ['src', 'name', 'facts', 'desc'].forEach(function (k) {
          var slot = wrap.querySelector('[data-slot-' + k + ']');
          if (slot) slot.innerHTML = '';
        });
        syncPlayBtn();
        /* 集数还原成本地那份（在线看时被 onsrc 改成源站的集数） */
        var cnt = wrap.querySelector('[data-dlrn-count]');
        if (cnt) cnt.textContent = cnt.getAttribute('data-local') || ('共 ' + s.count + ' 集');
        var listEl = wrap.querySelector('.eplist');
        var fillBox = wrap.querySelector('[data-fillbox]');
        if (listEl) listEl.hidden = false;
        /* 在线看时收起来的「去搜索挑一个源」跟着回来（见 detOpen）。 */
        var goLocal = wrap.querySelector('.andgo');
        if (goLocal) goLocal.hidden = false;
 /*：原来 !!getAttribute('data-empty') 恒 false，空的补齐面板被
           放出来，切回剧集就多一条灰色空条。空的一律收起来。 */
        if (fillBox) fillBox.hidden = !String(fillBox.innerHTML || '').trim();
        wrap.classList.remove('osing');
        var ck = wrap.querySelector('[data-card-keep]');
        if (ck) ck.hidden = false;
        /* 切回本地：连续列表重新挂载并定位到上次观看附近；前 4 集直接回到顶部。 */
        var mb = detScrollBox();
        if (mb) mb.scrollTop = 0;
        select.paintLocalEps(true);
        /* 从「在线看」手动切回「剧集」：列表沿横向轴轻入，与滑块方向一致（首次打开不播）。 */
        if (wasOnline && listEl && window.ANIM && ANIM.paneIn) {
          ANIM.paneIn(listEl, { axis: 'x', dir: -1 });
        }
      }
      /* 滚动容器随布局变：双栏时是右栏 .dlrightbody；播放器打开或手机窄屏详情里
         .dlrightbody 被设成 overflow:visible，真正滚动的是外层 .mbody。 */
      function detScrollBox() {
        if (wrap.classList.contains('pd-split')) return wrap.querySelector('.mbody');
        var rb = wrap.querySelector('.dlrightbody');
        if (rb) {
          var oy = window.getComputedStyle ? window.getComputedStyle(rb).overflowY : '';
          if (oy === 'auto' || oy === 'scroll') return rb;
        }
        return wrap.querySelector('.mbody') || rb || null;
      }
      function detLeave() {
        if (!OSON) return;
        var host = wrap.querySelector('[data-osh]');
        if (host && host._onsrcQuit) host._onsrcQuit();   /* quit → detRestore */
        else detRestore();
      }
      function detOpen(first) {
        if (OSON) return;
        OSON = true;
        select.setSelMode(false);
        /* 卡面「立即播放」或左栏「继续观看」没本地时走这里：只自动播目标集一次；
           用户之后手动切回在线看不重复自动播。 */
        var autoPlay = !!(opts && opts.autoPlay);
        var resumeEp = Number(opts && opts.resumeEp) || 0;
        var resumeStart = Number(opts && opts.resumeStart) || 0;
        if (opts) { opts.autoPlay = false; opts.resumeEp = 0; opts.resumeStart = 0; }
        detSegOn(true);
        var b = wrap.querySelector('[data-a="onsrc"]');
        /* 骨架的 minH 要按真正的滚动区算，否则在线看页比视口矮时滚不到位 */
        var box = detScrollBox();
        var listEl = wrap.querySelector('.eplist');
        var fillBox = wrap.querySelector('[data-fillbox]');
        var host = box.querySelector('[data-osh]');
        if (!host) {
          host = document.createElement('div');
          host.className = 'anosrchost';
          host.setAttribute('data-osh', '1');
          if (listEl && listEl.parentNode) listEl.parentNode.insertBefore(host, listEl);
          else box.appendChild(host);
        }
 /* ★ （「从剧集切换到在线看会瞬间删一下」）：
           以前这里先把剧集列表 hidden，然后**等源站搜索回来**才建内容 ——
           这 1.2 秒（被限流时能到 20 秒）卡片是空的，看起来像整块被删掉。
           现在先把占位摆进去，列表再收；等真内容到了 onsrcEmbed 会整体换掉。
 ★ （「这边的移动要等到下方选集读出来才挪到图示位置」）：
           占位改成**和真面板同一套结构**的骨架（信息卡 + 三点），摆进去就立刻把这一屏
           送到番剧信息卡（留 8px 缝）—— 不用等选集，点完当场就在该在的位置。 */
        if (!host.childNodes.length) {
          onsrcSkeleton(host, {
            title: s.name, label: s.name, coverSrc: covSrc, compact: true,
            note: '正在打开在线看…',
            /* 只占本地列表那么高，不拿整卡高度撑满 —— 撑满会让标题/事实表/集数
               在切换瞬间整体位移，WebView2 刷不出新帧就留残影。 */
            minH: listEl ? listEl.offsetHeight : box.clientHeight
          });
          /* 摆好就滚：量位置会强制一次布局，不用等下一帧（无头下 rAF 也未必发）。
             播放器打开后的竖版卡不滚 —— 要的是封面/信息留在首屏，
             把源信息条滚到顶部等于又把它藏起来。 */
          /* 切换时也瞬时钉到信息卡：和切回剧集同一口径，避免平滑滚动 + 重排
             同时发生把文字拖出残影。首次 true 的语义保留，后续也走同一条。 */
          osScrollT = setTimeout(function () {
            osScrollT = 0;
            if (!OSON || !host.parentNode || isStale()) return;
            if (wrap.classList.contains('pd-split')) return;
            onsrcScrollToHost(host, null, true);
          }, 16);
        }
        if (listEl) listEl.hidden = true;
        if (fillBox) fillBox.hidden = true;
        if (!first && window.ANIM && ANIM.paneIn) {
          ANIM.paneIn(host, { axis: 'x', dir: 1 });
        }
        /* ★ 「在线看你跳出这个剧集才有的搜索源干啥？」
           `.andgo`（这部还没下载 → 去搜索挑一个源）说的是**本地那一页**的事，
           在线看页里不该出现。它和 eplist 同住 .dlrightbody，所以要单独收。 */
        var goLocal = wrap.querySelector('.andgo');
        if (goLocal) goLocal.hidden = true;

        b.disabled = true;
        select.destroyList(true);
        /* 落点已经在上面那一帧滚过了（骨架撑住了高度）；真内容回来时 load() 会再
           校一次，差几像素就补几像素，不来回跳。 */
 /* （「本来剧集和在线看是并列的…这边的你还整了个返回
           有点搞笑」）：上面那条「剧集 | 在线看」滑块就是返回入口，不再单独给按钮。 */
        /* 库里存过 sid + source 就直达这一条：名字被改过也能开，
           不用靠「按番名重搜」碰运气。没有 source 的老记录才回落到搜索。 */
        onsrcByName(s.name, host, detRestore,
          { dir: s.dir, compact: true,
            keepable: true,
            autoPlay: autoPlay, resumeEp: resumeEp, resumeStart: resumeStart,
            sid: s.sid || '', source: s.source || '', cover: s.cover || '',
            subject: s.subject || '',
            title: s.name, desc: s.desc || '', year: s.year || '',
            kind: s.kind || '', status: s.status || '',
            onKeepChange: function (kept) {
              s._unkept = !kept;
              inLib = kept || (!s.online && !!s.dir);
              if (finBtn) finBtn.hidden = !inLib;
              if (dirBtn) dirBtn.hidden = !inLib;
              CARD.syncKeepBtn(keepK);
            },
            onLocalRemoved: function (mode) { CARD.handleLocalRemoved(keepK, mode); },
            onMeta: function (m) {
              if (!m) return;
              var dirty = false;
              ['desc', 'year', 'kind', 'status'].forEach(function (k) {
                if (!s[k] && m[k]) { s[k] = m[k]; dirty = true; }
              });
              if (dirty && inLib && s.online && s.name) {
                post('/api/anime/online/keep', {
                  name: s.name, sid: s.sid || '', source: s.source || '',
                  cover: s.cover || '', year: s.year || '', kind: s.kind || '',
                  status: s.status || '', desc: s.desc || '',
                  eps: Number(s.count || 0), on: true
                }).catch(function () { });
              }
            },
            /* 在线看是卡里的默认页：按 Esc 直接关整张卡，不再先退回「剧集」
               （「esc 居然先转到剧集再按一次才退出」）。 */
            onEsc: close })
          .then(function (found) {
            if (isStale()) return;   /* 已经切到别的番 / 关掉了：丢弃旧响应，不写 DOM */
            b.disabled = false;
            if (!found) { detLeave(); return; }  /* 源站没这一部：别留一页骨架 */
            /* 真内容已经 hoist 进卡片，这时才切在线看版式：
               本地标题/事实表/简介一路留在原位，最后一次性换掉，不再先空后填。 */
            wrap.classList.add('osing');
            var ck = wrap.querySelector('[data-card-keep]');
            if (ck) ck.hidden = true;
            syncPlayBtn();
          });
      }
      CARD.bindKeep(keepK);
      if (CARD.refreshKeep) CARD.refreshKeep(keepK);
      andetSeg.addEventListener('click', function (ev) {
        var b = ev.target.closest && ev.target.closest('button[data-osw]');
        if (!b || b.disabled) return;
        if (b.getAttribute('data-osw') === 'online') detOpen();
        else detLeave();
      });
      if (window.MHPEEK && MHPEEK.wireDefaultBtn) MHPEEK.wireDefaultBtn(wrap);
      if (window.MHPEEK && MHPEEK.syncTog) MHPEEK.syncTog(wrap);
      CARD.wireLinks({
        s: s, wrap: wrap,
        getBgmUrl: function () { return bgmUrl; },
        openTagPick: openTagPick,
        isStale: isStale
      });
      var playBtn = wrap.querySelector('[data-a="play"]');
      function syncPlayBtn() {
        if (!playBtn) return;
        var wi = ctx.seriesWatchInfo ? ctx.seriesWatchInfo(s) : null;
        var can = OSON ? true : !!first;
        playBtn.disabled = !can;
        playBtn.title = can ? '' : '还没有可播的集（下载中）';
        if (wi) playBtn.textContent = wi.playLabel;
      }
      playBtn.onclick = function () {
        if (OSON) {
          var osHost = wrap.querySelector('[data-osh]');
          var osTarget = osHost && (
            osHost.querySelector('[data-oseps] .eprow.nextup[data-ep]')
            || osHost.querySelector('[data-oseps] .eprow.last[data-ep]')
            || osHost.querySelector('[data-oseps] .eprow[data-ep]')
          );
          if (osTarget) { osTarget.click(); return; }
        }
        var wi = ctx.seriesWatchInfo ? ctx.seriesWatchInfo(s) : null;
        var targetPath = (wi && wi.resumeEp && wi.resumeEp.path) || first;
        var targetStart = (wi && wi.resumeStart) || 0;
        if (!targetPath) return;
        var allEps = s.eps || [];
        var targetIdx = -1;
        for (var ti = 0; ti < allEps.length; ti++) {
          if (allEps[ti] && allEps[ti].path === targetPath) { targetIdx = ti; break; }
        }
        var row0 = select.ensureRow(targetIdx)
          || epList.querySelector('.eprow[data-path="' + targetPath.replace(/["\\]/g, '\\$&') + '"]')
          || epList.querySelector('.eprow[data-path]');
        if (row0) select.syncQueue(row0);
        play(targetPath, row0, targetStart);
      };
      /* 「换源」（下载中的那一行）和未下载副标题的「去搜索挑一个源」是同一个
         动作：**详情弹层留在下面**，搜索弹层盖上；番名已预填 —— 一套接线管两处。
 ★ （「点击去搜索一个源，但是 esc 或者返回不是返回图3
           的位置」）：以前这里是 close() 之后再 openFinder()，详情弹层被真的销毁了，
           所以 Esc 只能退到搜索页/首页，回不到刚才那张卡。现在按栈叠上去，
           Esc 关掉搜索层就回到原来那一屏（位置不丢）。 */
      function bindResearch(scope) {
        (scope || wrap).querySelectorAll('[data-a="research"],[data-a="gosearch"]')
          .forEach(function (b) {
            b.onclick = function () { openFinder(s.name); };
          });
      }
      bindResearch();
      /* 「取消」= 只从下载列表移除任务，绝不删硬盘文件。行上的 hash 记录要移除的任务。 */
      function bindCancelDl(scope) {
        (scope || wrap).querySelectorAll('[data-a="dlcancel"]').forEach(function (b) {
          b.onclick = function () { cancelDlTask(b); };
        });
      }
      function cancelDlTask(btn) {
        var rowEl = (btn.closest && btn.closest('.andepending')) || null;
        var hash = (rowEl && rowEl.getAttribute('data-hash'))
          || btn.getAttribute('data-hash') || '';
        if (!hash) { toast('找不到任务标识'); return; }
        var go = function () {
          post('/api/anime/task/remove', { hash: hash, files: false }).then(function (r) {
            if (!r || r.ok === false) {
              toast('取消失败：' + ((r && r.error) || '未知原因'));
              return;
            }
            if (rowEl && rowEl.parentNode) rowEl.remove();
            toast('已取消下载（文件已保留）');
            if (window.ANIDL && ANIDL.poll) { try { ANIDL.poll(); } catch (e) { /* 面板刷新失败无妨 */ } }
            try { refreshDetail(); } catch (e) { /* 刷新失败无妨 */ }
          }).catch(function (e) {
            toast('取消失败：' + ((e && e.message) || e));
          });
        };
        if (appConfirm) {
          appConfirm('取消这个下载任务？\n只会从下载列表移除，**不会删除硬盘上已下载的文件**。')
            .then(function (ok) { if (ok) go(); });
        } else { go(); }
      }
      bindCancelDl();

      startLiveTick();
      /* 从标签页叠上来的详情：先挂 pd-split 再入 DOM，避免整窗弹层背板闪一帧。 */
      var dockP = !!(stacked && window.MHPLAYER && MHPLAYER.isOpen());
      if (dockP) wrap.classList.add('pd-split');
      document.body.appendChild(wrap);
      /* 从标签页等已展开左页进入详情：继承当前左页展开/收起态，不在交互中自动收回。 */
      var keepPeek = !!(opts.below && opts.below.classList && opts.below.classList.contains('pd-peek'));
      if (dockP) MHPLAYER.dockTo(wrap, { keepOld: true, peek: keepPeek });
      /* 从标签页新开详情：纯淡入 + 首屏滚动瞬时到位，避免和骨架/滚动叠加成跳动。 */
      if (stacked) pageIn(wrap, { plain: true });
      var autoLocal = (opts && opts.autoLocal) || '';
      var autoStart = Number(opts && opts.resumeStart) || 0;
      var hasLocalEps = !!(s.eps && s.eps.length);
      if (autoLocal) {
        /* 卡面「立即播放」本地有片：先停在详情页的「剧集」页，再播第一集。
           不能在这里 detOpen()，否则左页会切到在线看。 */
        detRestore();
      } else if (opts && opts.autoPlay) {
        /* 既有语义（续播/在线起播）：autoPlay 走在线看分支自动起播，原样保留。 */
        detOpen(true);
      } else if (hasLocalEps) {
        /* 本地已有片：普通打开默认停在本地「剧集」页，零网络立即可见；
           在线看 tab 仍可点，点开时才安静加载（见 detOpen）。 */
        detRestore();
      } else {
        /* 在库未下载：先把已知集数的基础编号同步铺出来（不停在空白骨架），
           再后台打开在线看；真实线路回来由 onsrc 原位替换。 */
        paintBaseEps(epList, s);
        detOpen(true);
        /* bundle 回调：Bangumi 集标题行 + subject 元数据一次性应用（同一回调里先算好再一次写 DOM，
           避免两个独立 .then 分开闪两次）。bundleP 已在上面与 fetchAired 共享同一份缓存/在途。
           bundle 非预期（老后端/空结构）时回退各自直连，行为与旧路径完全一致。 */
        var sid0 = bgmIdOf(s);
        var applyAired = function (r) {
          if (!r || !r.ok) return 0;
          var rsid = normSid(r.sid);
          if (rsid && !bgmIdOf(s)) s.bgmSid = rsid;
          return rsid || sid0;
        };
        bundleP.then(function (b) {
          if (isStale()) return;
          var aired = b && b.aired;
          var subj = b && b.subject;
          if (aired && aired.ok) {
            var useSid = applyAired(aired);
            if (subj && subj.ok) { mergeSubjectIntoCard(wrap, s, subj); return; }
            /* aired 有、subject 缺：单补 subject（bundle 已写缓存则直接命中，0 出网） */
            loadSubject(s.name, useSid || sid0).then(function (sub) {
              if (isStale()) return;
              mergeSubjectIntoCard(wrap, s, sub);
            }).catch(function () { });
            return;
          }
          /* bundle 未带 aired → 回退各自直连（旧路径），保证老接口兜底可用 */
          loadAired({ q: s.name, dir: s.dir || '', sid: sid0 }).then(function (r) {
            if (isStale()) return;
            var s2 = applyAired(r);
            loadSubject(s.name, s2 || sid0).then(function (sub) {
              if (isStale()) return;
              mergeSubjectIntoCard(wrap, s, sub);
            }).catch(function () { });
          }).catch(function () { });
        }).catch(function () { });
      }
      if (window.SEG) { try { SEG.sync(andetSeg); } catch (e) { } }
      if (autoLocal) {
        var autoRow = epList
          ? epList.querySelector('.eprow[data-path="' + autoLocal.replace(/["\\]/g, '\\$&') + '"]')
          : null;
        if (autoRow) select.syncQueue(autoRow);
        play(autoLocal, autoRow || null, autoStart);
        opts.autoLocal = '';
        opts.resumeEp = 0;
        opts.resumeStart = 0;
      }
    }
  return { openDetail: openDetail, refreshDetail: refreshDetail, prewarm: prewarm };
  };
})();
