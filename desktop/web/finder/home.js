/** 动画库子模块：finder/home.js（从 anime-finder.js 拆分）：发现页四块榜单、数据预取与缓存。 */
window.MHFINDER_HOME = function (C) {
  'use strict';

  /* 外层服务 C 是 MHANIME_FINDER 工厂级只传一次的启动上下文 {api, post}；
     mount(C) 里的 C 才是每次打开弹层的实例上下文（同名遮蔽是有意的）。
     本服务闭包里的 SEASON / SHELF / TOPIC_SUBS / WARMED / SHELF_TRIES 只创建一次，
     启动预取（DOMContentLoaded / mh:tabchange）也只挂一次。 */
  var api = C.api, post = C.post;

    /* ---------------- 本季在播（季度追番） ----------------
       「此页面上面是固定好的搜索栏和四大分类选项，下面是季度追番和
       推荐番等功能的组装地，目前先有季度追番」——「此页面」指的是**搜索页**：
       打开搜索弹层先看到「今天在播」，搜一下才换成结果。
       数据是 Bangumi 的放送表（7 天），缓存 6 小时（后端 anime.season_calendar）。 */
    var SEASON = { loaded: false, days: [], at: '', week: false, busy: false,
                   fail: '', via: '' };

    /* 三个榜（推荐 / 经典 / 排行），跨次打开复用，不每次进来都等 Bangumi。
       stale = 这份是盘上的旧数据，后端正在后台重取（见 fetchShelf 的补取）。 */
    var SHELF = { loaded: false, busy: false, at: '', quartersOn: false, fail: '',
                  stale: false, top: {}, classic: {}, recommend: {} };

    /* ---------------- 发现页的数据：软件一打开就取 ----------------
 ★ （「首次要加载，也就是正在取 bangumi…我前面并不远的
       改动要求软件一旦打开，就把所有需要准备的东西加载好，显然此处没做到」）。
       以前放送表和三个榜都要**点开搜索页**才发请求，于是第一次进去四块里三块是空的，
       行尾只剩一句被截断的「正在取」。现在页面一起来就在后台取（anime.js 加载时调
       warmTopic），进面板直接有内容；面板开着时靠 TOPIC_SUBS 通知它重画，关掉退订。 */
    var TOPIC_SUBS = [];
    var WARMED = false;

  /* ---- 搜索页的"首页"：四个模块定义（推荐番 / 经典老番 / 评分排行 / 季度追番）。 */

      var MODS = [
        { k: 'season', title: '季度追番', desc: '本周在播 · 按天看' },
        { k: 'recommend', title: '推荐番', desc: '近两年 · 按收藏人数' },
        { k: 'classic', title: '经典老番', desc: '5 年前 · 按收藏热度' },
        { k: 'top', title: '评分排行', desc: 'Bangumi 全站 TOP', dyn: true }
      ];

      function modOf(k) {
        for (var i = 0; i < MODS.length; i++) if (MODS[i].k === k) return MODS[i];
        return { title: '', desc: '' };
      }

      function todayIdx() {
        var d = new Date().getDay();   // 0=周日
        return (d + 6) % 7;            // 0=周一
      }

      /** 一块的数据 + 三样状态：items（有几条）/ loading（还在取）/ tip（取不到的原因）。
          行尾那句 `sub` 只在**真拿到东西**时写，加载中交给三点动画 ——
          以前写「正在取…」，窄窗口下被截成「正在取」，看着像坏了。 */
      function modData(k) {
        if (k === 'season') {
          var d = SEASON.days[todayIdx()] || SEASON.days[0];
          return {
            items: (d && d.items) || [],
            loading: !d && !SEASON.loaded && !SEASON.fail,
            tip: d ? '' : (SEASON.fail || ''),
            sub: d ? ((d.cn || '') + ' · ' + ((d.items || []).length) + ' 部')
              : (SEASON.fail ? '取不到放送表'
                 : (SEASON.loaded ? '今天没有放送记录' : ''))
          };
        }
        var g = SHELF[k] || {}, items = g.items || [];
        return {
          items: items,
          loading: !items.length && !SHELF.loaded && !SHELF.fail,
          tip: items.length ? '' : (SHELF.fail || ''),
          /* 取回来了但一条没有（断网 / Bangumi 抽风）→ 写清原因，别永远「正在取」 */
          sub: items.length ? (items.length + ' 部')
            : (SHELF.fail ? '取不到榜单' : (SHELF.loaded ? '暂时没有内容' : ''))
        };
      }

  /* ---------------- 发现页的两份数据（软件启动就取） ----------------
 ★ 见文件顶部 SHELF 下面那段。这里只有一件事 —— 把「谁在等」通知出去；
     面板关掉会自己退订（openFinder 的 close），所以重画回调不会打到已摘掉的树上。 */
  function topicNotify() {
    TOPIC_SUBS.slice().forEach(function (fn) { fn(); });
  }

 /*：连不上时如实给原因（ok:false），别让三点一直转。 */
  function fetchSeason() {
    if (SEASON.loaded || SEASON.busy) return;
    SEASON.busy = true;
    SEASON.fail = '';
    api('/api/anime/season').then(function (r) {
      SEASON.busy = false;
      SEASON.days = (r && r.days) || [];
      SEASON.at = (r && r.at) || '';
 /* ★ 没 VPN 时后端会退到 AniList 那份（只有原名、没有中文名）。
         这件事要让人看得见，否则用户会以为"番名怎么变成日文了"。 */
      SEASON.via = (r && r.via) || '';
      SEASON.fail = (r && r.ok === false) ? (r.error || '取不到放送表') : '';
      SEASON.loaded = true;
      topicNotify();
    }).catch(function () {
      SEASON.busy = false;
      SEASON.loaded = false;      /* 不留"已加载"的假账：下次进面板会再试 */
      SEASON.fail = '取不到放送表（后端没响应）';
      topicNotify();
    });
  }

 /* ★ （「首次加载得等不少时间…不符合观感，让新用户认为
     卡住了」）：后端现在把盘上的旧榜单**立刻**给出来（stale=true），新数据在后台取。
     这里只补一件事 —— 隔一拍再问一次，取到新的换上去；问满三次就停，不再打扰。
     没有这个补取，用户要等到下次打开才能看到新榜单。 */
  var SHELF_TRIES = 0;

  function ensureShelfBuckets(grp) {
    if (!grp || !Array.isArray(grp.items)) return { items: [], quarters: [], years: [] };
    if (Array.isArray(grp.quarters) && Array.isArray(grp.years)) return grp;
    var qB = {}, yB = {};
    grp.items.forEach(function (it) {
      var d = String((it && it.date) || '');
      var ql = '日期未定';
      if (d.length >= 7 && d.charAt(4) === '-') {
        var y = parseInt(d.slice(0, 4), 10), m = parseInt(d.slice(5, 7), 10);
        if (y && m) ql = y + ' 年 ' + (m <= 3 ? 1 : m <= 6 ? 4 : m <= 9 ? 7 : 10) + ' 月番';
      }
      (qB[ql] || (qB[ql] = [])).push(it);
      var yl = d.length >= 4 ? (d.slice(0, 4) + ' 年') : '年份未定';
      (yB[yl] || (yB[yl] = [])).push(it);
    });
    var toList = function (obj) {
      return Object.keys(obj).sort(function (a, b) {
        return b.localeCompare(a, undefined, { numeric: true });
      }).map(function (label) { return { label: label, items: obj[label] }; });
    };
    return { items: grp.items, quarters: toList(qB), years: toList(yB) };
  }

  function fetchShelf(again) {
    if (SHELF.busy) return;
    if (SHELF.loaded && !again) return;
    if (again && SHELF_TRIES >= 3) return;
    if (again) SHELF_TRIES++;
    SHELF.busy = true;
    SHELF.fail = '';
    api('/api/anime/shelf').then(function (r) {
      SHELF.busy = false;
      var g = (r && r.groups) || {};
      if (g.top || g.classic || g.recommend) {
        ['top', 'classic', 'recommend'].forEach(function (k) {
          SHELF[k] = ensureShelfBuckets(g[k]);
        });
      }
      SHELF.at = (r && r.at) || SHELF.at;
      /* partial：后端还在取或只取到一部分，和 stale 一样继续补取，别停在半空。 */
      SHELF.stale = !!(r && (r.stale || r.partial));
      if (!SHELF.stale) SHELF_TRIES = 0;   /* 拿到新的：下次过期重新计三次 */
      SHELF.fail = (r && r.ok === false) ? (r.error || '取不到榜单') : '';
      SHELF.loaded = true;
      topicNotify();
      if (SHELF.stale) setTimeout(function () { fetchShelf(true); }, 2500);
    }).catch(function () {
      SHELF.busy = false;
      SHELF.loaded = false;       /* 同上：下次进面板会再试 */
      SHELF.stale = false;
      SHELF.fail = '取不到榜单（后端没响应）';
      topicNotify();
    });
  }

  /* 「季度分隔」这个开关存在 config 里，和榜单一起预取 —— 模块页第一次打开就按对的粒度分组。 */
  function fetchQuarters() {
    if (SHELF.cfgOk) return;
    (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (r) {
      SHELF.quartersOn = !!((r && r.config) || {}).animeQuarters;
      SHELF.cfgOk = true;
      topicNotify();
    }).catch(function () { /* 读不到就按「关」画，下次进面板再问 */ });
  }

  function warmTopic() {
    if (WARMED) return;
    WARMED = true;
    fetchQuarters();
    fetchSeason();
    fetchShelf();
  }

  /** 上一次没取到：点模块就地重来，不用退出去再进。 */
  function retryTopic(k) {
    if (k === 'season') { SEASON.loaded = false; SEASON.fail = ''; fetchSeason(); return; }
    SHELF.loaded = false;
    SHELF.fail = '';
    fetchShelf();
  }

  /** 模块页「重试」：把补取计数清零后立刻重取一次（保留原 SHELF_TRIES=0 语义）。 */
  function retryShelf() {
    SHELF_TRIES = 0;
    fetchShelf(true);
  }

  /** 「季度分隔」开关：写回配置，重画由调用方（topic.showGroup）负责。 */
  function toggleQuarters() {
    SHELF.quartersOn = !SHELF.quartersOn;
    post('/api/config', { animeQuarters: SHELF.quartersOn }).catch(function () {
      /* 静默：季度开关没落盘只影响下次打开，当前视图照常切 */
    });
  }

  function subscribe(fn) {
    if (TOPIC_SUBS.indexOf(fn) < 0) TOPIC_SUBS.push(fn);
  }
  function unsubscribe(fn) {
    var i = TOPIC_SUBS.indexOf(fn);
    if (i >= 0) TOPIC_SUBS.splice(i, 1);
  }
  function season() { return SEASON; }
  function shelf() { return SHELF; }

  function mount(C) {
    'use strict';
    var S = C.S;
    var esc = C.esc, escAttr = C.escAttr;
    var listEl = C.listEl, mbodyEl = C.mbodyEl;
    var errBox = C.errBox, filtersEl = C.filtersEl, worksEl = C.worksEl;
    var afsubEl = C.afsubEl, pageBar = C.pageBar;
    var HOME_SHELF = null;
    var HOME_SCROLL = 0;

      function stashHomeShelf() {
        var shelf = listEl.querySelector(':scope > .shelf');
        if (!shelf) return;
        HOME_SHELF = shelf;
        if (mbodyEl) HOME_SCROLL = mbodyEl.scrollTop || 0;
        if (shelf.parentNode) shelf.parentNode.removeChild(shelf);
      }

      /** 首页那一横排小封面：**点单张 = 直接搜这部**（「这些缩略图不能直接点吗？」）。
          点整块标题/空白 = 进模块。
          `w` 给 320 而不是 200：`/api/anime/pic` 对 >200 的请求走 480 那份，
          所以大图和小图是**同一个磁盘缓存**，只是取回来的够不够铺满那一格。
          200 在高 DPI（本机 1.8）下铺 130px 的格子会被放大，看着就是糊的。

          2026-12-01：这里只出空格子，图片交给下面的排队器按「第 k 张」轮转取。
          原因见 queueStripCovers 的注释。 */
      function stripHtml(items) {
        var take = (items || []).slice(0, 10);
        if (!take.length) return '';
        return take.map(function (it) {
          /* 榜单条目只有 `date`（YYYY-MM-DD），没有 `year`；点封面时要把
             年份带给选源，否则同名 IP 的总集篇/剧场版会把正片顶掉。 */
          var yr = it.year || (it.date ? String(it.date).slice(0, 4) : '');
          /* BGM subject id 是作品身份：源站标题叫「刀剑神域2」「总集篇」都无所谓，
             选源按这个 id 落缓存，下次不用再赌标题。 */
          var subj = it.id || it.subject || '';
          return '<span class="stripcell" data-sname="' + escAttr(it.name) + '"'
            + ' data-year="' + escAttr(yr) + '"'
            + ' data-kind="' + escAttr(it.kind || '') + '"'
            + ' data-subject="' + escAttr(subj) + '"'
            + ' data-jp="' + escAttr(it.jp || it.name || '') + '"'
            + ' data-cover="' + escAttr(it.cover || '') + '"'
            + ' data-score="' + escAttr(it.score || '') + '"'
            + ' title="' + escAttr('搜这部：' + it.name) + '">'
            + '<span class="stripcap">' + esc(it.name) + '</span></span>';
        }).join('');
      }

      /* 契约：服务端图片闸门为 8 路，四块封面若顺序并发会被第一块占满。
         按「第 k 张」全局轮转派发：每块先亮出前几张，闸门仍保持 8 路并发。 */
      /* 远程封面走服务端 8 路闸门；预置静态封面（/prebaked/...）是 Pages 静态文件，
         没有闸门限制，并发放宽到 24，首屏 40 张两三轮就能铺满。 */
      var CV_MAX = 8, CV_STATIC_MAX = 24, CV_ACTIVE = 0, CV_Q = [];

      function queueStripCovers(block, row) {
        if (!block) return;
        var strip = block.querySelector('.srowstrip');
        if (!strip) return;
        /* 只给「当前横向可视区」排封面：四块 × 10 张一起发，8 路闸门会被
           首屏外的图占满。用户横向滚动时再把新露出的格子入队。 */
        function fill() {
          var sr = strip.getBoundingClientRect();
          var cells = strip.querySelectorAll('.stripcell[data-cover]');
          /* 面板还没显示 / 宽度为 0：先取前 4 张，等它真正可见时会重画再补。 */
          if (sr.width < 10) {
            for (var k = 0; k < cells.length && k < 4; k++) {
              var uk = cells[k].getAttribute('data-cover');
              if (!uk) { cells[k].classList.add('fail'); cells[k].removeAttribute('data-cover'); continue; }
              cells[k].removeAttribute('data-cover');
              CV_Q.push({ cell: cells[k], url: uk, row: row | 0, idx: k });
            }
            pumpCovers();
            return;
          }
          for (var i = 0; i < cells.length; i++) {
            var cell = cells[i];
            var cr = cell.getBoundingClientRect();
            var visible = cr.right > sr.left - 80 && cr.left < sr.right + 80;
            if (!visible) continue;
            var u = cell.getAttribute('data-cover');
            if (!u) { cell.classList.add('fail'); cell.removeAttribute('data-cover'); continue; }
            cell.removeAttribute('data-cover');
            CV_Q.push({ cell: cell, url: u, row: row | 0, idx: i });
          }
          pumpCovers();
        }
        fill();
        if (!strip._cqBound) {
          strip._cqBound = 1;
          strip.addEventListener('scroll', fill, { passive: true });
        }
      }

      function pumpCovers() {
        if (CV_Q.length > 1) CV_Q.sort(function (a, b) { return (a.idx - b.idx) || (a.row - b.row); });
        for (var qi = 0; qi < CV_Q.length;) {
          var job = CV_Q[qi];
          /* 上限按当前任务自己的档位取（静态 24 / 远程 8），不能拿排序前的队首去算。 */
          var cap = (job && String(job.url || '').charAt(0) === '/') ? CV_STATIC_MAX : CV_MAX;
          if (CV_ACTIVE >= cap) { qi += 1; continue; }
          CV_Q.splice(qi, 1);
          if (!job.cell || !job.cell.isConnected) continue;
          startCover(job);
        }
      }

      function startCover(job) {
        CV_ACTIVE++;
        var done = false;
        var img = document.createElement('img');
        img.className = 'cvimg';
        img.alt = '';
        img.decoding = 'async';
        function fin(ok) {
          if (done) return;
          done = true;
          if (ok) {
            job.cell.classList.add('ok');
            img.classList.add('ok');
          } else {
            job.cell.classList.add('fail');
          }
          CV_ACTIVE = Math.max(0, CV_ACTIVE - 1);
          pumpCovers();
        }
        img.onload = function () { fin(true); };
        img.onerror = function () { fin(false); };
        /* 上游挂住时别永久占着 8 路里的一个名额。正常图片几百毫秒就回来了。 */
        setTimeout(function () { fin(false); }, 20000);
        /* 预置静态封面直接给同源路径（浏览器原生并发 + 缓存）；远程封面仍走 /api/anime/pic 缩放。 */
        img.referrerPolicy = 'same-origin';
        if (job.idx < 4) img.fetchPriority = 'high';
        var dprH = (typeof window !== 'undefined' && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1;
        img.src = mhAnimeCoverSrc(job.url, dprH >= 1.5 ? 800 : 400);
        job.cell.appendChild(img);
        if (img.complete && img.naturalWidth > 0) fin(true);
      }

      /** 数据还没回来时那一横排：10 个空心封面格子（灰底扫光由 .stripcell::after 画），
          和真封面同尺寸 —— 数据一到只换内容，行高不跳。 */
      function skelStrip() {
        var h = '';
        for (var i = 0; i < 10; i++) h += '<span class="stripcell"></span>';
        return h;
      }

 /* ★ （「首次打开只有季度是有缩略图，下面的通通不显示，
         但是点击更多内容后退出一两次，出来就发现几乎都加载完毕了，这会对用户造成
         误导。我需要缩略图是加载到哪显示到哪」）：
         以前这里每次都 `listEl.innerHTML = …` 整页重画。可是季度表比榜单先回来，
         于是第一次只画了季度那 10 张，榜单回来时**整页连同已经在加载的封面一起
         销毁重建** —— 40 张图同时重新排队，第一块又把 6 条连接占满，下面三块
         十几秒都是空的。
         现在逐块比签名：数据没变的块（含里面正在飞的 img）一个字节都不动，
         只有新数据的那块才换。视觉上就是从上往下一路亮下来。 */
      function shelfSig(m, d) {
        return m.k + '|' + d.sub + '|' + (d.loading ? 'L' : '') + '|' + (d.tip || '') + '|'
          + (d.items || []).slice(0, 10).map(function (x) { return x.cover || ''; }).join(',');
      }

      function shelfBlock(m, d) {
        var el = document.createElement('div');
        el.className = 'shelfblock';
        el.setAttribute('data-mod', m.k);
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        /* 行尾：有数就写「100 部」，加载中挂三点，取不到写一句短的（全文进 title） */
        var tail = d.sub
          ? '<em class="srowsub"' + (d.tip ? ' title="' + escAttr(d.tip) + '"' : '') + '>'
            + esc(d.sub) + '</em>'
          : (d.loading ? dotsHtml() : '');
        el.innerHTML = '<span class="srowhead"><b>' + m.title + '</b>'
          + '<span class="srowdesc">' + (m.dyn
            ? (m.desc + ' ' + ((d.items || []).length || '…'))
            : m.desc) + '</span>'
          + tail
          + '<i class="srowgo">›</i></span>'
          + '<span class="srowstrip' + (d.items.length ? ''
            : (d.loading ? ' is-loading' : ' is-empty')) + '"'
          + (d.loading ? ' aria-busy="true"' : '') + '>'
          + (d.items.length ? stripHtml(d.items) : (d.loading ? skelStrip() : ''))
          + '</span>';
        return el;
      }

      function paintHome() {
        /* 「发现」标题行连那句提示一起删掉 —— 首页直接就是三张榜 */
        var shelf = listEl.querySelector('.shelf');
        if (!shelf) {
          listEl.innerHTML = '<div class="shelf"></div>';
          shelf = listEl.querySelector('.shelf');
        }
        MODS.forEach(function (m, mi) {
          var d = modData(m.k);
          var sig = shelfSig(m, d);
          var old = shelf.querySelector('[data-mod="' + m.k + '"]');
          if (old && old.getAttribute('data-sig') === sig) return;
          var el = shelfBlock(m, d);
          el.setAttribute('data-sig', sig);
          if (old && old.parentNode) old.parentNode.replaceChild(el, old);
          else shelf.appendChild(el);
          queueStripCovers(el, mi);
        });
        /* 四块都入队后再开闸：按 idx 轮转，第一轮四块各取 1 张，避免第一块
           的 10 张先把 8 路占满。 */
        pumpCovers();
      }

      function showHome() {
        C.search.osTearDown(true);
        S.PREV_TOPIC = null;
        S.TOPIC_STASH = null;
        S.RES_Q = '';                    /* 回首页后同一关键词再搜要重新取结果 */
        var wasOnHome = (S.TOPIC === 'home' && S.VIEW.mode === 'home');
        S.TOPIC = 'home'; S.VIEW.mode = 'home';
        C.search.setMode(null);                 /* 主题页跟两种搜索方式无关：两颗都不高亮 */
        C.afHeadForResult(false);        /* 主题页没有「返回」，也不显示站外入口 */
        if (errBox) { errBox.hidden = true; errBox.innerHTML = ''; }
        if (filtersEl) filtersEl.hidden = true;
        if (worksEl) worksEl.hidden = true;
        if (afsubEl) afsubEl.hidden = true;
        if (pageBar) { pageBar.hidden = true; pageBar.innerHTML = ''; }
        listEl.hidden = false;
        /* 从详情/模块返回发现页时直接复原已挂好的 .shelf 节点，缩略图 0ms 保留不重载。 */
        if (!listEl.querySelector(':scope > .shelf')) {
          listEl.innerHTML = '';
          if (HOME_SHELF) {
            listEl.appendChild(HOME_SHELF);
            HOME_SHELF = null;
            /* 补刷视口内尚未入队的横向格子（已加载的格子没有 data-cover，直接跳过）。 */
            Array.prototype.forEach.call(listEl.querySelectorAll('.shelfblock'), function (blk, mi) {
              queueStripCovers(blk, mi);
            });
          }
        }
        paintHome();
        if (!wasOnHome) {
          if (mbodyEl) mbodyEl.scrollTop = HOME_SCROLL || 0;
          C.topic.afPageIn(listEl);
        }
        ensureShelf();
      }

 /** ★ 数据回来了，按当前所在的页重画。
          以前只有 `S.VIEW.mode === 'home'` 才重画 —— 用户点进「季度追番」或某个模块后，
          数据姗姗来迟，那一页就永远停在「正在取…」，必须退出去再进一次。
          这不是新功能，是漏掉的接线。 */
      function repaint() {
        if (S.TOPIC === 'result') return;
        if (S.VIEW.mode === 'home') paintHome();
        else if (S.VIEW.mode === 'season') C.topic.renderSeason();
        else if (S.VIEW.mode === 'group') C.topic.showGroup(S.VIEW.mod);
      }

      /** 面板一开：手上有的先画，缺的才去取。
          数据本身由服务层的 warmTopic / fetch* 管 —— 软件启动时通常已经取回来了，
          这里只剩"登记重画"和"启动那次被跳过就现在补一次"。 */
      function ensureShelf() {
        subscribe(repaint);
        /* 直接叫三个取数（它们各自幂等）：上次失败的那份这里会重试，
           warmTopic 只在软件启动时发第一枪。 */
        fetchQuarters();
        fetchSeason();
        fetchShelf();
      }

      /** 面板真正关闭（播放器停靠态之后）才退订，别让晚到的榜单去画已摘掉的树。 */
      function dispose() {
        unsubscribe(repaint);
      }

      return {
        showHome: showHome,
        paintHome: paintHome,
        repaint: repaint,
        ensureShelf: ensureShelf,
        stashHomeShelf: stashHomeShelf,
        dispose: dispose,
        modOf: modOf,
        modData: modData,
        todayIdx: todayIdx,
        retryTopic: retryTopic,
        retryShelf: retryShelf,
        toggleQuarters: toggleQuarters,
        season: season,
        shelf: shelf
      };
  }

  /* 「软件一旦打开，就把所有需要准备的东西加载好」。
     ⚠ 但要等**首屏画完**再发：启动过场摘掉（body 不再带 booting）= 漫画已经画出来。
     抢在它前面会跟首屏的扫描 / 渲染抢线程和连接，头一屏反而慢一截
     （uicheck 的 8 秒虚拟预算里实测卡片从 4 张掉到 2 张）。
     最多等 12 秒：后端没起来之类的情况不能把这两份永远搁着。 */
  function warmTopicSoon() {
    if (WARMED) return;
    var tab = (document.body && document.body.getAttribute('data-tab')) || '';
    if (tab === 'anime') { warmTopic(); return; }
    var onAnime = function () {
      var t = (document.body && document.body.getAttribute('data-tab')) || '';
      if (t === 'anime') {
        window.removeEventListener('mh:tabchange', onAnime);
        warmTopic();
      }
    };
    window.addEventListener('mh:tabchange', onAnime);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', warmTopicSoon);
  } else { warmTopicSoon(); }

  return { mount: mount };
};
