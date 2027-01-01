/* ============================================================================
   自绘标题栏 · 真·无边框窗口的前端一半
   ----------------------------------------------------------------------------
   分工：
     · **宿主**负责窗口行为：frameless、拖动、八向缩放、最大化/还原、几何记忆、
       贴边、DWM 深浅。
     · **前端**只负责"长得好看"：一条 40px 的玻璃栏 + 三个按钮的视觉状态，
       外加把鼠标按在栏上这件事**告诉宿主**（拖动循环在宿主里跑，
       每帧不经过 JS，所以不卡）。
     · 唯一真源是宿主的 mh_shell_info()：它说 frameless=false 就**一个像素都不画**。
       所以浏览器预览 / 关掉自绘栏 / 老版本 exe 都不会莫名多一条横杠。
   ============================================================================ */
'use strict';

var SHELL = (function () {
  var S = {
    on: false,          // 当前是不是自绘栏模式（宿主确认过）
    info: null,         // 宿主回报的原始信息
    api: null,          // window.manganest.api
    maxed: false,
    full: false,
    ready: false,
    cur: '',            // 当前边缘光标（'' = 不在边缘）
    resizeBound: false
  };

  var BAR_H = 40;       // 与 shell.css / 宿主 _caption_h 必须一致

  function $id(id) { return document.getElementById(id); }



  /* ------------------------------------------------------------------ 桥 */
  function bridge() {
    try {
      var a = window.manganest && window.manganest.api;
      if (a && typeof a.mh_shell_info === 'function') return a;
    } catch (e) { }
    return null;
  }

  /** 等桥就绪。宿主注入 api 的时机不固定，所以两路同时等：
      manganestready 事件 + 轮询，1.2s 还没有就按"不支持"处理（宁可不画）。 */
  function waitBridge(ms) {
    return new Promise(function (resolve) {
      var hit = bridge();
      if (hit) return resolve(hit);
      var done = false;
      var finish = function (v) {
        if (done) return;
        done = true;
        window.removeEventListener('manganestready', onReady);
        resolve(v);
      };
      var onReady = function () { finish(bridge()); };
      window.addEventListener('manganestready', onReady);
      var t0 = Date.now();
      (function poll() {
        if (done) return;
        var a = bridge();
        if (a) return finish(a);
        if (Date.now() - t0 > (ms || 1200)) return finish(null);
        setTimeout(poll, 60);
      })();
    });
  }

  /* -------------------------------------------------------------- 布局 */
  /** 栏出现时把正文整体下移。用 margin + height 而不是 padding-top：
      .wrap 是 height:100vh 的两栏骨架，加 padding 会把内容顶出视口。 */
  function layout(on) {
    document.body.classList.toggle('shelled', !!on);
    /* 顶栏 .rail 自己占骨架第一行（--rail-h），这里只切 body.shelled。 */
  }

  /** 把 #shActs 收进新顶栏的 .rail-win，并隐藏旧的 #shell 条（幂等）。 */
  function mountTopbar() {
    var acts = $id('shActs');
    var railWin = document.querySelector('.rail .rail-win');
    if (acts && railWin && acts.parentNode !== railWin) railWin.appendChild(acts);
    var bar = $id('shell');
    if (bar) { bar.hidden = true; bar.setAttribute('hidden', ''); }
  }

  /* ------------------------------------------------------------ 页面名 */
  /* 「动画页的时候上面还是漫画库字样」+「正式把漫画库改名为漫画」。
     原来是 lib/look/set/recycle 四档，动画页不在表里 → 落到兜底「漫画库」，
     所以切到动画页顶栏仍写着漫画库。现在补齐 anime，兜底也改「漫画」。 */
  var TAB_NAME = { run: '上传', lib: '漫画', anime: '动画', dl: '下载', look: '外观', set: '设置', recycle: '回收站' };
  function syncPage() {
    var el = $id('shPage');
    if (!el) return;
    var t = document.body.getAttribute('data-tab') || 'lib';
    el.textContent = TAB_NAME[t] || '漫画';
  }

  /* -------------------------------------------------------------- 状态 */
  function syncMax() {
    var b = $id('shMax');
    if (!b) return;
    b.setAttribute('aria-label', S.maxed ? '还原' : '最大化');
    b.classList.toggle('maxed', !!S.maxed);
  }

  function syncFull() {
    var pdOn = document.body.classList.contains('pd-open') || document.body.classList.contains('pd-vid');
    document.body.classList.toggle('shell-full', !!(S.full && !pdOn));
  }

  /** 把**本软件外观**的深/浅告诉宿主（DWM 深色标题/边框那一档）。
      主题的真源是 body.dark —— 只有 ui-appearance.js 的 applyLook 能改它；
      外观页换预设/字色时 applyLook 会回头调 SHELL.theme()，两边不会打架。
      取不到桥（浏览器/老 exe）就静默跳过。 */
  function syncNativeTheme() {
    try {
      if (!S.api || typeof S.api.mh_shell_theme !== 'function') return;
      S.api.mh_shell_theme(!!(document.body && document.body.classList.contains('dark')));
    } catch (e) { }
  }

  /** 问一次宿主，把所有状态刷一遍（resize / 恢复 / 全屏后都调它）。 */
  function refresh() {
    if (!S.api) return Promise.resolve(false);
    var r;
    try { r = S.api.mh_shell_info(); } catch (e) { return Promise.resolve(false); }
    return Promise.resolve(r).then(function (v) {
      if (!v || !v.ok) return false;
      S.info = v;
      S.maxed = !!v.maximized;
      S.full = !!v.fullscreen;
      syncMax();
      syncFull();
      syncEdges();
      return true;
    }).catch(function () { return false; });
  }

  /* -------------------------------------------------------- 按钮与拖动 */
  /** 最大化 / 还原走**同一颗按钮**：宿主那边是绝对语义（max / restore），
   *  所以前端必须按当前状态选动词。
   *
   *  「还原键不知为什么没反应」的根因就在这里：以前不管
   *  状态一律发 'max'，已经最大化时 `maximize()` 是空操作 —— 按钮等于死了。
   *  判据用最近一次 mh_shell_info 的 S.maxed（resize 事件会刷新它）。 */
  function maxToggle() {
    ctl(S.maxed ? 'restore' : 'max');
  }

  function ctl(what) {
    if (!S.api || typeof S.api.mh_shell_ctl !== 'function') return;
    var r;
    try { r = S.api.mh_shell_ctl(what); } catch (e) { return; }
    /* 控制端口 / 同源两条都失败时，别在控制台留 unhandledrejection；
       标题栏按钮静默失败比弹错误条好（用户点第二下就是重试）。 */
    if (r && typeof r.catch === 'function') r.catch(function () { });
    /* 最大化/还原要等窗口真的变了再读状态，所以延时问一次；
       最小化/关闭不用管返回值。 */
    if (what === 'max' || what === 'restore') {
      setTimeout(refresh, 90);
      setTimeout(refresh, 320);
    }
  }

  /* --------------------------------------------------------------- 渲染 */
  function render(info) {
    mountTopbar();
    S.info = info;
    S.api = bridge();

    var on = !!(info && info.ok && info.frameless);
    S.on = on;
    layout(on);

    document.body.classList.toggle('shell-degraded', !!(info && info.degraded));
    if (!on) { S.ready = true; return false; }

    var t = $id('shTitle');
    if (t) t.textContent = 'MangaNest';
    var v = $id('shVer');
    if (v) { try { v.textContent = 'v' + APP_VER; } catch (e) { } }

    /* ⚠ 这里**不能**再拿 info.dark 去改 body.dark。
       info.dark 是 Windows 的「应用模式」（注册表 AppsUseLightTheme），跟本软件的
       外观无关；外观页的 tone 才是唯一真源（ui-appearance.js 的 applyLook）。
       本机系统是浅色、软件里选的是暗夜釉色时，这一行会把 dark 摘掉：
       :root 那套浅色 token（--face / --face-2 / --face-3）全回来，而玻璃色、
       字色仍是 applyLook 写进去的深色内联值 —— 分段控件的选中片变成白底白字、
       卡片发白。 报的「更新后页面咋这个样子，得调一下再调回来」
       就是这条：随便点一下预设，applyLook 把 dark 加回来，看起来就"正常"了。
       现在只把**本软件**的明暗回传给宿主（DWM 深色边框），不动 class。 */
    syncNativeTheme();
    S.maxed = !!info.maximized;
    S.full = !!info.fullscreen;
    syncMax();
    syncFull();
    syncPage();

    topEdge();
    edgeStrips();
    bindResize();
    S.ready = true;
    return true;
  }

  /* ------------------------------------------------------------ 边缘缩放 */
  /* 窗口是 WS_POPUP，系统不给非客户区：边缘那几像素的命中测试落在页面里，
     永远是 HTCLIENT，宿主的窗口过程收不到 WM_NCHITTEST（实测）。所以边缘由
     前端认领 6px，让宿主替系统"按下"那颗非客户区鼠标键，之后是系统自己的
     模态缩放循环 —— 手感、八向光标、吸附都是原生的。

     为什么只认领 6px：再宽就会和内容抢点击（右侧还有滚动条）。 */
  var EDGE = 6;
  var CUR = { l: 'x', r: 'x', t: 'y', b: 'y',
              tl: 'nwse', br: 'nwse', tr: 'nesw', bl: 'nesw' };

  /* ★ 2026-10-29：`rightLimit()` 删了。
 它当年是为了绕开"滚动条上不派发 pointermove"：把右边界按
     `内容区右沿` 算，等于**往内缩了一个滚动条宽度（9~10px）**。
 加了真的 4px 拉伸条之后这个绕法就成了 bug ——
     「光标都远离一小部分距离了还能拉伸」，
     指的就是那 10px：人离窗口边还有一小段，箭头已经变成双向箭头了。

     现在：边界就是**窗口真正的右沿**（innerWidth）；但主内容区最右侧是原生滚动条
     （全局 6px + scrollbar-gutter:stable），右侧命中条会把它整条盖住导致窗口化时点不到/拖不动，
     所以不再创建 #shEdgeR；edgeAt 也会跳过滚动条区。右侧缩放仍可在顶栏/状态栏/上下角触发。 */

  /* 主内容区最右侧是原生滚动条（全局 6px + scrollbar-gutter:stable）。右侧不再盖命中条，
     否则窗口化时滚动条会被整条盖住、点不到也拖不动（最大化时命中条隐藏所以正常）。
     右侧缩放仍可在顶栏 / 状态栏 / 上下角（这些区域没有滚动条）触发；主内容区右侧让给滚动条。 */
  function inScrollbarZone(x, y) {
    var main = document.querySelector('main');
    if (!main || typeof main.getBoundingClientRect !== 'function') return false;
    var r = main.getBoundingClientRect();
    if (!r || y < r.top || y > r.bottom) return false;
    var sw = (typeof main.offsetWidth === 'number' && typeof main.clientWidth === 'number')
      ? (main.offsetWidth - main.clientWidth) : 6;
    if (!(sw > 0)) sw = 6;
    return x >= r.right - sw - 1;
  }

  function edgeAt(x, y) {
    var h = window.innerHeight;
    var iw = window.innerWidth;
    var w = iw;                       // 真正的窗口右沿，不再按滚动条往内缩
    if (!w || !h) return '';
    var l = x <= EDGE, r = x >= w - EDGE, t = y <= EDGE, b = y >= h - EDGE;
    if (r && inScrollbarZone(x, y)) r = false;
    if (t && l) return 'tl';
    if (t && r) return 'tr';
    if (b && l) return 'bl';
    if (b && r) return 'br';
    if (l) return 'l';
    if (r) return 'r';
    if (t) return 't';
    if (b) return 'b';
    return '';
  }

  /** 边缘光标：靠 <html> 上的类 + !important 压住页面自己的 cursor。 */
  function setCur(k) {
    var c = k ? (CUR[k] || '') : '';
    if (c === S.cur) return;
    S.cur = c;
    var h = document.documentElement;
    ['x', 'y', 'nwse', 'nesw'].forEach(function (n) {
      h.classList.toggle('mh-cur-' + n, n === c);
    });
  }

  function bindResize() {
    if (S.resizeBound) return;
    S.resizeBound = true;

    window.addEventListener('pointermove', function (ev) {
      if (!S.on || S.maxed || S.full) { setCur(''); return; }
      setCur(edgeAt(ev.clientX, ev.clientY));
    }, true);

    window.addEventListener('pointerdown', function (ev) {
      if (!S.on || S.maxed || S.full || ev.button !== 0) return;
      var k = edgeAt(ev.clientX, ev.clientY);
      if (!k) return;
      ev.preventDefault();
      ev.stopPropagation();
      setCur(k);
      if (!S.api || typeof S.api.mh_shell_drag !== 'function') return;
      try { S.api.mh_shell_drag(k); } catch (e) { }
    }, true);

    window.addEventListener('pointerleave', function () { setCur(''); });
    window.addEventListener('blur', function () { setCur(''); });
  }

  function addOverlay(id, cssText, host) {
    if ($id(id)) return;
    var d = document.createElement('div');
    d.id = id;
    d.setAttribute('aria-hidden', 'true');
    d.style.cssText = cssText;
    (host || document.body).appendChild(d);
  }

  /** 栏顶 6px 抠成 no-drag，让"上边缘 / 上面两个角"也能缩放。
      没这一条的话整条栏都是拖动区，上边缘永远被系统当成标题栏。 */
  function topEdge() {
    var host = document.querySelector('.rail') || document.body;
    if (host) addOverlay('shTopEdge', 'position:fixed;top:0;left:0;right:0;height:3px', host);
  }

  /* ------------------------------------------------------------ 边缘命中条 */
  /** 左 / 下两条 6px 的"真元素"，专门接管**最外面那几像素**。
   *
   *  为什么光有 pointermove 不够：
   *  书架右侧的滚动条是贴着窗口右边的（6px）。Chromium 在滚动条上
   *  **既不派发 pointermove，也不派发 pointerdown** —— 于是把鼠标怼到最边上时：
   *    · 光标还是普通箭头（认不出边缘）；
   *    · 按下那一下被滚动条吃掉，变成滚页面而不是拉伸。
   *
   *  ⚠ 右侧不能放命中条：之前有 #shEdgeR 盖住最右 6px，正好把整条滚动条盖死，
   *  窗口化时滚动条完全点不到（最大化时命中条隐藏所以正常）。现在右侧让给滚动条，
   *  右边缘缩放只在没有滚动条的顶栏/状态栏/上下角生效。
   */
  var EDGE_STRIP = [
    ['shEdgeL', 'position:fixed;left:0;top:0;bottom:0;width:' + EDGE + 'px;z-index:10055'],
    ['shEdgeB', 'position:fixed;left:0;right:0;bottom:0;height:' + EDGE + 'px;z-index:10055']
  ];

  /* 拉伸带宽度 = EDGE（6px），**紧贴窗口边缘**，不往里扩。
     它会把最右那 6px 连滚动条一起盖住 —— 鼠标在那儿不会变成滚动条，
     再往里才是滚动条的活儿（点它照样滚页面）。
 ⚠ 别为了"盖住滑动条"把它加宽（试过 12px，用户当场否掉：
       「光标都远离一小部分距离了还能拉伸」）。 */
  function edgeStrips() {
    EDGE_STRIP.forEach(function (it) { addOverlay(it[0], it[1]); });
    syncEdges();
  }

  /** 最大化 / 全屏时把三条收起来：那时根本没有"边缘可拉"这回事，
      留着只会让鼠标在最边上骗人。 */
  function syncEdges() {
    var hide = (S.maxed || S.full) ? 'none' : '';
    for (var i = 0; i < EDGE_STRIP.length; i++) {
      var e = $id(EDGE_STRIP[i][0]);
      if (e) e.style.display = hide;
    }
  }

  /* --------------------------------------------------------------- 绑定 */
  /** 按在栏上 = 拖动窗口。
   *
   *  为什么不是 CSS `app-region: drag`：WebView2 默认不支持 non-client region，
   *  那句 CSS 在 WebView2 里**完全无效**；就算打开，拖动会交给系统（Aero Snap
   *  半屏吸附），和"轻微贴边"的要求相反。
   *  所以这里只负责"按下"这一下，之后的光标跟踪 + 移动窗口全在宿主里跑，
   *  中间一帧都不经过 JS。
   *
   *  ⚠ 返回值**不要 await**：它在用户松手之后才回。
   */
  function bindDrag(bar) {
    bar.addEventListener('pointerdown', function (ev) {
      if (!S.on || ev.button !== 0) return;
      /* 按钮 / 链接 / 输入框不抢：它们在栏里，但点它们不该拖窗口 */
      var t = ev.target;
      if (t && t.closest && t.closest('button,a,input,select,textarea')) return;
      if (!S.api || typeof S.api.mh_shell_move_start !== 'function') return;
      ev.preventDefault();
      try { S.api.mh_shell_move_start(); } catch (e) { }
    });

    /* 双击栏 = 最大化/还原（宿主那边是绝对语义的 toggle） */
    bar.addEventListener('dblclick', function (ev) {
      if (!S.on) return;
      var t = ev.target;
      if (t && t.closest && t.closest('button,a,input,select,textarea')) return;
      ev.preventDefault();
      maxToggle();
    });
  }

  /* 按下点记在这里：拖动窗口边缘改尺寸时，pointerdown 也会落在右上角那几颗
     按钮上（关闭键正好在最角上），松手浏览器照样补一个 click ——
     以前这里直接 close，于是「拖一下窗口大小」= 退出软件。
     现在只有"按下和抬起几乎在同一点"才算点击。 */
  var SHELL_PRESS = null;

  function bindShellBtn(id, act) {
    var b = $id(id);
    if (!b) return;
    b.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) { SHELL_PRESS = null; return; }
      SHELL_PRESS = { id: id, x: ev.clientX, y: ev.clientY };
    });
    b.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var p = SHELL_PRESS;
      SHELL_PRESS = null;
      if (!p || p.id !== id) return;
      if (Math.abs(ev.clientX - p.x) > 4 || Math.abs(ev.clientY - p.y) > 4) return;
      act();
    });
  }

  function bind() {
    var bar = $id('shell');
    if (bar) {
      bindShellBtn('shMin', function () { ctl('min'); });
      bindShellBtn('shMax', maxToggle);
      bindShellBtn('shClose', function () { ctl('close'); });
      /* 手势被打断（切窗口、触控取消）时把按下点清掉，别让下一次点击拿到旧坐标 */
      window.addEventListener('pointercancel', function () { SHELL_PRESS = null; });
      window.addEventListener('blur', function () { SHELL_PRESS = null; });
    }
    var rail = document.querySelector('.rail');
    if (rail) bindDrag(rail);

    window.addEventListener('resize', function () {
      if (!S.on) return;
      refresh();
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && S.on) refresh();
    });

    /* 页名跟着页签走（只在有栏时有意义，监听着也不花钱） */
    try {
      window.addEventListener('mh:tabchange', syncPage);
    } catch (e) { }
  }

  /* ----------------------------------------------------------- 设置页 */
  function bindSettings() {
    var chk = $id('shellChk');
    if (!chk) return;
    /* 先按配置回填勾选状态。**以前这里从来没设过 checked** —— 打开设置页
       那个框永远是空的，用户以为自绘栏是关着的（真机上明明是开着的），
       点一下反而关掉了。真源是 config.json 的 windowShell（缺省 = custom）。 */
    (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (r) {
      var cfg = (r && r.config) || {};
      chk.checked = String(cfg.windowShell || '').toLowerCase() !== 'system';
    }).catch(function () { });

    /* 开关可用的前提：这个 exe 里有 mh_shell_info 且宿主支持 frameless。
       不支持就置灰 + 说明，不做"勾了没反应"的假开关。 */
    waitBridge(15000).then(function (a) {
      var hint = $id('shellHint');
      if (!a) {
        chk.disabled = true;
        chk.checked = false;
        if (hint) hint.textContent = '当前这个 exe 不支持自绘标题栏（需要重新出包的版本）。';
        return;
      }
      return Promise.resolve(a.mh_shell_info()).then(function (v) {
        var live = !!(v && v.ok && v.supported);
        chk.disabled = !live;
        if (hint) {
          hint.textContent = live
            ? '下次启动生效。拖动、八向缩放、拖到屏幕边会轻轻吸住（留 8px 缝）。'
            : '当前这个 exe 不支持自绘标题栏（需要重新出包的版本）。';
        }
      }).catch(function () { });
    });

    chk.onchange = function () {
      var on = !!chk.checked;
      post('/api/config', { windowShell: on ? 'custom' : 'system', uiChrome: '' }).then(function () {
        toast(on ? '下次启动换成自绘标题栏' : '下次启动恢复系统标题栏', 3000);
      }).catch(function (e) {
        toast('切换失败：' + ((e && e.message) || e), 4000);
        chk.checked = !on;
      });
    };
  }

  /* --------------------------------------------------------------- 入口 */
  function init() {
    mountTopbar();
    bind();
    var drawn = false;
    var t0 = Date.now();

    /** 拿到桥就把栏画出来。画过就不再画（render 会重排整页）。 */
    function apply(a) {
      if (drawn || !a) return Promise.resolve(false);
      var r;
      try { r = a.mh_shell_info(); } catch (e) { return Promise.resolve(false); }
      return Promise.resolve(r).then(function (v) {
        if (!v || !v.ok || !v.frameless) return false;
        drawn = true;
        return render(v);
      }).catch(function () { return false; });
    }

    var p = waitBridge(1200).then(function (a) {
      return a ? apply(a) : render(null);
    }).catch(function () { return render(null); });

    /* ★ 桥可能来得**比 1.2 秒晚得多**。
     *
     * 宿主在 WebView2 的「导航完成」之后才注入 window.manganest。
     * 所以这里加两道保险：① 轮询到 20 秒；② manganestready 什么时候来就什么时候补画。
     */
    var tick = setInterval(function () {
      var a = bridge();
      if (a) { clearInterval(tick); apply(a); }
      else if (Date.now() - t0 > 20000) clearInterval(tick);
    }, 250);
    window.addEventListener('manganestready', function () {
      var a = bridge();
      if (a) { clearInterval(tick); apply(a); }
    });

    /* 播放器开着（pd-open / pd-vid）时 syncFull 不挂 shell-full；播放器关闭全屏或
       关闭播放器时 body class 变化，这里只在 pd 状态翻转时重算一次，防死循环。 */
    if (typeof MutationObserver === 'function' && document.body) {
      var lastPdFlag = document.body.classList.contains('pd-open') || document.body.classList.contains('pd-vid');
      var moPd = new MutationObserver(function () {
        var pdFlag = document.body.classList.contains('pd-open') || document.body.classList.contains('pd-vid');
        if (pdFlag === lastPdFlag) return;
        lastPdFlag = pdFlag;
        syncFull();
      });
      moPd.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }

    bindSettings();
    return p;
  }

  return {
    init: init,
    refresh: refresh,
    theme: syncNativeTheme,
    _state: S,
    BAR_H: BAR_H
  };
})();
