/* 动画库 · 搜索页弹层（从 anime.js 拆出来的第三块）
   点「找资源」打开的那个大弹层：上半是固定搜索栏 + 四种找法
   （季度追番 / 推荐 / 经典 / 排行），下半是搜索结果 —— 类型 / 来源 / 分辨率 /
   字幕组四维筛选、按页翻、一键进 qB。

   为什么是工厂函数：它要用下载那套（openTorrentPick）和列表那套
   （render / SITES / openSite / openUrl / copyText），还有在线看入口
   （onsrcByName / onsrcEmbed）；这些都是 anime.js 的私有实现。
   本文件自己带着走的东西：AF_TYPES / AF_SRC / afType / afRes（只给筛选器用）、
   SEASON / SHELF（季度表和三张榜的缓存，只有这个弹层读）。
   唯一写回外面的是「上一次搜的词」（LAST_SEARCH，下载任务要用它当系列名），
   走 ctx.setLast()。
   结构拆分：发现页/榜单在 finder/home.js，专题/渲染在 finder/topic.js，
   搜索/筛选/分页/在线看在 finder/search.js，搜索联想在 finder/suggest.js；
   本文件只留入口外壳、弹层 DOM、列表点击分发、返回/关闭与生命周期。 */
/* 源搜索/下载页 ↔ 停靠播放器 的交接桥梁。
   背景：详情 `.pd-split` 停靠态下播放器占着主区，此时点「去搜索挑一个源」叠上来的
   finder 是 `.modal.page`（背景透明），而停靠页永不进 page-under —— 于是两层文字/画面
   叠在一起。根治做法：进 finder 时把停靠中的画面收成独立小窗（复用 mini 能力），
   并给 finder 本页加一个不透明主表面类（`.finder-over-pd`），详情便彻底被盖住；
   关 finder 时把小窗收回来（视频回到原详情的 pdock），原详情态完整恢复。
   只碰 player 的公开 API（shrinkToMini / isMini / restoreMini），不改 mini.js。 */
window.MHANIFINDER_PIP = {
  /* 返回 true = 已按「小窗 + 不透明 finder」处理；false = 没有停靠播放器，finder 自然干净呈现。 */
  enter: function (wrap) {
    if (!wrap) return false;
    var P = window.MHPLAYER;
    if (!P || !P.isOpen || !P.isOpen()) return false;
    var lowers = document.querySelectorAll(
      '.modal.anidetail.pd-split, .modal.tagpick.pd-split, .modal.anifinder.pd-split');
    var host = null;
    for (var i = lowers.length - 1; i >= 0; i--) {
      if (P.isDockedIn && P.isDockedIn(lowers[i])) { host = lowers[i]; break; }
    }
    if (!host) return false;
    /* 已经是小窗（例如切标签留下的）就别重复缩，只补不透明表面。 */
    var shrank = false;
    if (!(P.isMini && P.isMini())) shrank = !!(P.shrinkToMini && P.shrinkToMini());
    wrap.__mhPipShrank = shrank;
    if (wrap.classList) wrap.classList.add('finder-over-pd');
    return true;
  },
  exit: function (wrap) {
    if (!wrap) return;
    if (wrap.__mhPipShrank && window.MHPLAYER && MHPLAYER.restoreMini) MHPLAYER.restoreMini();
    wrap.__mhPipShrank = false;
    if (wrap.classList) wrap.classList.remove('finder-over-pd');
  }
};

window.MHANIME_FINDER = function (ctx) {
  'use strict';

  var esc = ctx.esc, escAttr = ctx.escAttr;
  var api = ctx.api, post = ctx.post;
  var toast = ctx.toast, MHMOTION = ctx.MHMOTION, escPush = ctx.escPush;
  var SITES = ctx.SITES;
  var openTorrentPick = ctx.openTorrentPick;
  var openSite = ctx.openSite, copyText = ctx.copyText;
  var onsrcByName = ctx.onsrcByName, setLast = ctx.setLast;

  /* 左页头部「收起/展开」键图标：带竖分隔线的面板 + 朝左小箭头（16px、1.75 描边）。 */
  var PEEK_ICON = '<svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none"'
    + ' stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"'
    + ' aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/>'
    + '<path d="M9.5 4v16"/><path d="M16 9.5 13 12l3 2.5"/></svg>';

  /* 发现页数据服务只在工厂级创建一次：SEASON/SHELF/TOPIC_SUBS/WARMED/SHELF_TRIES
     与启动预取（DOMContentLoaded / mh:tabchange）跨次打开共享，不能放进 openFinder。
     每次打开只调用它的 mount(C)，取一份本次弹层的 API。 */
  var HOME_SVC = window.MHFINDER_HOME({ api: api, post: post });

  function openFinder(seed) {
      var SEED_LAUNCH = !!seed;
      var wrap = document.createElement('div');
      wrap.className = 'modal anifinder page';
      wrap.innerHTML = '<div class="modalbox">'
        /* ★ 页头工具栏（以后加新功能只往槽里放，别再动布局）：
             主槽 .afq   —— 搜索框 + 回车键 + 联想 + 在线看/资源下载；
             右槽 .macts —— 左页收起/展开 + 关闭（关闭键语义=关闭本页，返回走顶栏/ Esc）。 */
        + '<div class="mhead">'
 /* ★ 这页**只干下载这一件事**。
           之前的「在线看」页签被砍了 —— 它是个空页面，还得再点一次搜索才出东西
           （"无法直达，必须点击一次搜索"），而且结果和下载混在一页里。
 现在改成搜索框右边两颗分段按钮：**在线看排第一**（默认走这条），
           点了立刻拿输入框里的番名去源站；资源下载是第二颗，结果照旧在下面。 */
        + '<div class="afq"><span class="afqbox">'
        + '<input class="afqin" type="search" spellcheck="false" autocomplete="off"'
        + ' placeholder="输入番名或拼音，中日英文都行">'
        /* 搜索键收进输入框右端：一枚回车箭头，不再单占一颗蓝按钮。
           回车键本身已经能搜（见 input 的 keydown），这颗只是给鼠标一个同样的入口。 */
        + '<button class="afqgo" type="button" data-a="go" title="搜索（回车）" aria-label="搜索">'
        + ICON.svg('enter', 16)
        + '</button></span>'
        /* 搜索联想：打半个名字就能看到正确标题（源站是按标题里的词匹配的，
           错一个字就是 0 条）。绝对定位挂在输入框下面，不占布局。 */
        + '<div class="afsug" data-afsug hidden></div>'
 /*：资源下载 / 在线看是并列的两页，用软件自己的分段滑块（.seg）切；
           在线看仍是搜索框右边这一颗，一键直达。 */
        + '<div class="afmodes seg" data-afmodes><span class="seg-thumb" aria-hidden="true"></span>'
 /* ★ （「搜索页默认改为在线看，并且在线看与资源下载的
           位置对调」）：在线看排第一、开页就是它；资源下载退到第二颗。 */
        + '<button class="on" type="button" data-a="osgo" data-afmode="os"'
        + ' title="直接去在线源找这一部：点一集就播，不用等下载结果">在线看</button>'
        + '<button type="button" data-afmode="dl">资源下载</button>'
        + '</div></div>'
        + '<span class="macts">'
        + '<button class="ghost small iconbtn pd-peek-tog" type="button" data-a="peektog" title="收起左页" aria-label="收起左页">'
        + PEEK_ICON + '</button>'
        + '</span>'
        + '</div>'
        + '<div class="mbody">'
        /* 结果子栏：只有出结果（或报错）时才出现，装着筛选 / 源提示 / 相关作品 */
        + '<div class="afsub" data-afsub hidden>'
        + '<div class="afqbt" data-qbtbox></div>'
        + '<div class="anifilters" data-filters hidden>'
        + '<select data-f="type" aria-label="类型"></select>'
        + '<select data-f="res" aria-label="分辨率"></select>'
        + '<select data-f="src" aria-label="来源"></select>'
        + '<select data-f="group" aria-label="字幕组"></select>'
        + '<span class="affcount"></span>'
        + '</div>'
        + '<div class="aferr" data-aferr hidden></div>'
        + '<div class="afworks" data-works hidden></div>'
        + '</div>'
        + '<div class="aflist"></div>'
        /* 在外面找：一行小字链接（Bangumi / IMDb / 萌娘百科），对当前搜索词生效。
           在线看那一页也留着 —— 点名「在线看页面的站外跳转是灰的」，
           跳站外和本页模式无关，不该跟着页面切走。 */
        + '<div class="afsites afsites-foot" data-afsites hidden></div>'
        /* ★ 2026-11-26：搜索页改成整窗页面后，分页属于**这一页的底栏**，
           跟着页流排在最下面；不再绝对定位浮在遮罩上（那样会压住列表和站外链接）。 */
        + '<div class="afpagebar" data-pagebar hidden></div>'
        + '</div></div>';

      var listEl = wrap.querySelector('.aflist');
      var input = wrap.querySelector('.afqin');
      var goBtn = wrap.querySelector('[data-a="go"]');
      var sugBox = wrap.querySelector('[data-afsug]');
      var filtersEl = wrap.querySelector('[data-filters]');
      var cntEl = wrap.querySelector('.affcount');
      var qbtBox = wrap.querySelector('[data-qbtbox]');
      var sels = {};
      Array.prototype.forEach.call(filtersEl.querySelectorAll('[data-f]'), function (el) {
        sels[el.getAttribute('data-f')] = el;
      });
      var osBtn = wrap.querySelector('[data-a="osgo"]');
      var modesEl = wrap.querySelector('[data-afmodes]');
      var errBox = wrap.querySelector('[data-aferr]');
      var siteBox = wrap.querySelector('[data-afsites]');
      /* 结果子栏（筛选 / 源提示 / 相关作品）：只在结果页出现 */
      var afsubEl = wrap.querySelector('[data-afsub]');
      if (siteBox) {
        /* 只要站名，不写「在外面找：」这类提示 */
        siteBox.innerHTML = SITES.map(function (x) {
          /* 白胶囊，和详情卡底栏那三颗同一套 */
          return '<button class="ghost small" type="button" data-afsite="' + x.key + '">'
            + x.label + '</button>';
        }).join('');
      }
      function afHeadForResult(on) {
        if (siteBox) siteBox.hidden = !on;
      }

      var worksEl = wrap.querySelector('[data-works]');
      var pageBar = wrap.querySelector('[data-pagebar]');
      var mbodyEl = wrap.querySelector('.mbody');

 /*：把「主题页还是搜索结果」与「用哪种搜索方式」拆成正交的两个状态。
         以前用 VIEW.mode + rows.length 推断当前显示什么，异步回调一覆盖就掉回季度
         首页（「切回去直接回到了图示位置，等一会才刷出来」）。 */
      var S = {
        TOPIC: 'home',                /* 'home' 主题(含 season/group) | 'result' 搜索结果 */
        AFMODE: 'os',                 /* 默认在线看；'dl' 资源下载 */
        SEARCH_Q: '',                 /* 当前搜索词，两种方式共享 */
        HAS_RESULT: false,            /* 是否拿到过结果，不再靠 rows.length 推断 */
        RES_Q: '',                    /* 当前结果页对应的关键词 */
        BACKFROM: null,               /* 在线看页的退出函数，给顶部 .seg 用 */
        OS_QUIET: 0,                  /* 正在离开这一页：别再把结果页画一遍 */
        OS_GEN: 0,                    /* 收尾一次 +1，挡住晚到的旧回调 */
        PREV_TOPIC: null,             /* 从季度 / 榜单模块进入详情时记住原模块，返回与 Esc 一致 */
        TOPIC_STASH: null,            /* 模块页（季度/推荐/经典/排行）DOM 缓存 */
        VIEW: { mode: 'home', mod: '' },
        rows: []
      };

      /* 本次弹层的实例上下文（显式字面量，供 freevar 方向二识别键）：
         S 下的跨模块状态一律通过对象属性读写，不复制成局部标量。 */
      var C = {
        esc: esc, escAttr: escAttr,
        api: api, post: post, toast: toast,
        onsrcByName: onsrcByName, setLast: setLast,
        wrap: wrap, listEl: listEl, input: input, goBtn: goBtn, sugBox: sugBox,
        filtersEl: filtersEl, cntEl: cntEl, errBox: errBox, afsubEl: afsubEl,
        worksEl: worksEl, pageBar: pageBar, modesEl: modesEl, osBtn: osBtn,
        siteBox: siteBox, sels: sels, mbodyEl: mbodyEl, backHomeBtn: null,
        S: S,
        afHeadForResult: afHeadForResult
      };

      C.home = HOME_SVC.mount(C);
      C.topic = window.MHFINDER_TOPIC(C);
      C.results = window.MHFINDER_RESULTS(C);
      C.search = window.MHFINDER_SEARCH(C);
      C.suggest = window.MHFINDER_SUGGEST(C);
      /* 事件只挂一次：search 先绑（输入清空监听保持在前），再绑联想。 */
      C.search.bindEvents();
      C.suggest.bind();

      if (siteBox) siteBox.addEventListener('click', function (ev) {
        var b = ev.target.closest && ev.target.closest('[data-afsite]');
        if (!b) return;
        openSite(b.getAttribute('data-afsite'), S.SEARCH_Q || input.value.trim(), b, '');
      });

      listEl.addEventListener('click', function (ev) {
        var back = ev.target.closest && ev.target.closest('[data-back]');
        if (back) { C.home.showHome(); return; }
        var qsw = ev.target.closest && ev.target.closest('[data-qsw]');
        if (qsw) {
          C.home.toggleQuarters();
          C.topic.showGroup(S.VIEW.mod);
          return;
        }
        /* 单张封面优先：它在 .shelfblock 里面，先判整块就永远点不到它 */
        var card = ev.target.closest && ev.target.closest('[data-sname]');
        if (card) {
          C.search.startSearch(card.getAttribute('data-sname'), 'os', {
            year: card.getAttribute('data-year') || '',
            kind: card.getAttribute('data-kind') || '',
            subject: card.getAttribute('data-subject') || '',
            jp: card.getAttribute('data-jp') || '',
            cover: card.getAttribute('data-cover') || '',
            score: Number(card.getAttribute('data-score') || 0) || 0
          });
          return;
        }
        var block = ev.target.closest && ev.target.closest('[data-mod]');
        if (block) {
          var mk = block.getAttribute('data-mod');
          var md = C.home.modData(mk);
          /* 还在取 / 上次没取到：这一下不该"进模块" —— 进去只有一片空，
             取不到的就地重试一次。 */
          if (!md.items.length) {
            if (md.tip) { C.home.retryTopic(mk); toast('重新取 ' + C.home.modOf(mk).title + '…', 2200); }
            return;
          }
          if (mk === 'season') C.topic.showSeason(); else C.topic.showGroup(mk);
          return;
        }

        var b = ev.target.closest && ev.target.closest('button[data-af]');
        if (!b) return;
        var row = b.closest('.afitem');
        var it = S.rows[Number(row && row.getAttribute('data-i'))];
        if (!it) return;
        if (b.getAttribute('data-af') === 'mag') { copyText(it.magnet); return; }
        /* 下载 = 先选集：季番合集一按就整包下，没有回退余地。 */
        openTorrentPick(it);
      });

      /** 与 Esc 共用：先退一层内部视图（在线看/结果/模块），退无可退才关闭搜索页。 */
      function onBack() {
        if (stepBack()) return;
        close();
      }

      /** 统一的上一级返回：与 Esc 保持完全一致（在线看先按 OSRET 回原模块/结果/首页，再走 goBack）。 */
      function stepBack() {
        var host = wrap.querySelector('[data-osh]');
        if (host && host._onsrcQuit) {
          host._onsrcQuit();
          return true;
        }
        if (S.BACKFROM) {
          S.OS_GEN++;
          S.BACKFROM();
          return true;
        }
        return goBack();
      }

      /** Esc / 顶栏返回 / 清空输入 都走这条：先退搜索（若来自模块页则回原模块），再退模块，最后才关弹层。 */
      function goBack() {
        /* 在线看这一层由 onsrcEmbed 自己的 escPush 或 stepBack() 接走，不在此覆盖。 */
        if (S.TOPIC === 'result' || input.value.trim() || S.rows.length) {
          input.value = '';
          S.rows = [];
          S.HAS_RESULT = false;
          if (S.PREV_TOPIC && S.PREV_TOPIC.mode && S.PREV_TOPIC.mode !== 'home') {
            var pt = S.PREV_TOPIC;
            S.PREV_TOPIC = null;
            S.TOPIC = 'home';
            S.VIEW.mode = pt.mode;
            S.VIEW.mod = pt.mod;
            C.search.setMode(null);
            C.afHeadForResult(false);
            if (!C.topic.restoreTopicView(pt)) C.home.repaint();
            return true;
          }
          if (SEED_LAUNCH) return false;
          C.home.showHome();
          return true;
        }
        if (S.VIEW.mode !== 'home') { C.home.showHome(); return true; }
        return false;
      }

      /** 内置下载引擎不可用：头部挂一颗红标，如实报原因（不再指向外部 qB）。 */
      function paintQbt() {
        api('/api/anime/qbt').then(function (st) {
          if (!st || st.ok) { qbtBox.innerHTML = ''; return; }
          var txt = st.running
            ? ('BT 引擎状态异常：' + (st.engine || 'librqbit'))
            : ('内置 BT 引擎没起来' + (st.error ? '：' + st.error : ''));
          qbtBox.innerHTML = '<span class="afqbt">' + esc(txt) + '</span>';
        }).catch(function () { qbtBox.innerHTML = ''; });
      }

      var done = false;
      var leftClosed = false;
      var closedQuery = '';
      var cardBox = wrap.querySelector('.modalbox');
      function pushFinderUndo() {
        if (!window.MHUNDO) return;
        var msg = '已关闭「搜索」';
        window.MHUNDO.push({ msg: msg, label: msg, undo: restoreFinder, duration: 6000, ttl: 6000 });
      }
      function restoreFinder() {
        if (leftClosed && wrap.isConnected && cardBox) {
          leftClosed = false;
          wrap.insertBefore(cardBox, wrap.firstChild);
          escPop = escPush(onBack, { page: true, el: wrap });
          if (window.MHPEEK && window.MHPEEK.syncTog) window.MHPEEK.syncTog(wrap);
          if (window.MHPLAYER && window.MHPLAYER.watchLayout) window.MHPLAYER.watchLayout();
          return;
        }
        openFinder(closedQuery || '');
      }
      /* 播放器停靠时关闭键只关左页：摘下左卡片，播放器留全宽继续播；
         播放器随后关闭派 mh-player-gone，此时再整层收掉宿主壳。 */
      function onPlayerGone() {
        if (!leftClosed) return;
        if (window.MHPLAYER && MHPLAYER.isOpen()) return;
        close();
      }
      document.addEventListener('mh-player-gone', onPlayerGone);
      /* Esc 分层：搜索结果 → 模块首页 → 关门。它由全局 Esc 栈派发，只在本弹层
         处于栈顶时才轮得到，不会和上层子弹层抢同一次按键。 */
      var unbindPeek = window.MHPEEK ? MHPEEK.attach(wrap) : null;
      if (window.MHPEEK && MHPEEK.syncTog) MHPEEK.syncTog(wrap);
      var escPop = escPush(onBack, { page: true, el: wrap });
      function close(fromBtn) {
        if (done) return;
        /* 关闭/收起搜索层时保持联想关闭：清掉下拉并抑制，避免残留或赛后重开。 */
        if (C.suggest && C.suggest.suppress) C.suggest.suppress();
        closedQuery = input.value.trim() || S.SEARCH_Q || '';
        if (!leftClosed && window.MHPLAYER && MHPLAYER.isDockedIn && MHPLAYER.isDockedIn(wrap)) {
          leftClosed = true;
          if (escPop) { escPop(); escPop = null; }
          if (cardBox && cardBox.parentNode) cardBox.parentNode.removeChild(cardBox);
          if (window.MHPLAYER.cardClosed) window.MHPLAYER.cardClosed();
          if (window.MHPLAYER.watchLayout) window.MHPLAYER.watchLayout();
          if (fromBtn) pushFinderUndo();
          return;
        }
        done = true;
        if (unbindPeek) { unbindPeek(); unbindPeek = null; }
        if (window.MHEPLIST) MHEPLIST.closePop();
        document.removeEventListener('mh-player-gone', onPlayerGone);
        /* 播放器停在这一层时先收播放器：原生视频窗挂在 pdock 上，
           弹层被摘掉后它不会自己消失，会留在屏幕上变成一块孤儿。 */
        if (window.MHPLAYER && MHPLAYER.isDockedIn && MHPLAYER.isDockedIn(wrap)) MHPLAYER.close();
 /*：关搜索层时先收掉在线看那一页，换源浮窗跟着一起消失 */
        S.OS_QUIET = 1;                  /* 这一层都要没了，别再把结果页画一遍 */
        if (S.AFMODE === 'os' && S.BACKFROM) S.BACKFROM();
        S.OS_QUIET = 0;
        C.search.osTearDown(true);              /* 骨架阶段没有 S.BACKFROM，这里兜住宿主节点 */
        /* 面板关了这一层就不再需要重画：退订，别让晚到的榜单去画一棵已经摘掉的树 */
        C.home.dispose();
        if (escPop) { escPop(); escPop = null; }
        post('/api/anime/torrent/forget', {}).catch(function () {});
        if (fromBtn && !leftClosed) pushFinderUndo();
        /* 进 finder 时收回来的小窗放回去：视频重新停回原详情的 pdock，原详情态恢复。 */
        if (window.MHANIFINDER_PIP) window.MHANIFINDER_PIP.exit(wrap);
        var below = document.querySelectorAll('.modal.anidetail, .modal.tagpick');
        var prev = below.length ? below[below.length - 1] : null;
        if (prev) {
          var pbox = prev.querySelector && prev.querySelector('.modalbox');
          if (pbox && window.ANIM && ANIM.floatIn) ANIM.floatIn(pbox);
          if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
        } else {
          MHMOTION.leave(wrap, function () {
            if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          });
        }
      }
      var peekTog = wrap.querySelector('[data-a="peektog"]');
      if (peekTog) {
        peekTog.onclick = function (ev) {
          if (ev) ev.stopPropagation();
          if (window.MHPEEK && MHPEEK.toggle) MHPEEK.toggle(wrap);
        };
        peekTog.addEventListener('pointerenter', function () {
          if (window.MHPEEK && MHPEEK.syncTog) MHPEEK.syncTog(wrap);
        });
      }
      /* 播放停靠态（pd-split）下空白处不接点击关卡片：防止拖动抽屉松手或误点空白把左侧抽屉直接关掉。 */
      wrap.onclick = function (ev) {
        if (ev.target !== wrap || wrap.classList.contains('pd-split')) return;
        close();
      };
      document.body.appendChild(wrap);
      /* 停靠播放器的详情还压在下面：把画面收成小窗、finder 换不透明主表面，避免两层叠加。 */
      if (window.MHANIFINDER_PIP) window.MHANIFINDER_PIP.enter(wrap);

      paintQbt();
      var isMobileUi = document.body && document.body.classList.contains('mh-mobile');
      /* 弹层入场只走一套：`.modal.page` 由 ANIM.watchModals 的 modalIn → floatIn(.modalbox)
         在本次同步绘制的微任务里统一处理（与 MHANIFINDER_PIP.enter 的缩窗互不打架），
         这里不再额外 floatIn，避免同一个盒子叠两段入场。 */
      if (seed) {
        /* 带词跳转（详情「去搜索挑一个源」/ 追更跳转）：直接进入结果页，
           不再先画发现首页再清掉（省一次 season/shelf 与一堆封面请求，也不闪一下首页）。
           startSearch 内同步 showResultShell()：结果壳先就位，数据回来再填。 */
        C.search.startSearch(seed, 'dl');
      } else {
        /* 不带词：行为完全不变——画发现首页，非移动端聚焦输入框。 */
        C.home.showHome();
        if (!isMobileUi) setTimeout(function () { input.focus(); }, 60);
      }
    }

  return { openFinder: openFinder };
};
