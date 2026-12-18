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
window.MHANIME_FINDER = function (ctx) {
  'use strict';

  var esc = ctx.esc, escAttr = ctx.escAttr;
  var api = ctx.api, post = ctx.post;
  var toast = ctx.toast, MHMOTION = ctx.MHMOTION, escPush = ctx.escPush;
  var SITES = ctx.SITES;
  var openTorrentPick = ctx.openTorrentPick;
  var openSite = ctx.openSite, copyText = ctx.copyText;
  var onsrcByName = ctx.onsrcByName, setLast = ctx.setLast;

  /* 发现页数据服务只在工厂级创建一次：SEASON/SHELF/TOPIC_SUBS/WARMED/SHELF_TRIES
     与启动预取（DOMContentLoaded / mh:tabchange）跨次打开共享，不能放进 openFinder。
     每次打开只调用它的 mount(C)，取一份本次弹层的 API。 */
  var HOME_SVC = window.MHFINDER_HOME({ api: api, post: post });

  function openFinder(seed) {
      var SEED_LAUNCH = !!seed;
      var wrap = document.createElement('div');
      wrap.className = 'modal anifinder page';
      wrap.innerHTML = '<div class="modalbox">'
        /* ★ 「把搜索栏那行的都搬到『搜索』右边，把『搜索』两字删了」。
           页头改成**三槽工具栏**（以后加新功能只往槽里放，别再动布局）：
             左槽 .afmhead —— 返回（结果页才出现）；
             主槽 .afq     —— 搜索框 + 回车键 + 联想 + 在线看/资源下载；
             右槽 .afheads —— 关闭（以后的新按钮也加在这里）。 */
        + '<div class="mhead">'
        + '<span class="afmhead">'
        + '<button class="ghost small af-backhome" type="button" data-a="backhome" hidden>'
        + ICON.svg('back', 14) + '<span>找番首页</span></button>'
        + '</span>'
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
 /*：资源下载 / 在线看是并列的两页，用软件自己的分段滑块（.seg）切，
           不再有「‹ 返回」那种层级；在线看仍是搜索框右边这一颗，一键直达。 */
        + '<div class="afmodes seg" data-afmodes><span class="seg-thumb" aria-hidden="true"></span>'
 /* ★ （「搜索页默认改为在线看，并且在线看与资源下载的
           位置对调」）：在线看排第一、开页就是它；资源下载退到第二颗。 */
        + '<button class="on" type="button" data-a="osgo" data-afmode="os"'
        + ' title="直接去在线源找这一部：点一集就播，不用等下载结果">在线看</button>'
        + '<button type="button" data-afmode="dl">资源下载</button>'
        + '</div></div>'
        + '<span class="afheads">'
        + '<button class="ghost small af-exit" type="button" data-a="close" title="退出搜索（Esc）">'
        + ICON.svg('close', 14) + '<span>退出</span></button>'
        + '</span></div>'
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
      var backHomeBtn = wrap.querySelector('[data-a="backhome"]');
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
        if (backHomeBtn) backHomeBtn.hidden = !on;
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
        siteBox: siteBox, sels: sels, mbodyEl: mbodyEl, backHomeBtn: backHomeBtn,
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

      if (backHomeBtn) backHomeBtn.onclick = function () {
        C.home.showHome();
      };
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

      /** Esc / 「‹ 返回」/ 清空输入 都走这条：先退搜索（若来自模块页则回原模块），再退模块，最后才关弹层。 */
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
            if (backHomeBtn) backHomeBtn.hidden = false;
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
      /* ★ 「左边页点击关闭按钮直接连同播放器关掉了，
         播放器此时应该扩展到整个空间」—— 和详情卡同一条路：
         播放器停在这一层时，关闭只收页面（pd-cardoff），播放器接满继续播；
         播放器再关时才整层退掉（mh-player-gone）。 */
      function onPlayerGone() {
        if (window.MHPLAYER && MHPLAYER.isOpen()) return;
        if (!wrap.classList.contains('pd-cardoff')) return;
        close();
      }
      document.addEventListener('mh-player-gone', onPlayerGone);
      /* Esc 分层：搜索结果 → 模块首页 → 关门。它由全局 Esc 栈派发，只在本弹层
         处于栈顶时才轮得到，不会和上层子弹层抢同一次按键。
         页面已经被"只关页面"收起时，Esc 直接整层退（播放器一起关）。 */
      var unbindPeek = window.MHPEEK ? MHPEEK.attach(wrap) : null;
      var escPop = escPush(function () {
        if (wrap.classList.contains('pd-cardoff')) { close(); return; }
        if (stepBack()) return;
        close();
      });
      function close() {
        if (done) return;
        if (window.MHPLAYER && MHPLAYER.isDockedIn && MHPLAYER.isDockedIn(wrap)
            && !wrap.classList.contains('pd-cardoff')) {
          wrap.classList.remove('pd-peek');
          wrap.classList.add('pd-cardoff');
          if (MHPLAYER.cardClosed) MHPLAYER.cardClosed();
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
        escPop();
        post('/api/anime/torrent/forget', {}).catch(function () {});
        var below = document.querySelectorAll('.modal.anidetail, .modal.tagpick');
        var prev = below.length ? below[below.length - 1] : null;
        if (prev) {
          var pbox = prev.querySelector && prev.querySelector('.modalbox');
          if (pbox && window.ANIM && ANIM.floatIn) ANIM.floatIn(pbox, { ms: 420, lift: 26 });
          if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
        } else {
          MHMOTION.leave(wrap, function () {
            if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          });
        }
      }
      wrap.querySelector('[data-a="close"]').onclick = close;
      /* 播放停靠态（pd-split）下空白处不接点击关卡片：防止拖动抽屉松手或误点空白把左侧抽屉直接收没（pd-cardoff）。 */
      wrap.onclick = function (ev) {
        if (ev.target !== wrap || wrap.classList.contains('pd-split')) return;
        close();
      };
      document.body.appendChild(wrap);
      if (SEED_LAUNCH) {
        var fbox = wrap.querySelector && wrap.querySelector('.modalbox');
        if (fbox && window.ANIM && ANIM.floatIn) ANIM.floatIn(fbox, { ms: 240, lift: 0 });
      }

      paintQbt();
      C.home.showHome();
      var isMobileUi = document.body && document.body.classList.contains('mh-mobile');
      if (seed) C.search.startSearch(seed, 'dl');
      else if (!isMobileUi) setTimeout(function () { input.focus(); }, 60);
    }

  return { openFinder: openFinder };
};
