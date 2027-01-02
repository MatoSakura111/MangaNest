/* ============================================================================
   MangaNest 页面内停靠播放器
   ----------------------------------------------------------------------------
   口径：
     「此页面还没点，播放器就出来了」            → 只有点播放/双击剧集才建
     「应该和详情页联动有动画地接合在一块，
       此页内容此时可以往左边靠，让位给播放器」  → 详情卡缩左 + 播放器滑入
     「切屏或者其它操作回到原来位置后，无法切回去了」→ 全屏/退出都按当前状态重排
     「超分插帧无法更改，点击没有用」            → 增强菜单即时生效（不重开一集）
     「全屏内部上面的栏根本看不到」              → 顶栏永远保留，全屏也在
     「无法切换音轨和字幕的视频，下面两个还在」  → 轨数不够就不摆按钮
     「这三个选项没有漫画阅读器里做的舒服流畅」  → 照阅读器二级菜单的口径：
                                                   右侧抽屉 + 分段按钮 + 缓动

   结构：
     .pdock
       ├─ .pdtop      34px：返回 / 圆点 / 番名 · 第几话 / 增强
       ├─ .pdbody
       │    ├─ .pdstage   原生视频子窗挂在这里（宿主按矩形摆）
       │    └─ .pdmenu    右侧抽屉：增强 / 字幕 / 音轨（视频不被盖住）
       └─ .pdbottom   52px：播放 / 时间 / 进度 / 音量 / 字幕 / 音轨 / 全屏

2026-11-24 B1（已定）：视频窗改成**压在 WebView2 下面**，网页成了
   盖在画面上的透明层。于是抽屉和右键菜单都变成真正的浮层：
     · 画面尺寸不再被栏/抽屉挤压，60fps 插帧也不会因为改矩形掉帧；
     · 右键菜单出现时视频继续播，不用再"黑一下"；
     · 单击/双击/右键全部是 DOM 事件（宿主那套鼠标轮询已删）。

   宿主契约（/api/host/*）：
     mh_player_attach {x,y,w,h}      建/复用视频子窗（CSS px，宿主换物理像素）
     mh_player_layout {x,y,w,h}      只挪位置
     mh_player_open   {path|url,title,start}   由服务端 /api/anime/open 调用
     mh_player_cmd    (action, arg)
     mh_player_enhance {frame,super,tier}      改配置并立刻生效
     mh_player_detach                停 mpv + 销毁子窗
     mh_set_fullscreen (on)          主窗全屏
   ============================================================================ */
window.MHPLAYER = (function () {
  'use strict';

  var A = (window.manganest && window.manganest.api) || null;
  var $ = function (id) { return document.getElementById(id); };

  var ICON = {
    play: '<svg viewBox="0 0 16 16"><path d="M4.6 3.1 12.4 8l-7.8 4.9Z" fill="currentColor" stroke="none"/></svg>',
    pause: '<svg viewBox="0 0 16 16"><path d="M5.1 3.2v9.6M10.9 3.2v9.6" stroke-width="2"/></svg>',
    replay: '<svg viewBox="0 0 16 16"><path d="M3.4 8a4.6 4.6 0 1 0 1.4-3.3"/><path d="M3.1 2.8v3.1h3.1"/></svg>',
    vol: '<svg viewBox="0 0 16 16"><path d="M3 6h2.2L8 3.5v9L5.2 10H3z"/><path d="M10.2 5.7a3.3 3.3 0 0 1 0 4.6"/><path d="M12.1 4a5.8 5.8 0 0 1 0 8"/></svg>',
    mute: '<svg viewBox="0 0 16 16"><path d="M3 6h2.2L8 3.5v9L5.2 10H3z"/><path d="m10.3 6.2 3.3 3.6M13.6 6.2l-3.3 3.6"/></svg>',
    full: '<svg viewBox="0 0 16 16"><path d="M2.9 6V2.9H6M10 2.9h3.1V6M13.1 10v3.1H10M6 13.1H2.9V10"/></svg>',
    exit: '<svg viewBox="0 0 16 16"><path d="M6 2.9V6H2.9M13.1 6H10V2.9M10 13.1V10h3.1M2.9 10H6v3.1"/></svg>',
    close: '<svg viewBox="0 0 16 16"><path d="m4 4 8 8M12 4l-8 8"/></svg>',
    prev: '<svg viewBox="0 0 16 16"><path d="M4.3 3.2v9.6" stroke-width="1.9"/><path d="M12.4 3.4v9.2L5.6 8Z" fill="currentColor" stroke="none"/></svg>',
    next: '<svg viewBox="0 0 16 16"><path d="M11.7 3.2v9.6" stroke-width="1.9"/><path d="M3.6 3.4v9.2L10.4 8Z" fill="currentColor" stroke="none"/></svg>',
    /* 顶栏两颗 chip 的图标（「这图中几个有字的设置都应该整一个图标」）。
       一律 1.5 描边、和底栏那排线性图标同一套；选集=列表、增强=闪电。 */
    list: '<svg viewBox="0 0 16 16"><path d="M3 4.4h10M3 8h10M3 11.6h6.4"/></svg>',
    spark: '<svg viewBox="0 0 16 16"><path d="M9.4 2.2 4 8.9h3.4l-.8 4.9 5.4-6.9H8.6z"/></svg>',
    /* 底栏两颗文字 chip：字幕（字幕条）/ 音轨（音符）/ 弹幕（气泡），和顶栏同一套线 */
    subs: '<svg viewBox="0 0 16 16"><path d="M2.6 3.8h10.8v8.4H2.6z"/><path d="M5 10h3"/><path d="M9.4 10h2.2"/></svg>',
    audio: '<svg viewBox="0 0 16 16"><path d="M6.4 11.8V4.6l6.2-1.2v7"/><circle cx="4.9" cy="12.1" r="1.5"/><circle cx="11.1" cy="10.9" r="1.5"/></svg>',
    dm: '<svg viewBox="0 0 16 16"><path d="M2.6 4.2h10.8M2.6 8h7.6M5.8 11.8h7.6"/></svg>',
    check: '<svg viewBox="0 0 16 16"><path d="M3.2 8.4 6.5 11.6 12.8 4.6" stroke-width="1.9"/></svg>',
    upload: '<svg viewBox="0 0 16 16"><path d="M8 10.6V3.4M5.2 6.2 8 3.4l2.8 2.8"/><path d="M2.8 11.2v1.6h10.4v-1.6"/></svg>',
    info: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.6"/><path d="M8 7.3v3.5M8 5.2h.01" stroke-width="1.8"/></svg>',
    globe: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.6"/><path d="M2.6 8h10.8M8 2.4c1.6 1.5 2.4 3.4 2.4 5.6S9.6 12.1 8 13.6C6.4 12.1 5.6 10.2 5.6 8S6.4 3.9 8 2.4Z"/></svg>',
    off: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.4"/><path d="m4.2 4.2 7.6 7.6"/></svg>',
    chev: '<svg viewBox="0 0 16 16"><path d="m6.2 4.2 3.8 3.8-3.8 3.8"/></svg>',
    /* OSD 用的两个「快进 / 快退」：两道折角，和底栏的上一集/下一集区分开 */
    ff: '<svg viewBox="0 0 24 24"><path d="M4 6l7 6-7 6Z" fill="currentColor" stroke="none"/><path d="M13 6l7 6-7 6Z" fill="currentColor" stroke="none"/></svg>',
    rew: '<svg viewBox="0 0 24 24"><path d="M20 6l-7 6 7 6Z" fill="currentColor" stroke="none"/><path d="M11 6l-7 6 7 6Z" fill="currentColor" stroke="none"/></svg>',
    pip: '<svg viewBox="0 0 16 16"><rect x="2" y="3" width="12" height="10" rx="2"/><rect x="8" y="8" width="4.8" height="3.4" rx="1" fill="currentColor" stroke="none"/></svg>',
    restore: '<svg viewBox="0 0 16 16"><path d="M6 3H3v3M10 13h3v-3M3 6l4-4M13 10l-4 4"/></svg>'
  };

  var ANIM_MS = 220;    /* 抽屉开合时长，和 CSS transition 同一个数 */
  /* 上下栏自动收回固定 1700ms，不提供配置开关。 */
  var BARS_MS = 1700;
  /* 边缘贴边唤出判据：需停住 EDGE_DWELL 才唤出，快速划过不触发。 */
  var EDGE_TOP = 38;     /* 距画面上沿触发高度（CSS px） */
  var EDGE_BOT = 56;     /* 距画面下沿触发高度（CSS px） */
  var EDGE_DWELL = 120;  /* 停在边缘多久才唤出（毫秒） */

  /* 全软件统一的三点呼吸：core.js 的 dotsHtml()，keyframes 是 rlBounce。
     载入时视频窗会先藏起来，所以这三点是真能看见的（不是被原生窗盖住）。 */
  var DOTS = window.dotsHtml
    ? dotsHtml()
    : '<span class="afdots"><i></i><i></i><i></i></span>';

  /* 音量：滑块固定 0–100，实际音量 = 滑块 × VOL_SCALE。滑块 50 格 =
     原来的 100%，100 格 = 200%；100 以上是 mpv 的软件增益，可能削波。
     内核的 `volume-max` 必须 ≥ 100 × VOL_SCALE（见 src-tauri/.../opts.rs）。 */
  var VOL_SCALE = 2;

  var S = {
    open: false,
    closingP: null,
    lastSnap: null,
    lastSeekFlushPos: -1,
    full: false,
    root: null,
    wrap: null,
    st: null,
    timer: 0,
    dragSeek: false,
    menu: '',
    menuRenderedKind: '',
    /* 贴边停留计时（见 onCursor）：0 = 没在计时 */
    edgeT: 0,
    menuSig: '',
    plugins: null,
    keyHandler: null,
    roam: null,
    raf: 0,
    msgT: 0,
    /* 中央 OSD 的收起定时器 */
    osdT: 0,
    sayText: '',
    sayUntil: 0,
    /* 上下栏：bars = 现在是否露出；barsT = 收起的定时器 */
    bars: true,
    barsT: 0,
    /* 停靠时左页被关闭：播放器留全宽继续播，此时返回/Esc 关播放器回动画库 */
    cardClosed: false,
    /* 'detail' | 'finder' | 'standalone'：关播放器时决定是留下宿主还是整层退掉 */
    hostKind: '',
    /* 外壳圆角（--pd-r）的缓存；null = 还没读过；rKey = 缓存对应的状态 */
    r: null,
    rKey: '',
    /* 片源显示比例缓存（见 sourceAspect）；-1 = 还没算过 */
    vAspect: -1,
    /* 全屏切换的防抖时间戳（用户连点两下不该来回切） */
    fullAt: 0,
    /* 全屏切换期间锁住外壳过渡的定时器（见 setFull / .pd-snap） */
    snapT: 0,
    /* 收掉抽屉的那一下点击不算播放/暂停（时间戳，见 bind 里的 pointerdown） */
    clickMute: 0,
    /* 收掉**右键菜单**的那一下点击也不算播放/暂停（
       「右键呼出菜单后想关闭需要左键画面，但此时左键仍是暂停功能」） */
    ctxMute: 0,
    /* Esc 闸门：一次按键只退一层（时间戳，见 esc） */
    escAt: 0,
    /* 手动换源的目标源：非空时 chip 显示"切换中"，侧栏锁定 */
    srcPending: '',
    /* 全屏切换中：先藏视频窗，等窗口/页面都稳定再显示，避免"小窗闪一下" */
    fullSwitch: false,
    /* 上一次发给宿主的视频矩形（见 layoutOnce / tick）：位置变了才重发 */
    sentVid: null,
    /* 上一次写进 CSS 的洞签名（见 syncHole）：每帧对账没变就不写 */
    holeKey: '',
    /* 缓冲三点的延迟 / 最短停留计时（见 paintTip） */
    tipT: 0,
    tipWantAt: 0,
    tipAt: 0,
    tipWant: false,
    /* 新会话 / 换集：进度键带会话代次+mediaGen，首拍必发 POST。 */
    /* 片尾只触发一次自动下一集（ended 的上升沿） */
    lastEnded: false,
    /* 切集在飞锁 / 当前集身份 / 切集原因（04A） */
    advancePending: false,
    currentEpIdentity: '',
    switchReason: '',
    /* 媒体代次：ensure/open/goQueue/close/setOnsrc 换媒体时递增 */
    mediaGen: 0,
    /* 会话代次：close 时递增 */
    sessionSeq: 0,
    /* 选集队列：close 清空并递增 queueToken 作废旧会话回调 */
    queue: null,
    queueToken: 0,
    /* 播放器会话代次：close 起手递增，旧 finish 不得清新会话 */
    gen: 0,
    closing: false,
    /* 片尾前 3 分钟只发一次“准备下一集”的钩子 */
    nearEndFired: false,
    /* 片尾连播卡：hidden → showing → dismissed，同一集只弹一次 */
    nextCard: 'hidden',
    nextCardKey: '',
    /* 「留在本集」：本集不再弹，也取消 ended 自动下一集（换集清零） */
    stayOnEp: false,
    /* 设置项「片尾连播卡」，默认开；读不到 config 也按默认 */
    nextCardCfg: true,
    /* 画中画小窗：mini = 当前已缩成右下角小窗；miniTab = 缩小时所在标签 */
    mini: false,
    miniTab: '',
    pdMiniCfg: true,
    /* 设置项「停靠时左页默认收起」：首次打开播放器时按它决定是否加 pd-peek */
    pdPeekDefault: true,
    /* 乐观进度位置与锁窗：快进/拖动瞬间同步进度条与时间，不等待后端轮询回写 */
    optPos: -1,
    optUntil: 0,
    dragPreviewAt: 0,
    /* 章节 / 跳过 OP-ED / 轨道记忆 / 弹幕 / 悬停预览状态 */
    chapSig: '',
    skipAct: null,
    /* 自动跳过片头/片尾每集状态机（按 mediaGen/epKey 隔离，切集/换源自动重置） */
    autoSkip: null,
    prefAppliedKey: '',
    dm: null,
    dmKey: '',
    dmLastMedia: '',
    dmReqSeq: 0,
    dmLoading: false,
    dmErr: '',
    dmStarted: false,
    dmAnchorPos: -1,
    dmProbeT: 0,
    prevT: 0,
    prevLastSec: -1,
    prevReqSeq: 0
  };

  var C = {
    S: S, ICON: ICON, $: $, A: A,
    ANIM_MS: ANIM_MS, BARS_MS: BARS_MS, EDGE_TOP: EDGE_TOP, EDGE_BOT: EDGE_BOT,
    EDGE_DWELL: EDGE_DWELL, DOTS: DOTS, VOL_SCALE: VOL_SCALE,
    ensure: ensure, close: close, floatIn: floatIn, redock: redock
  };
  Object.assign(
    C,
    window.MHPD_DOM(C),
    window.MHPD_STAGE(C),
    window.MHPD_MENU_UI(C),
    window.MHPD_PAINT(C),
    window.MHPD_ENH_PROMPT(C),
    window.MHPD_ENH(C),
    window.MHPD_CHAPTERS(C),
    window.MHPD_DANMAKU_UI(C),
    window.MHPD_LOOK(C),
    window.MHPD_KEYS(C),
    window.MHPD_CTX(C),
    window.MHPD_MINI(C)
  );
  var SRC = window.MHPD_ONSRC({
    S: S, $: $, sec: C.sec, card: C.card, checkSvg: ICON.check, smoothText: C.smoothText,
    closeMenu: C.closeMenu, renderMenu: C.renderMenu
  });
  C.SRC = SRC;
  C.resetAutoSkip = autoSkipReset;

  /* ------------------------------------------------------- 选集队列会话守卫
     setQueue 为队列登记 token/series；close() 清空并作废旧 token；goQueue/
     stepQueue/requestAdvance 与 S.queue.play 包装执行前校验当前会话，防跨番串台。 */
  var qBaseSet = typeof C.setQueue === 'function' ? C.setQueue : null;
  var qBaseGo = typeof C.goQueue === 'function' ? C.goQueue : null;

  function qSeriesKey(meta) {
    if (typeof meta === 'string') return meta;
    if (!meta || typeof meta !== 'object') return '';
    return String(meta.series || meta.key || meta.dir || meta.title || meta.name || '');
  }

  function qIsValid() {
    var q = S.queue;
    return !!(q && q.token && q.token === S.queueToken
      && Array.isArray(q.items) && q.items.length > 0
      && typeof q.play === 'function');
  }

  function qCoversPath(path) {
    var p = String(path || '');
    if (!p || !qIsValid()) return false;
    var items = S.queue.items || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i] && String(items[i].path || '') === p) return true;
    }
    return false;
  }

  function qSet(items, index, playFn, meta) {
    var token = (S.queueToken = (S.queueToken || 0) + 1);
    var wrapped = typeof playFn === 'function' ? function (i) {
      if (S.queueToken !== token) return;
      var cur = S.queue;
      if (!cur || cur.token !== token || cur.play !== wrapped) return;
      return playFn(i);
    } : null;
    if (qBaseSet) qBaseSet(items, index, wrapped);
    else {
      S.queue = {
        items: Array.isArray(items) ? items.slice() : [],
        index: Math.max(0, Number(index) || 0),
        play: wrapped
      };
      if (typeof C.paintQueueBtn === 'function') C.paintQueueBtn();
      if (S.menu === 'queue') { S.menuSig = ''; if (typeof C.renderMenu === 'function') C.renderMenu(); }
    }
    var q = S.queue;
    if (q) {
      q.token = token;
      q.series = qSeriesKey(meta);
      q.play = wrapped;
    }
    return q;
  }

  function qClear() {
    S.queue = null;
    S.queueToken = (S.queueToken || 0) + 1;
    if (typeof C.paintQueueBtn === 'function') C.paintQueueBtn();
    if (S.menu === 'queue') { S.menuSig = ''; if (typeof C.renderMenu === 'function') C.renderMenu(); }
  }

  function qGo(i, reason) {
    if (!qIsValid()) return false;
    var idx = Number(i);
    if (!(idx >= 0 && idx < S.queue.items.length)) return false;
    if (!qBaseGo) return false;
    var token = S.queueToken;
    var q = S.queue;
    var ret = qBaseGo(idx, reason);
    if (ret && (S.queueToken !== token || S.queue !== q)) return false;
    return ret;
  }

  function qStep(dir) {
    if (!qIsValid()) return;
    var i = S.queue.index + dir;
    if (i < 0 || i >= S.queue.items.length) return;
    return qGo(i, 'step');
  }

  function qAdvance(reason) {
    if (!qIsValid()) return false;
    if (S.advancePending && S.switchReason) return false;
    var i = S.queue.index + 1;
    if (i >= S.queue.items.length) return false;
    return qGo(i, reason || 'advance');
  }

  C.setQueue = qSet;
  C.clearQueue = qClear;
  C.queueCoversPath = qCoversPath;
  C.goQueue = qGo;
  C.stepQueue = qStep;
  C.requestAdvance = qAdvance;
  C.queueHas = function () { return !!(qIsValid() && S.queue.items.length > 1); };

  /* 自动跳过片头/片尾：复用每拍 paint 的章节绘制钩子（300ms 可见 tick / 宿主推送），
     不新增轮询；开关按番记忆在 MHPlayerExtras，默认关闭。 */
  var basePaintChaptersAndSkip = C.paintChaptersAndSkip;
  C.paintChaptersAndSkip = function (s, pos, dur) {
    basePaintChaptersAndSkip(s, pos, dur);
    autoSkipOnPaint(s, pos, dur);
  };

  function autoSkipReset() {
    if (S.autoSkip && window.MHPlayerExtras) {
      window.MHPlayerExtras.resetAutoSkipState(S.autoSkip, -1, '');
    }
    S.autoSkip = null;
  }

  function autoSkipUndoAction(gen) {
    var EX = window.MHPlayerExtras;
    if (!EX || !S.open || !S.autoSkip) return;
    if ((Number(S.mediaGen) || 0) !== gen) return;
    var u = EX.takeAutoSkipUndo(S.autoSkip, gen);
    if (!u) return;
    optimisticSeek(u.from);
    osd(ICON.rew, '已回到跳过前');
    sendCmd('seek', u.from, { sync: true });
  }

  function autoSkipOnPaint(s, pos, dur) {
    var EX = window.MHPlayerExtras;
    if (!EX || !S.open || !s || S.closing) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!S.autoSkip) S.autoSkip = EX.createAutoSkipState();
    var gen = Number(S.mediaGen) || 0;
    var epKey = String(s.media || s.path || s.url || s.title || '')
      + '|' + (S.queue ? S.queue.index : 0);
    var key = currentSeriesKey();
    var pref = key ? EX.getSeriesPref(key) : {};
    var playing = s.phase === 'playing' && !s.ended
      && s.buffering !== true && s.switching !== true
      && !S.dragSeek && !S.menu && !(C.ctxOpen && C.ctxOpen());
    var act = EX.autoSkipStep(S.autoSkip, {
      gen: gen, epKey: epKey, pos: pos, dur: dur,
      chapters: s.chapters, pref: pref, playing: playing,
      hidden: typeof document !== 'undefined' && !!document.hidden
    });
    if (!act) return;
    optimisticSeek(act.target);
    var kindLabel = act.kind === 'op' ? '片头' : '片尾';
    osd(ICON.ff, '已跳过' + kindLabel + ' · 可撤回(Ctrl+Z)');
    sendCmd('seek', act.target, { sync: true });
    if (window.MHUNDO && typeof window.MHUNDO.push === 'function') {
      var undoGen = gen;
      var msg = '已自动跳过' + kindLabel;
      window.MHUNDO.push({
        msg: msg, label: msg, duration: 6000,
        undo: function () { autoSkipUndoAction(undoGen); }
      });
    }
  }

  var host = C.host, mount = C.mount, paintUnder = C.paintUnder, clearUnder = C.clearUnder,
      releaseDock = C.releaseDock, setQueue = C.setQueue;
  var miniCfgLoad = C.miniCfgLoad, onMiniCfgEvt = C.onMiniCfgEvt,
      onTabLeave = C.onTabLeave, onTabEnter = C.onTabEnter, restoreMiniToTab = C.restoreMiniToTab;
  var getJSON = C.getJSON, postJSON = C.postJSON;

  var stageRect = C.stageRect, videoRect = C.videoRect, layoutOnce = C.layoutOnce,
      syncLayer = C.syncLayer, syncHole = C.syncHole,
      onWinResize = C.onWinResize, watchStart = C.watchStart, watchStop = C.watchStop,
      settle = C.settle, setFull = C.setFull, applyFull = C.applyFull,
      barsCanHide = C.barsCanHide, paintBars = C.paintBars, showBars = C.showBars,
      scheduleHide = C.scheduleHide, hideBars = C.hideBars, onCursor = C.onCursor;
  var menuSig = C.menuSig, closeMenu = C.closeMenu, openMenu = C.openMenu, renderMenu = C.renderMenu,
      sec = C.sec, card = C.card, opt = C.opt, switchRow = C.switchRow, sliderRow = C.sliderRow;
  var tickNow = C.tickNow, smoothText = C.smoothText, paintTip = C.paintTip,
      reportProgress = C.reportProgress, flushProgress = C.flushProgress, resetProgress = C.resetProgress,
      paint = C.paint, tick = C.tick, say = C.say,
      osd = C.osd, osdOff = C.osdOff, pushVol = C.pushVol, volUI = C.volUI, isPaused = C.isPaused;
  var maybePromptEnhanceOnce = C.maybePromptEnhanceOnce;
  var frameMode = C.frameMode, modeLabel = C.modeLabel, heightOf = C.heightOf, heightLabel = C.heightLabel,
      renderEnh = C.renderEnh, setEnh = C.setEnh, stopEnhPoll = C.stopEnhPoll;
  var currentSeriesKey = C.currentSeriesKey, rememberTrackChoice = C.rememberTrackChoice,
      renderSubTuning = C.renderSubTuning, maybeRestoreSeriesPrefs = C.maybeRestoreSeriesPrefs,
      paintChaptersAndSkip = C.paintChaptersAndSkip, runSkipAction = C.runSkipAction,
      hideNextCard = C.hideNextCard, nextCardPlayNow = C.nextCardPlayNow, nextCardStay = C.nextCardStay,
      paintNextCard = C.paintNextCard, nextCardCfgLoad = C.nextCardCfgLoad,
      hideSeekPreview = C.hideSeekPreview, updateSeekPreview = C.updateSeekPreview;
  var currentDmMediaKey = C.currentDmMediaKey, resetDmPlaybackGate = C.resetDmPlaybackGate,
      resetDanmakuForMedia = C.resetDanmakuForMedia, syncDmStatusNodes = C.syncDmStatusNodes,
      loadDanmaku = C.loadDanmaku, toggleDanmaku = C.toggleDanmaku,
      paintDmChip = C.paintDmChip, renderDanmakuMenu = C.renderDanmakuMenu;
  var glassApply = C.glassApply, glassLoad = C.glassLoad, renderLook = C.renderLook,
      bindMenuResize = C.bindMenuResize, bindGlassSync = C.bindGlassSync;
  var INPUT = C.INPUT, sendCmd = C.sendCmd, applySpeed = C.applySpeed, stepSpeed = C.stepSpeed,
      clickCancel = C.clickCancel, clickDrop = C.clickDrop, clickQueue = C.clickQueue,
      fmtSeekDelta = C.fmtSeekDelta, optimisticSeek = C.optimisticSeek,
      currentSeekBase = C.currentSeekBase, fireInput = C.fireInput,
      bindKeys = C.bindKeys, unbindKeys = C.unbindKeys, bindStageClicks = C.bindStageClicks;
  var contextMenu = C.contextMenu, ctxClose = C.ctxClose, ctxOpen = C.ctxOpen;




  /** 底栏真实高度写进 --pd-bar / --pd-safe-b（字体缩放、窄窗换行都以实测为准）。 */
  function syncBarMetrics() {
    var root = S.root;
    var bar = root && root.querySelector ? root.querySelector('.pdbottom') : null;
    var rr = root && root.getBoundingClientRect ? root.getBoundingClientRect() : null;
    var br = bar && bar.getBoundingClientRect ? bar.getBoundingClientRect() : null;
    var h = (rr && br && rr.bottom > br.top) ? Math.round(rr.bottom - br.top) : 88;
    if (!(h > 0)) h = 88;
    var docEl = document.documentElement;
    if (docEl && docEl.style && docEl.style.setProperty) {
      docEl.style.setProperty('--pd-bar', h + 'px');
      docEl.style.setProperty('--pd-safe-b', 'calc(var(--pd-bar) + 12px)');
    }
    if (root && root.style && root.style.setProperty) {
      root.style.setProperty('--pd-bar', h + 'px');
      root.style.setProperty('--pd-safe-b', 'calc(var(--pd-bar) + 12px)');
    }
  }

  function bindBarMetrics() {
    syncBarMetrics();
    if (S.barRO) { try { S.barRO.disconnect(); } catch (e) { } S.barRO = null; }
    if (window.ResizeObserver && S.root && S.root.querySelector) {
      var bar = S.root.querySelector('.pdbottom');
      if (bar) {
        S.barRO = new window.ResizeObserver(function () { syncBarMetrics(); });
        S.barRO.observe(bar);
      }
    }
    window.addEventListener('resize', syncBarMetrics);
  }

  function unbindBarMetrics() {
    if (S.barRO) { try { S.barRO.disconnect(); } catch (e) { } S.barRO = null; }
    window.removeEventListener('resize', syncBarMetrics);
  }

  /** 底栏真实高度写进 --pd-bar / --pd-safe-b（字体缩放、窄窗换行都以实测为准）。 */
  function syncBarMetrics() {
    var root = S.root;
    var bar = root && root.querySelector ? root.querySelector('.pdbottom') : null;
    var rr = root && root.getBoundingClientRect ? root.getBoundingClientRect() : null;
    var br = bar && bar.getBoundingClientRect ? bar.getBoundingClientRect() : null;
    var h = (rr && br && rr.bottom > br.top) ? Math.round(rr.bottom - br.top) : 88;
    if (!(h > 0)) h = 88;
    var docEl = document.documentElement;
    if (docEl && docEl.style && docEl.style.setProperty) {
      docEl.style.setProperty('--pd-bar', h + 'px');
      docEl.style.setProperty('--pd-safe-b', 'calc(var(--pd-bar) + 12px)');
    }
    if (root && root.style && root.style.setProperty) {
      root.style.setProperty('--pd-bar', h + 'px');
      root.style.setProperty('--pd-safe-b', 'calc(var(--pd-bar) + 12px)');
    }
  }

  function bindBarMetrics() {
    syncBarMetrics();
    if (S.barRO) { try { S.barRO.disconnect(); } catch (e) { } S.barRO = null; }
    if (window.ResizeObserver && S.root && S.root.querySelector) {
      var bar = S.root.querySelector('.pdbottom');
      if (bar) {
        S.barRO = new window.ResizeObserver(function () { syncBarMetrics(); });
        S.barRO.observe(bar);
      }
    }
    window.addEventListener('resize', syncBarMetrics);
  }

  function unbindBarMetrics() {
    if (S.barRO) { try { S.barRO.disconnect(); } catch (e) { } S.barRO = null; }
    window.removeEventListener('resize', syncBarMetrics);
  }

  /* 最小有效舞台（CSS px）。与 `src-tauri/src/video_surface.rs` 的 want 门槛
     共用同一个数：小于它的矩形是布局过渡里的细缝，挖洞会挖出一条错位的色块。
     24 是实测里 330×13 细缝色块定下的下限（见 video_surface.rs）。 */
  /* ------------------------------------------------------------- 打开与关闭 */

  function ensure() {
    if (!A) return Promise.reject(new Error('没有宿主桥：请从 MangaNest 桌面程序打开'));
    if (!S.closing && S.open && S.wrap && document.contains(S.wrap)) {
      /* 宿主可能被更上层的弹层盖住了（详情卡上又开搜索页）：挪到最上层那一页，
         否则播放器在下面播、用户在上面看搜索页 —— 又是“视频在放但看不见”。 */
      var mods = document.querySelectorAll('.modal.anidetail, .modal.anifinder, .modal.tagpick');
      var top = mods.length ? mods[mods.length - 1] : null;
      if (top && S.wrap !== top) redock(top);
      return Promise.resolve();
    }
    return maybePromptEnhanceOnce().then(function (go) {
      /* 弹层被 × / Esc 关掉：这次就是不想看，别再自作主张开播放器。 */
      if (go === false) return;
      /* 先读配置再 mount：mount 首次停靠时按 pdPeekDefault 决定左页默认收起/展开。 */
      return Promise.resolve(miniCfgLoad()).then(function () {
        /* PL-01：旧会话必须等 close() 退场完成再 mount，禁止同拍重建。 */
        var pre = Promise.resolve();
        var keepQ = S.queue;
        var keepTok = S.queueToken;
        if (S.open || S.closing || S.root) {
          pre = Promise.resolve(close(true)).then(function () {
            /* close 已清旧会话队列；调用方在 ensure 前为本番新设的队列接管到新会话。 */
            if (keepQ && keepTok === keepQ.token && !S.queue) {
              S.queue = keepQ;
              S.queueToken = keepTok;
              if (typeof C.paintQueueBtn === 'function') C.paintQueueBtn();
            }
          });
        }
        return pre.then(function () {
        S.gen = (S.gen || 0) + 1;
        S.mediaGen = (S.mediaGen || 0) + 1;
        S.advancePending = false;
        S.currentEpIdentity = '';
        S.switchReason = '';
        /* 新会话不得继承上一轮的左页收起态/Esc 闸门（防残留误派 mh-player-gone 或吞首击 Esc）。 */
        S.cardClosed = false;
        S.escAt = 0;
        S.open = true;
        /* 新会话：进度去重/队列复位（首拍必发 POST）。 */
        if (resetProgress) resetProgress();
        /* 上一轮的状态一个都不能带进来：`S.vidShown` 还是 true 的话，
           第一拍 paint 就会在"视频窗还没建"的时候开洞 —— 那就是一块桌面。
           `S.r` 也要重读（换过预设/改过 --pd-r）。 */
        S.vidShown = false;
        S.r = null;
        S.rKey = '';
        S.sentVid = null;                // 上一轮下发的矩形作废：attach 必须重发一次
        S.holeKey = '';                  // 洞签名同样作废（否则第一次 syncHole 会跳过）
        S.vAspect = -1;                  // 换了一集：比例缓存作废，paint 会重算
        clickCancel();                   // 上一轮排队的单击不许跨集落地
        S.st = null;
        resetDmPlaybackGate(false);
        mount();
        bindBarMetrics();
        watchStart();                    // 位置跟随（rAF）：卡片收起等"只挪位置"的变化
        SRC.paintSrcChip();
        glassLoad();
        nextCardCfgLoad();
        /* 先把宿主那层黑背衬铺起来，再挂视频层。
           这段时间页面已经 pd-vid（主界面隐藏），没有背衬就是「整窗透明看到桌面」
           ——失败不影响后面（attach 还会再试一次）。 */
        host('mh_player_warm').catch(function () { });
        document.body.classList.add('pd-open');
        syncLayer();
        bindKeys();
        paint(tickNow());
        /* 刚打开先让上下栏露着（用户要先看见"这是播放器"），停手再收。 */
        S.bars = true;
        paintBars();
        showBars();
        /* 窗口隐藏/最小化时不空转拉状态（mhVisibleEvery 内建 document.hidden 闸门），
           可见时仍是 300ms 一拍，响应不变。 */
        S.timer = mhVisibleEvery(tick, 300);
        /* 窗口缩放：stage 尺寸变化由 ResizeObserver 接住；"尺寸不变、位置变了"
           由 mount 里那条 window resize 接住；窗口整体移动由宿主的跟随线程接住。 */
        return new Promise(function (resolve, reject) {
          function attachWithRect(r) {
            if (!r) { close(true); reject(new Error('播放器区域还没布局好')); return; }
            host('mh_player_attach', videoRect(r)).then(function (v) {
              // 首帧还没出来：先藏起来，别拿一块黑窗盖住三点动画
              S.vidShown = false;
              host('mh_player_video', false).catch(function () { });
              syncRouter();
              resolve(v);
            }, function (e) {
              close(true);
              reject(e);
            });
          }
          /* 首帧能拿到有效矩形就直接 attach，少白等一整帧；否则等下一帧落定。 */
          requestAnimationFrame(function () {
            var r = stageRect();
            if (r) { attachWithRect(r); return; }
            requestAnimationFrame(function () { attachWithRect(stageRect()); });
          });
        });
        });
      });
    });
  }

  /** 把已经开着的播放器挪到另一个宿主弹层。
   *  场景：详情卡里正在播，用户又打开了搜索页（搜索页在 DOM 里更靠后、压在上面）。
   *  下一次点播放时 ensure() 会调它，把播放器挪到搜索页，而不是留在被盖住的详情卡里。
   *  只挪 DOM 节点，不重建播放器、不打断播放。 */
  /** 页面栈下层：播放器停靠的那一页是最上层，它前面的整页弹层必须藏起来。
   *  视频洞只让原生视频窗透上来；下层整页会把这个洞重新涂满 ——
   *  非全屏是"画面里透出详情页"，全屏就是整块视频被页面顶掉。
   *  `visibility:hidden` 不移除节点，滚动位置和卡片状态都保留。 */

  function redock(host, keepOld, peek) {
    if (!S.open || !host || S.wrap === host) return;
    var root = S.root;
    if (!root) return;
    var old = S.wrap;
    var wasStandalone = S.hostKind === 'standalone';
    /* keepOld：旧页正在退场（标签页 / 从标签打开的详情），别在这一刻把它从
       pd-split 掰回整窗版式 —— 那会在 130ms 淡出里闪一下大页面。 */
    if (old && !keepOld) old.classList.remove('pd-split', 'pd-peek');
    var isStandaloneHost = host.classList.contains('pdstandalone');
    if (isStandaloneHost) host.classList.remove('pd-split', 'pd-peek');
    else host.classList.add('pd-split');
    if (host.classList.contains('anidetail') || host.classList.contains('anifinder')) {
      /* 换页/重新停靠绝不自动收起左页：只有调用方显式 peek:true 才收起，peek:false 强制展开；
         未传时保留该页原有状态（已在停靠的下层页返回保持原样，新停靠页默认展开）。
         播放器首次打开时的初始收起只由 dom-bind.js 的 mount() 负责。 */
      if (peek !== undefined) host.classList.toggle('pd-peek', !!peek);
    }
host.appendChild(root);
    /* 独立播放器那一层是空的壳，挪走 root 之后必须摘掉，否则它还会挡点击 */
    if (wasStandalone && old && old.parentNode) old.parentNode.removeChild(old);
    S.wrap = host;
    S.hostKind = isStandaloneHost ? 'standalone' : (host.classList.contains('anifinder') ? 'finder' : 'detail');
    S.cardClosed = false;
    paintUnder(host);
    settle();
  }

  /** 左页撤回（cardClosed 之后）：播放器仍停在同一宿主时恢复展开态与停靠布局。
   *  清 cardClosed、补回 pd-split、刷新视频洞；宿主已换则走 redock。 */
  function reopenCard(host, peek) {
    if (!S.open || !host) return false;
    if (S.wrap !== host) {
      redock(host, true, peek);
      return S.wrap === host;
    }
    var isStandaloneHost = host.classList.contains('pdstandalone');
    if (isStandaloneHost) host.classList.remove('pd-split', 'pd-peek');
    else host.classList.add('pd-split');
    if (host.classList.contains('anidetail') || host.classList.contains('anifinder')) {
      if (peek !== undefined) host.classList.toggle('pd-peek', !!peek);
    }
    S.cardClosed = false;
    paintUnder(host);
    settle();
    return true;
  }

  /** 一层页面原位淡入：只动 opacity，不做纵向位移。
      关闭播放器回详情页、回一级菜单共用这一套。 */
  function floatIn(el) {
    if (!el || !window.ANIM || !ANIM.floatIn) return;
    ANIM.floatIn(el);
  }

  /* 顶栏返回键等路由态跟随播放器开关变化（MHROUTER 由导航车道提供，未加载时跳过）。 */
  function syncRouter() {
    if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync();
  }

  /* 画中画小窗（设置/宿主/拖动/切标签缩还）已拆到 player/mini.js，见 C.onTabLeave 等。 */

  function cancelOnlinePlay() {
    try {
      if (typeof window.MH_ONSRC_CANCEL === 'function') window.MH_ONSRC_CANCEL();
    } catch (e) { }
  }

  function close(silent) {
    if (S.closing) return S.closingP || Promise.resolve();
    /* 关闭/重开播放器：作废在途在线起播会话并中止其请求，晚到回调不得再驱动播放/UI。 */
    cancelOnlinePlay();
    if (!S.open) {
      if (silent !== true) qClear();
      return Promise.resolve();
    }
    /* PL-01：会话代次。旧 finish 只清自己那一代，绝不碰新会话。 */
    var gen = (S.gen = (S.gen || 0) + 1);
    S.mediaGen = (S.mediaGen || 0) + 1;
    /* 关闭即清队并作废旧会话回调：旧选集/自动连播不得在关闭后触发打开或宿主调用。 */
    qClear();
    S.advancePending = false;
    S.currentEpIdentity = '';
    S.switchReason = '';
    var startedAt = Date.now();
    /* PL-05：关闭前先取宿主最新位置/乐观 seek 并发出末笔（beacon/keepalive）。 */
    var flushP = Promise.resolve(true);
    try {
      flushP = Promise.resolve(flushProgress ? flushProgress('close', {
        doneOverride: !!(S.st && S.st.ended), beacon: true
      }) : reportProgress(true, !!(S.st && S.st.ended)));
    } catch (e) {
      if (window.console && console.warn) console.warn('[player] close flush 失败：' + ((e && e.message) || e));
    }
    if (window.MHSYNC && typeof window.MHSYNC.flushSync === 'function') {
      setTimeout(function () { window.MHSYNC.flushSync(); }, 80);
    }
    /* 右键菜单可能正开着：先收菜单（会把视频窗放回来），
       否则关播放器之后那块视频窗会留在屏幕上。 */
    ctxClose();
    clickDrop();
    clearInterval(S.timer);
    S.timer = 0;
    /* 关闭动画期间不再解码：冻结最后一帧，DComp 缩放只搬矩形，rAF 不被解码抢。 */
    host('mh_player_cmd', 'pause', true).catch(function () { });
    clearTimeout(S.snapT);
    S.snapT = 0;
    clearTimeout(S.msgT);
    clearTimeout(S.errTimer);
    S.errTimer = 0;
    S.errMsg = '';
    clearTimeout(S.barsT);
    S.barsT = 0;
    clearTimeout(S.prevT);
    S.prevT = 0;
    S.optUntil = 0;
    S.optPos = -1;
    S.chapSig = '';
    S.skipAct = null;
    autoSkipReset();
    S.prefAppliedKey = '';
    S.dmReqSeq += 1;
    S.dmKey = '';
    S.dmLastMedia = '';
    S.dmLoading = false;
    S.dmErr = '';
    resetDmPlaybackGate(false);
    if (S.dm) { try { S.dm.destroy(); } catch (e) { } S.dm = null; }
    if (S.ro) { try { S.ro.disconnect(); } catch (e) { } S.ro = null; }
    window.removeEventListener('resize', onWinResize);
    unbindBarMetrics();
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; }
    watchStop();
    unbindKeys();
    closeMenu(true);
    var root = S.root;
    var wrap = S.wrap;
    var hostKind = S.hostKind || 'standalone';
    var detail = hostKind === 'detail';
    var docked = hostKind === 'detail' || hostKind === 'finder';
    var cardClosed = S.cardClosed;
    var keepMini = S.mini;
    var wasFull = S.full;
    if (keepMini && typeof C.syncMiniHost !== 'function') keepMini = false;
    S.closingP = null;
    /* 回到哪一页：停靠态就是宿主本身；独立播放器浮在别页上时（.pdstandalone），
       被它盖住的最后一页才是用户要回去的详情/搜索页。 */
    var fadePage = (cardClosed || keepMini) ? null : wrap;
    if (!docked && !cardClosed) {
      var pages = document.querySelectorAll('.modal.anidetail, .modal.anifinder, .modal.tagpick');
      fadePage = pages.length ? pages[pages.length - 1] : null;
    }
    var finished = false;
    var doneP = null;
    function finishDone() {
      if (doneP) return doneP;
      /* finish 必须带起手 gen：代次已变（新会话已建立）则什么都不做。 */
      if (gen !== S.gen) { doneP = Promise.resolve(); return doneP; }
      S.open = false;
      S.closing = false;
      S.closingP = null;
      document.body.classList.remove('pd-open', 'pd-full', 'pd-bars-off', 'pd-vid');
      /* 洞和背板一起收：body 上的 pd-vid 摘掉之后背板就没了，五个变量留着也不会
         被谁读到，但**必须清**——否则下次开播放器、还没开洞的那几帧，
         洞会按上一轮的旧矩形先挖出来（R-S11 的残留态）。 */
      syncHole(null);
      if (wasFull) host('mh_set_fullscreen', false).catch(function (e) { if (window.console && console.warn) console.warn('[player] 退出全屏失败：' + ((e && e.message) || e)); });
      /* 小窗态先让宿主把视频目标切回主窗并隐藏小窗，再 detach：
         走 mini.js 的单一串行队列，保证不会排在尚未完成的 enter 前面。 */
      if (keepMini) {
        doneP = Promise.resolve(C.syncMiniHost()).then(function () {
          host('mh_player_detach').catch(function (e) { if (window.console && console.warn) console.warn('[player] detach 失败：' + ((e && e.message) || e)); });
        });
      } else {
        host('mh_player_detach').catch(function (e) { if (window.console && console.warn) console.warn('[player] detach 失败：' + ((e && e.message) || e)); });
        doneP = Promise.resolve();
      }
      if (root && root.parentNode) root.parentNode.removeChild(root);
      /* 停靠（详情卡 / 搜索页）只拆播放器，宿主弹层留着；
         独立播放器才连自己那层 .pdstandalone 一起退。 */
      if (!docked && wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
      S.root = null;
      S.wrap = null;
      clearUnder();
      S.st = null;
      S.onsrc = null;
      S.onFail = null;
      S.lastErr = '';
      S.playingAt = 0;
      S.srcPending = '';
      S.full = false;
      S.bars = true;
      S.cardClosed = false;
      S.mini = false;
      S.miniTab = '';
      S.hostKind = '';
      S.sentVid = null;
      if (resetProgress) resetProgress();

      /* 宿主（详情卡 / 搜索页）已经被"只关这一页"收起 → 播放器再关就整层退掉
         （页面早没了，留一个空的透明弹层在屏幕上没有任何意义）。
         ★ 2026-11-26：finder 也走这条（「左边页点击关闭按钮直接连同播放器
         关掉了，播放器此时应该扩展到整个空间」）。 */
      /* 只有「左页已收起 + 停靠宿主」真正关闭播放器时才派一次 mh-player-gone，
         让宿主壳收尾；普通停靠详情关播放器只拆自己，不误派事件也不关左页。 */
      if (cardClosed && docked) {
        document.dispatchEvent(new CustomEvent('mh-player-gone'));
      }
      syncRouter();
      return doneP;
    }
    function finish() {
      if (finished) return;
      finished = true;
      if (gen !== S.gen) return;
      /* 末笔发出（或 150ms 宿主等待超时）之后才做 detach/清状态。 */
      Promise.resolve(flushP).then(finishDone, function (e) {
        if (window.console && console.warn) console.warn('[player] close 等待进度上报失败：' + ((e && e.message) || e));
        return finishDone();
      });
    }
    var noMotion = false;
    try {
      noMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) { }
    /* 两段式只给"有视频、非全屏、能跑 rAF"的停靠/独立播放器；
       全屏有窗口自己的还原动画，加载中/减少动画时退回瞬时收。 */
    var shrink = !!(root && !wasFull && !keepMini && S.vidShown === true && !noMotion
      && window.ANIM && ANIM.tween && ANIM.easeOutCubic);
    /* 详情页/一级菜单原位淡入。壳收缩与它同一帧开始（两段重叠，总 360ms），
       不再等壳收完才淡入。 */
    /* 骨架顶栏常驻：关闭动画一律不隐藏 .wrap（它包着 .rail，隐藏 360ms 就是
       「返回详情页顶栏连同窗口三键一起闪没」的根因）；主内容显隐走 body.has-page 口径。 */
    function floatPage() {
      var mainWrap = document.querySelector('.wrap');
      releaseDock(cardClosed ? wrap : null);
      if (keepMini) return;
      floatIn(fadePage || mainWrap);
    }
    if (!shrink) {
      floatPage();
      finish();
      /* PL-01：瞬时关闭也置 closing 并返回可等待 Promise，防 ensure 同拍重建。 */
      S.closing = true;
      if (!S.closingP) {
        S.closingP = Promise.resolve(flushP).then(finishDone, function (e) {
          if (window.console && console.warn) console.warn('[player] close 退场失败：' + ((e && e.message) || e));
          return finishDone();
        });
      }
      return S.closingP;
    }
    /* ① 播放器壳先收：从 flex 里摘出来冻结原位（不摘的话详情页重排会带着它跳），
       160ms 向中心缩 + 下沉 20px。视频画面是 DComp 层，layoutOnce 每帧把舞台的
       新矩形发下去，画面跟着窗口一起缩 —— 不会"啪"一下消失。 */
    S.closing = true;
    var resolveClose = null;
    var closeP = new Promise(function (resolve) { resolveClose = resolve; });
    S.closingP = closeP;
    var rr = root.getBoundingClientRect();
    root.style.position = 'fixed';
    root.style.left = rr.left + 'px';
    root.style.top = rr.top + 'px';
    root.style.width = rr.width + 'px';
    root.style.height = rr.height + 'px';
    root.style.margin = '0';
    root.style.zIndex = '100';
    root.style.transformOrigin = '50% 50%';
    document.body.appendChild(root);
    /* ② 壳已冻结，详情页现在重排不会带着它跳；浮入与壳收缩同一帧开始。 */
    floatPage();
    /* 播放器壳：160ms 向中心收 + 下沉 20px；视频 DComp 层靠 layoutOnce 跟几何。 */
    /* close() 返回 Promise：退场完成且末笔已发出后 resolve。 */
    var settleClose = function () {
      Promise.resolve(flushP).then(finishDone).then(function () { resolveClose(); }, function (e) {
        if (window.console && console.warn) console.warn('[player] close 退场失败：' + ((e && e.message) || e));
        resolveClose();
      });
    };
    ANIM.tween(160, function (e) {
      /* 先读上一帧的布局再写 transform：写后立刻 getBoundingClientRect 会强制
         同步布局，160ms 里每帧都做一次，正是收回卡顿的来源。让 DComp 画面滞后
         一帧（16ms）换掉这次强制布局。 */
      layoutOnce();
      var s = 1 - 0.94 * e;
      root.style.transform = 'translateY(' + (20 * e).toFixed(2) + 'px)'
        + ' scale(' + s.toFixed(4) + ')';
    }, function () { finish(); settleClose(); }, ANIM.easeOutCubic);
    return closeP;
  }


  /* 返回/Esc 只消费播放器自己的一层：右键菜单 → 抽屉 → 连播卡 → 全屏 → 关闭播放器。
     关闭停靠播放器只拆播放器自身，不改停靠宿主/左页状态；mh-player-gone 只在左页
     已收起（cardClosed）的停靠宿主真正关闭完成时派发一次。 */
  function esc() {
    if (!S.open || S.closing) return;
    var now = Date.now();
    if (now - (S.escAt || 0) < 320) return;
    S.escAt = now;
    if (ctxOpen()) { ctxClose(); return; }
    if (S.menu) { closeMenu(); return; }
    /* 连播卡是比全屏更上面的一层：Esc 只退它（= 留在本集），不连带退全屏 / 关播放器。 */
    if (S.nextCard === 'showing') { nextCardStay(); return; }
    if (S.full) { setFull(false, true); return; }
    close();
  }

  /* 宿主推来的"状态变了"信号：立刻取一次状态并重绘（不等 300ms 进度轮询）。 */
  window.__mhPlayerTick = function () { if (S.open) tick(); };

  function showErr(msg, ms) {
    if (S.errTimer) { clearTimeout(S.errTimer); S.errTimer = 0; }
    S.errMsg = String(msg || '');
    /* 清掉 errSig 并走 paint() 重绘错误栏，避免 textContent 抹掉操作按钮。 */
    S.errSig = '';
    if (S.st) {
      paint(S.st);
    } else {
      var e = $('pdErr');
      if (e) {
        e.hidden = !S.errMsg;
        if (S.errMsg) e.textContent = S.errMsg;
      }
    }
    if (S.errMsg && ms > 0) {
      S.errTimer = setTimeout(function () {
        S.errTimer = 0;
        S.errMsg = '';
        S.errSig = '';
        if (S.st) paint(S.st);
        else {
          var e2 = $('pdErr');
          if (e2) e2.hidden = true;
        }
      }, ms);
    }
  }

  /* PL-02/PL-09：换在线源/新集前递增媒体代次、换会话序号并复位进度去重与单飞队列。 */
  function beginMediaSwitch() {
    S.mediaGen = (S.mediaGen || 0) + 1;
    S.currentEpIdentity = '';
    S.lastSnap = null;
    if (C.resetProgress) C.resetProgress();
  }

  if (document && document.addEventListener) document.addEventListener('mh-pd-mini', onMiniCfgEvt);
  miniCfgLoad();

  return {
    ensure: ensure,
    close: close,
    onTabLeave: onTabLeave,
    onTabEnter: onTabEnter,
    restoreMini: restoreMiniToTab,
    /* 主动把正在停靠的视频收成独立小窗（沿用切标签那套 mini 能力）：
       源搜索页盖上来时调用，让下载页完整占主区域、画面缩到角落小窗。 */
    shrinkToMini: function (tab) { return C.shrinkToMini(tab); },
    isMini: function () { return !!S.mini; },
    say: say,
    showErr: showErr,
    setQueue: setQueue,
    queueCoversPath: qCoversPath,
    isOpen: function () { return S.open; },
    /* 播放器是不是停在这一层弹层里：搜索页/详情卡关自己时只收自己的播放器 */
    isDockedIn: function (el) { return !!(S.open && S.wrap === el); },
    /** 页面栈把播放器交接到另一页（标签列表 / 从标签进入的详情）：
     *  只挪 DOM、不打断播放；没开播放器就什么都不做。 */
    dockTo: function (el, opts) {
      if (!S.open || !el || !document.contains(el)) return false;
      redock(el, opts && opts.keepOld, opts ? opts.peek : undefined);
      return true;
    },
    /** 播放器自己还压着一层（抽屉 / 右键菜单 / 全屏）：Esc 先收它，
     *  不能被上面的页面层抢先退页（Esc 先收播放器自己的层，再关播放器）。 */
    hasLayer: function () { return !!(ctxOpen() || S.menu || S.full || S.nextCard === 'showing'); },
    /** 详情卡被「只关卡片」收起时调一次：唤醒位置跟随 rAF 覆盖 260ms 过渡。
     *  播放器未开/正在关闭时不置位，避免残留到下一次会话。 */
    cardClosed: function () {
      if (!S.open || S.closing) return;
      S.cardClosed = true;
      watchStart();
    },
    /** 左页撤回：同宿主恢复 cardClosed/pd-split 并刷新视频洞；换宿主委托 redock。 */
    reopenCard: reopenCard,
    /** 详情卡在 pd-peek（左边缘收起）与展开之间切换时同步视频窗矩形。 */
    watchLayout: function () { if (S.open) watchStart(); },
    /** 当前播放秒数（供换源保留进度 E6 使用）。 */
    currentPos: function () {
      var merged = C.mergePos ? C.mergePos(S.st && S.st.pos, S.optPos, S.optUntil) : null;
      var p = merged ? merged.pos : (S.st && Number(S.st.pos));
      return (p > 0) ? p : 0;
    },
    /** 切集 / 换源后立刻刷新状态快照，不等 300ms 轮询。 */
    kickTick: function () { if (S.open) tick(); },
    /** 给 anime.js 的 Esc 栈用：播放器开着时由它先收一层。 */
    escape: esc,
    setFull: setFull,
    relayout: settle,
    /** 上下栏：外部（设置页/测试）也能强制露一次。 */
    showBars: showBars,
    hideBars: hideBars,
    /** 换在线源/新集前调用：媒体代次/会话序号切换。 */
    beginMediaSwitch: beginMediaSwitch,
    sessionSeq: function () { return Number(S.sessionSeq) || 0; },
    /** 在线源上下文：{title,ep,source,sources:[{id,label,icon}],pick(id)}。 */
    setOnsrc: SRC.setOnsrc,
    /** 手动换源 pending：目标源名 + 切换中；null = 还原。 */
    setSrcPending: SRC.setSrcPending,
    /** 在线源自动转源：error 变化时回调一次；本地文件不触发。 */
    watchFail: SRC.watchFail,
    clearFail: SRC.clearFail
  };
})();
