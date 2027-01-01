/** 动画库子模块：finder/search.js（从 anime-finder.js 拆分）：搜索 / 在线看（筛选、分页、结果渲染在 finder/results.js）。 */
window.MHFINDER_SEARCH = function (C) {
  'use strict';

  var S = C.S;
  var esc = C.esc, escAttr = C.escAttr;
  var api = C.api, post = C.post, toast = C.toast, onsrcByName = C.onsrcByName;
  var input = C.input, goBtn = C.goBtn;
  var listEl = C.listEl, filtersEl = C.filtersEl, cntEl = C.cntEl;
  var errBox = C.errBox, afsubEl = C.afsubEl, worksEl = C.worksEl, pageBar = C.pageBar;
  var modesEl = C.modesEl, osBtn = C.osBtn, sels = C.sels;
  var wrap = C.wrap, siteBox = C.siteBox, backHomeBtn = C.backHomeBtn;

  /* ---------------- 搜索页（弹层） ----------------
     「搜索图标就是个单纯进入搜索页面的图标，此页面上面是固定好的
     搜索栏和四大分类选项，下面是季度追番…进入的搜索页面也是前面版本的那一套」。
     所以主页那颗放大镜只负责**打开这个弹层**；
     弹层里头部固定（搜索框 + 四个筛选），只有结果列表自己滚 —— 结果多少都不会
     把搜索框顶走。筛选条**出结果后才出现**（「这四个分类选项都得搜索后出现才对」）。 */


  var OS_WANT = null;                /* 这次在线看从哪张卡/联想点进来：只带年份，不伪造源站 sid */
  var RES_BUSY = false;              /* 资源搜索在飞：切下载页时别重复打一遍 */
  var RENDER_TOKEN = 0;              /* 异步回调 token：过期结果不许覆盖当前页面 */
  var OSBACK = null;                 /* 在线看收尾函数（同 S.BACKFROM，但收尾时也要叫得到） */
  var OSRET = 'home';                /* 在线看收尾回哪一层：'home' | 'topic' | 'results' */
  var osBusy = false;
  var busy = false;
  var warmCtrl = null;
  var warmQ = '';
  var searchCtrl = null;
  /* 同一关键词在途请求合并：{ q: promise }，settled 即删。并发同 q 只发一次 POST。 */
  var SEARCH_INFLIGHT = {};
  /* 搜索/发现结果卡片悬停预热：鼠标在一张在线番卡上停 120ms 就静默 POST 一次
     /api/anime/onsrc/prepare（与 onsrcByName 完全相同的 body，后端 prepare 本身有 6h 缓存），
     点进去直接命中，不再等一场冷启动比赛。· 容器委托 pointerover（只挂一次）；
     · relatedTarget 防卡内移动重复触发；· 同 key 5min 去重；· 只做 1 次不并发刷多个、timer .unref。 */
  var PREWARM_AT = {};            /* key -> ts（同 key 5 分钟内不重复预热） */
  var PREWARM_T = 0;              /* 120ms 停留去抖定时器 */
  var PREWARM_KEY_MS = 5 * 60 * 1000;
  function prewarmCardOnline(card) {
    if (!card || !card.getAttribute) return;
    var name = card.getAttribute('data-sname') || '';
    if (!name) return;
    var key = name + '~' + (card.getAttribute('data-subject') || '')
      + '~' + (card.getAttribute('data-year') || '');
    var now = Date.now();
    if (now - (PREWARM_AT[key] || 0) < PREWARM_KEY_MS) return;
    PREWARM_AT[key] = now;
    try {
      /* 用与 onsrcByName 相同的字段名透传（year/subject/jp/cover），不新造 body 字段；
         后端 pick_key 以 Bangumi subject 为主键，点进去时同一 key 直接命中缓存。 */
      post('/api/anime/onsrc/prepare', {
        q: name, dir: '', year: card.getAttribute('data-year') || '',
        subject: card.getAttribute('data-subject') || '',
        jp: card.getAttribute('data-jp') || '', source: '', sid: '',
        cover: card.getAttribute('data-cover') || '', exclude: ''
      }).catch(function () { /* 预热失败完全静默，点进去时再正常跑一次 */ });
    } catch (e) { /* 预热永不外抛 */ }
  }
  function hideSuggest() {
    /* 收联想框（提交搜索/渲染结果时）。只 hide 不 suppress：用户下一次敲键 input 会重新触发。 */
    if (C && C.suggest && C.suggest.hide) C.suggest.hide();
  }

  function isAbortErr(e) {
    return !!(e && (e.name === 'AbortError' || e.code === 20));
  }
  function abortWarm() {
    if (warmCtrl) { try { warmCtrl.abort(); } catch (e) { } warmCtrl = null; }
    warmQ = '';
  }
  function abortSearch() {
    if (searchCtrl) { try { searchCtrl.abort(); } catch (e) { } searchCtrl = null; }
  }
  function postWithSignal(path, body, signal) {
    if (api && signal) {
      return api(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: signal
      });
    }
    return post(path, body);
  }

  function setMode(m) {
        if (m) S.AFMODE = m;
        if (!C.modesEl) return;
        Array.prototype.forEach.call(C.modesEl.querySelectorAll('button'), function (b) {
          b.classList.toggle('on', !!m && b.getAttribute('data-afmode') === m);
        });
        if (window.SEG) window.SEG.sync(C.modesEl);
      }

      function osTearDown(silent) {
        var host = wrap.querySelector('[data-osh]');
        if (!host && !S.BACKFROM && !OSBACK) return;
        S.OS_GEN++;
        S.OS_QUIET = silent ? 1 : 0;
        if (host && host._onsrcQuit) host._onsrcQuit();
        if (OSBACK) OSBACK();
        S.OS_QUIET = 0;
        if (host && host.parentNode) host.parentNode.removeChild(host);
        S.BACKFROM = null;
        OSBACK = null;
        if (pageBar) { pageBar.hidden = true; pageBar.innerHTML = ''; }
        wrap.classList.remove('osing');
        setOsBusy(false);
      }

 /* 状态机：主题页（发现 / 季度追番）与搜索方式（资源下载 / 在线看）正交。
     · S.TOPIC='home'   → 主题页，分段控件不高亮，两颗都是「用这个词开始搜」的入口
     · S.TOPIC='result' → 搜索结果，S.AFMODE 决定呈现哪种，切回来无条件重画结果
     · S.SEARCH_Q 跨方式共享；RENDER_TOKEN 挡住过期的异步回调 */
      /* 资源下载是独立的一条链路：在线看不再顺手把五个 BT 源也搜一遍。
         用户真要看下载结果时（切到「资源下载」或在线源没打开）才发。 */
      var WARM_SEQ = 0;
      /* 在线 prepare 超过 1.2s 还没回来：静默把资源搜索先跑起来（不切页、不显示、
         不改 S.AFMODE）。在线命中就整份丢掉；在线失败时结果已经就绪，直接画。
         只在「在线看」路径触发，资源下载自己的搜索不受影响。 */
      function warmResources(q, gen) {
        q = String(q || '').trim();
        if (!q) return;
        if (S.RES_Q === q && (S.HAS_RESULT || RES_BUSY)) return;
        abortWarm();
        var my = ++WARM_SEQ;
        var token = RENDER_TOKEN;
        var ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        warmCtrl = ac;
        warmQ = q;
        S.RES_Q = q;                 /* 占位：这时候切去资源下载，ensureResources 不会再发一遍 */
        RES_BUSY = true;
        postWithSignal('/api/anime/resources', { q: q }, ac ? ac.signal : null).then(function (r) {
          if (!warmSettle(my)) return;
          /* 面板已收 / 词已换 / 渲染代次变了：整份丢掉，晚到的响应不许覆盖新搜索。
             只有 S.RES_Q 还属于这一份时才回收状态，别把新搜索的占位一起清掉。 */
          if (gen !== S.OS_GEN || token !== RENDER_TOKEN || q !== S.SEARCH_Q) {
            if (q === S.SEARCH_Q && gen === S.OS_GEN) {
              /* FE-10: same-word search bumped RENDER_TOKEN; if nothing is in flight, resend instead of hanging */
              if (!searchCtrl) {
                if (S.RES_Q === q) { RES_BUSY = false; S.RES_Q = ''; }
                ensureResources(q, false);
              }
            } else if (S.RES_Q === q && !searchCtrl) {
              RES_BUSY = false; S.RES_Q = '';
            }
            return;
          }
          RES_BUSY = false;
          if (S.TOPIC === 'result' && S.AFMODE === 'dl') { C.results.render(r); return; }
          /* 还在在线看：只留缓存，不重画、不弹错误块。 */
          S.rows = (r && r.items) || [];
          S.HAS_RESULT = true;
          if (errBox) { errBox.hidden = true; errBox.innerHTML = ''; }
        }, function (e) {
          if (!warmSettle(my)) return;
          if (S.RES_Q !== q) return;
          if (token !== RENDER_TOKEN) {
            if (!searchCtrl && q === S.SEARCH_Q && gen === S.OS_GEN) {
              RES_BUSY = false;
              S.RES_Q = '';
              ensureResources(q, false);
            }
            return;
          }   /* 新搜索已经接管这一格，别替它收尾 */
          RES_BUSY = false;
          S.RES_Q = '';
          if (isAbortErr(e)) return;
        });
      }
      function ensureResources(q, force) {
        q = String(q || '').trim();
        if (!q) return;
        /* 同一词已有一个在途 Promise：直接复用它，别发第二次。 */
        if (SEARCH_INFLIGHT[q]) return SEARCH_INFLIGHT[q];
        /* 同一词的请求已经在飞（含在线超时后的静默预热）：等它回来，别发第二遍。 */
        if (RES_BUSY && S.RES_Q === q) return;
        if (S.RES_Q === q && S.HAS_RESULT) {
          if (force && S.TOPIC === 'result' && S.AFMODE === 'dl') C.results.paintResults();
          return;
        }
        if (!force && S.RES_Q === q) return;
        doSearch(q);
      }

      function syncSearchQuery() {
        var typed = input.value.trim();
        if (typed && typed !== S.SEARCH_Q) {
          resetSearchBusy();
          S.SEARCH_Q = typed;
          C.setLast(typed);
          S.RES_Q = '';
          /* 换了词，上一部的全局提示 / 错误块都不再属于这一页：
             A 无源失败（toast 5600ms）后 1 秒内改搜 B，B 打开时不能还挂着 A 的错。 */
          clearSearchErr();
          /* 旧结果必须一起作废：onlineGo 失败走 back() 时会恢复 listEl 的
             hidden 状态并 paintResults()，如果 S.rows 还是上一条番的资源，
             用户会先看到上一部的资源列表再等新搜索。 */
          resetRows();
        }
        return S.SEARCH_Q;
      }
      function isMobileBody() {
        return !!(document.body && document.body.classList.contains('mh-mobile'));
      }
      function blurMobile() { if (isMobileBody()) { try { input.blur(); } catch (e) { } } }
      function resetSearchBusy() {
        abortWarm(); abortSearch();
        WARM_SEQ++; RENDER_TOKEN++;
        RES_BUSY = false; busy = false;
        if (goBtn) goBtn.disabled = false;
      }
      function clearSearchErr() {
        if (toast.clear) toast.clear();
        if (errBox) { errBox.hidden = true; errBox.innerHTML = ''; }
      }
      function setOsBusy(on) { osBusy = !!on; if (osBtn) osBtn.disabled = !!on; }
      function resetRows() { S.rows = []; S.HAS_RESULT = false; }
      function clearResultState() { input.value = ''; resetRows(); }
      function osDone(gen) { if (gen !== S.OS_GEN) return false; setOsBusy(false); return true; }
      function warmSettle(my) { if (my !== WARM_SEQ) return false; warmCtrl = null; warmQ = ''; return true; }

      function startSearch(q, mode, want) {
        q = String(q || '').trim();
        /* 一开始搜就把联想收掉：它挂在输入框下面，留着会盖住结果卡片。
           程序化搜索走 suppress()：抑制自动联想，直到用户真实敲键再恢复；
           旧控制器没有 suppress 时回退到 hide()。 */
        if (C.suggest && C.suggest.suppress) C.suggest.suppress();
        else if (C.suggest && C.suggest.hide) C.suggest.hide();
        blurMobile();
        /* 新一次搜索从干净的一页开始：上一部的提示 / 资源源错误都不再显示。 */
        clearSearchErr();
        if (!q) { toast('先输入番名'); if (!isMobileBody()) input.focus(); return; }
        /* 首页封面 / 联想条目点进来时带上它自己的年份：同名 IP 的总集篇、
           剧场版、不同季度太多，只拿一个裸标题去源站比赛会摸错门。 */
        OS_WANT = want || null;
        abortSearch();
        if (warmQ && warmQ !== q) abortWarm();
        /* 新一次搜索先把「资源结果是否已取」标记清掉：在线看不搜 BT，
           用户随后切到资源下载时必须真的发一次，而不是吃上一部的缓存标记。 */
        S.RES_Q = '';
 /* ★ 在线看也必须立刻换掉 S.SEARCH_Q。以前只有 doSearch 写它，
           点过一部没源的番再点下一部时，onlineGo 会拿上一部的旧词去 prepare，
           输入框明明是新番，打开的还是上一部。 */
        S.SEARCH_Q = q;
        C.setLast(q);
        /* 上一部没源时自动转资源页的请求可能还在路上；新一次点击先作废它，
           免得它的 render 晚到把新面板/新输入盖回去。 */
        RENDER_TOKEN++;
        if (warmCtrl && warmQ !== q) abortWarm();
        RES_BUSY = !!(warmCtrl && warmQ === q);
        busy = false;
        if (goBtn) goBtn.disabled = false;
 /* ★ 记下"在线看是从哪一层点开的" —— 收尾要退回原来那一层。
           从发现页点进来的回发现页；从结果列表点进来的才回结果列表。
           以前不分，一律 paintResults + 高亮「资源下载」，用户按 Esc 就莫名回到下载页。 */
        /* 记下来源层级：结果页 / 某个模块页（季度、推荐、经典、排行）/ 首页。
           只记 home 会让「从季度/排行页点进去」的退出直接跳回四块总览。 */
        if (S.TOPIC !== 'result') {
          S.PREV_TOPIC = (C.S.VIEW.mode !== 'home') ? { mode: C.S.VIEW.mode, mod: C.S.VIEW.mod } : null;
          C.topic.stashTopicView();
        }
        OSRET = (S.TOPIC === 'result') ? 'results'
          : (C.S.VIEW.mode === 'home' ? 'home' : 'topic');
        /* 上一部还开着在线看就先收掉（否则旧面板会挂在新的结果上面） */
        osTearDown(true);
        input.value = q;
        S.TOPIC = 'result';
        setMode(mode);
        C.afHeadForResult(true);         /* 结果页是下一级：返回 + 站外入口一起出现 */
        C.results.showResultShell();
        if (mode === 'os') {
          /* 在线看只走 prepare；资源下载留给用户切页时再搜。 */
          C.topic.say('正在打开在线源…', false, true);
          onlineGo();
        } else {
          ensureResources(q);
        }
      }

      function onlineGo(from) {
        /* from='results'：从结果页那颗「在线看」切过来，收尾回结果页；
           从 startSearch 进来的不传 —— 那时 OSRET 已经按原图层级记好了。 */
        if (from) {
          OSRET = from;
          /* 结果页改组搜索词后直接点「在线看」不会再经 startSearch，
             这里补一次接管，别让旧 S.SEARCH_Q 继续生效。 */
          syncSearchQuery();
        }
        var want = OS_WANT;
        OS_WANT = null;                     /* 只给本次在线看用，别挂到下一次 */
        var q = (S.SEARCH_Q || input.value || '').trim();
        if (!q) { toast('先输入番名，再点「在线看」'); if (!isMobileBody()) input.focus(); return; }
        if (osBusy) return;
        blurMobile();
        setOsBusy(true);
        var gen = ++S.OS_GEN;
        /* P2：在线 prepare 慢过 1.2s 仍没结果时，后台静默预热一次资源搜索。
           有源命中就丢掉（用户看不到），无源时这次搜索已经跑完，少等一整轮。 */
        var warmT = setTimeout(function () {
          if (gen === S.OS_GEN && osBusy && S.TOPIC === 'result' && S.AFMODE === 'os') {
            warmResources(q, gen);
          }
        }, 1200);
        var host = wrap.querySelector('[data-osh]');
        var newHost = !host;
        if (!host) {
          host = document.createElement('div');
          host.className = 'anosrchost';
          host.setAttribute('data-osh', '1');
          /* 站外入口那一行永远排在最后：面板插在它前面，别把页脚顶到中间。
             insertBefore 的参照为 null 时就等于 appendChild。 */
          wrap.querySelector('.mbody').insertBefore(host, siteBox);
        }
        /* 进入在线看面板时收起搜索结果分页栏与 BT 源提示。 */
        var hid = [listEl, filtersEl, worksEl, errBox];
        var was = hid.map(function (el) { return el.hidden; });
        hid.forEach(function (el) { el.hidden = true; });
        if (afsubEl) afsubEl.hidden = true;
        if (pageBar) { pageBar.hidden = true; pageBar.innerHTML = ''; }
        wrap.classList.add('osing');
        setMode('os');
        /* 站外入口跟着面板一起出现：只有三点的时候不摆 */
        if (siteBox) siteBox.hidden = true;
        /* 这一页在拿到数据之前只摆三点：不画卡片、不写字。
           加载态全软件只有一套动画（core.js 的 dotsHtml）；骨架只留给详情页 ——
           那边靠它撑高度做滚动落位，搜索页没有这个约束。 */
        if (!host.childNodes.length) {
          host.innerHTML = '<div class="osloadonly">' + dotsHtml() + '</div>';
        }
        if (newHost) C.topic.afPageIn(host);
        var gone = false;
        function back() {
          if (gone) return;
          gone = true;
          wrap.classList.remove('osing');
          hid.forEach(function (el, i) { el.hidden = was[i]; });
          if (host.parentNode) host.parentNode.removeChild(host);
          S.BACKFROM = null;
          OSBACK = null;
 /* ★ **任何**一条退出路都要复位 busy —— 以前只有 .then 那条路复位，
             从面板里点「返回」之后 osBusy 永远卡在 true，下一次点「在线看」直接
             什么都不发生。 */
          setOsBusy(false);
          /* 正在离开整层（关弹层 / 回发现页）：调用方会自己画，这里别抢 */
          if (S.OS_QUIET) return;
          if (OSRET === 'home') {
            /* 从发现页点进来的：回发现页，搜索框一起清掉（和 goBack 退一层同一个手感） */
            clearResultState();
            C.home.showHome();
            return;
          }
          if (OSRET === 'topic') {
            /* 从季度 / 推荐 / 经典 / 排行榜点进来的：退回那一页，复原原 DOM 保留已加载缩略图。 */
            clearResultState();
            S.TOPIC = 'home';
            var ptBack = S.PREV_TOPIC;
            if (ptBack && ptBack.mode) {
              C.S.VIEW.mode = ptBack.mode;
              C.S.VIEW.mod = ptBack.mod;
            }
            S.PREV_TOPIC = null;
            setMode(null);
            C.afHeadForResult(false);
            if (backHomeBtn) backHomeBtn.hidden = false;
            if (!C.topic.restoreTopicView(ptBack)) C.home.repaint();
            return;
          }
          setMode('dl');                                  /* 从结果页点进来的：回结果页 */
          if (siteBox) siteBox.hidden = false;            /* 站外入口跟着结果一起回来 */
          C.results.paintResults();
        }
        S.BACKFROM = back;
        OSBACK = back;
 /* ★ Esc 与「返回」按钮同一个动作 —— 先收面板，再退回上一层。
           以前在线看自己压了一层 Esc，按一下只是切成「资源下载」，得按两次才回去。 */
        onsrcByName(q, host, back, { keepable: true,
          /* 从封面/联想点进来时带年份；手打搜索没有，仍然按标题匹配。 */
          year: (want && want.year) || '',
          kind: (want && want.kind) || '',
          subject: (want && want.subject) || '',
          jp: (want && want.jp) || '',
          cover: (want && want.cover) || '',
          score: Number(want && want.score) || 0,
 /* ★ Esc 只退**一层**。走面板自己的 quit（它会先把 Esc 层弹掉再
             调 back），别只叫 back —— 只叫 back 的话这一层 Esc 会永远留在栈里，
             之后再按 Esc 就跑到一个已经不存在的面板上（"又跳回资源下载"的来源之一）。
             落点由 back() 按 OSRET 决定：从发现页来的回发现页。 */
          onEsc: function () {
            if (host._onsrcQuit) { host._onsrcQuit(); return; }
            S.OS_GEN++;
            if (S.BACKFROM) S.BACKFROM();
          } })
          .then(function (found) {
            clearTimeout(warmT);
            /* 这一页已经收掉了（返回 / Esc / 又搜了别的）就别再动它；
               但 busy 一定要复位 —— 否则「在线看」那颗从此点不动。 */
            if (!osDone(gen)) return;
            if (found) {
              /* 新面板已经打开：上一部的失败提示不该继续挂在底部。 */
              if (toast.clear) toast.clear();
              if (siteBox) siteBox.hidden = false;   /* 面板到了，站外入口一起出现 */
            }
            if (!found) {
              /* 在线源没有这一部：不拿近似条目凑，直接并把资源下载那条链跑起来，
                 用户至少能看到 BT 有没有资源，而不是只看一句 toast。 */
              ensureResources(q, true);
              if (OSRET === 'home') OSRET = 'results';
              if (OSBACK) OSBACK();
            }
          }, function (e) {
            clearTimeout(warmT);
            if (!osDone(gen)) return;
            if (!OSBACK) return;
            toast('在线看没打开：' + ((e && e.message) || e), 5600);
            ensureResources(q, true);
            if (OSRET === 'home') OSRET = 'results';
            OSBACK();
          });
      }

      /* 在线看的点击由上面 .afmodes 的委托统一处理，别再挂一次（会开两遍）。 */

      function doSearch(q) {
        if (typeof q !== 'string') q = '';       /* 别把 onclick 的 MouseEvent 当搜索词 */
        q = (q || input.value || '').trim();
        if (!q) return;
        /* 并发同 q 合并：已有在途请求就复用同一个 Promise，只保留一份 POST。
           只补状态与结果壳，不重发请求、不 abort 正在跑的那一份。 */
        if (SEARCH_INFLIGHT[q]) {
          S.SEARCH_Q = q; S.RES_Q = q;
          S.TOPIC = 'result'; C.S.VIEW.mode = 'search';
          if (C.results && C.results.showResultShell) C.results.showResultShell();
          return SEARCH_INFLIGHT[q];
        }
        abortSearch();
        if (warmQ && warmQ !== q) { abortWarm(); WARM_SEQ++; }
        S.SEARCH_Q = q; S.RES_Q = q; C.setLast(q);
        S.TOPIC = 'result'; C.S.VIEW.mode = 'search';
        var my = ++RENDER_TOKEN;
        var ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        searchCtrl = ac;
        RES_BUSY = true;
        busy = true;
        goBtn.disabled = true;
        C.topic.say('正在搜 ACG.RIP / 漫猫 / 花园 / 蜜柑 / nyaa…', false, true);
        var p = postWithSignal('/api/anime/resources', { q: q }, ac ? ac.signal : null)
          .then(function (r) {
            if (my !== RENDER_TOKEN) return;
            hideSuggest();
            C.results.render(r);
          })
          .catch(function (e) {
            if (isAbortErr(e)) return;
            if (my === RENDER_TOKEN) {
              hideSuggest();
              S.RES_Q = '';
              C.topic.say('搜不了：' + esc((e && e.message) || e), true);
            }
          })
          .then(function () {
            /* 无论成功/失败/被新搜索顶替，都回收本条 in-flight 记录（仅当仍指向本次 Promise）。 */
            if (SEARCH_INFLIGHT[q] === p) delete SEARCH_INFLIGHT[q];
            if (my !== RENDER_TOKEN) return;
            searchCtrl = null;
            RES_BUSY = false;
            busy = false;
            goBtn.disabled = false;
          });
        SEARCH_INFLIGHT[q] = p;
        return p;
      }

  function bindEvents() {
    /* 主题页不高亮任何一颗（它跟两种搜索方式无关），但两颗都能点：有词就用
       这个词开始搜 —— 不会再出现「点资源下载没反应」。 */
      if (modesEl) {
        modesEl.addEventListener('click', function (ev) {
          var b = ev.target.closest && ev.target.closest('button[data-afmode]');
          if (!b || b.disabled) return;
          if (S.AF_SUG_PICKED_AT && Date.now() - S.AF_SUG_PICKED_AT < 350) return;
          if (isMobileBody()) blurMobile();
          var m = b.getAttribute('data-afmode');
          if (m === 'os') {
            if (S.TOPIC === 'result' && S.AFMODE === 'os') {
              /* 同页再点「在线看」= 重搜；只有输入框真的换了词才动作，
                 避免手滑把已经开好的面板收掉。 */
              if (input.value.trim() && input.value.trim() !== S.SEARCH_Q) {
                startSearch(input.value.trim(), 'os');
              }
              return;
            }
            if (S.TOPIC !== 'result') startSearch(input.value.trim(), 'os');
            else onlineGo('results');
          } else {
            if (S.TOPIC !== 'result') { startSearch(input.value.trim(), 'dl'); return; }
            /* 结果页切资源下载：先接管输入框里的新词，再决定是否重搜。 */
            syncSearchQuery();
            /* 切回资源下载：面板和骨架都要收掉，否则它还压在结果上面。
               这一下是**明确要结果页**，不是回发现页 —— 先把落点定死。 */
            if (S.AFMODE === 'os') { OSRET = 'results'; osTearDown(); }
            /* 在线看进来时没有顺手跑 BT 搜索；这里才补，且同一关键词只打一次。 */
            ensureResources(S.SEARCH_Q || input.value.trim());
          }
        });
      }

      pageBar.addEventListener('click', function (ev) {
        var pg = ev.target.closest && ev.target.closest('[data-page]');
        if (!pg || pg.disabled) return;
        var n = Number(pg.getAttribute('data-page'));
        if (n >= 1) { C.results.gotoPage(n); listEl.scrollTop = 0; }
      });
      worksEl.addEventListener('click', function (ev) {
        var b = ev.target.closest && ev.target.closest('[data-work]');
        if (!b || b.disabled) return;
        C.results.setWork(b.getAttribute('data-work'));
      });

      Object.keys(sels).forEach(function (k) {
        sels[k].addEventListener('change', function () {
          C.results.setFilter(k, sels[k].value);
        });
      });

      input.addEventListener('input', function () {
        if (input.value.trim()) return;
        /* R2-6：删空只清理联想 / 在途请求 / 结果缓存，保留结果页外壳与输入框，
           让用户就地改词重搜；回发现页只由 Esc / 返回 显式触发，不再一删空就被弹走。 */
        resetSearchBusy();
        hideSuggest();
        if (S.TOPIC !== 'result') return;
        resetRows();
        S.SEARCH_Q = '';
        S.RES_Q = '';
        if (filtersEl) filtersEl.hidden = true;
        if (worksEl) worksEl.hidden = true;
        if (afsubEl) afsubEl.hidden = true;
        if (pageBar) { pageBar.hidden = true; pageBar.innerHTML = ''; }
        if (listEl) listEl.innerHTML = '';
        C.topic.say('输入番名开始搜索。');
      });

      /* 悬停预热委托：整页只挂一次（见文件顶部 PREWARM_* 注释）。 */
      if (wrap && typeof wrap.addEventListener === 'function') {
        wrap.addEventListener('pointerover', function (ev) {
          var card = ev.target && ev.target.closest && ev.target.closest('[data-sname]');
          if (!card) return;
          /* 卡内子元素之间移动不重触发（relatedTarget 仍在同一张卡内）。 */
          if (ev.relatedTarget && card.contains && card.contains(ev.relatedTarget)) return;
          if (PREWARM_T) { clearTimeout(PREWARM_T); PREWARM_T = 0; }
          PREWARM_T = setTimeout(function () { PREWARM_T = 0; prewarmCardOnline(card); }, 120);
          if (PREWARM_T && PREWARM_T.unref) PREWARM_T.unref();
        });
      }
  }

  return {
    bindEvents: bindEvents,
    startSearch: startSearch,
    setMode: setMode,
    osTearDown: osTearDown,
    doSearch: doSearch
  };
};
