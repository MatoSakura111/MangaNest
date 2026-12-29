/** 播放器子模块：dom-bind.js（从 player-dock.js 拆分）：宿主基础调用、队列、骨架/挂载/事件绑定。 */
window.MHPD_DOM = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$, A = C.A, ANIM_MS = C.ANIM_MS, VOL_SCALE = C.VOL_SCALE, DOTS = C.DOTS;

  /* ------------------------------------------------------------------ 基础 */

  /* 宿主桥调用唯一出口（全仓唯一实现，导出为 C.pdHostCall / C.host）：
     宿主桥没有该方法、或宿主回 ok:false，一律 reject，绝不静默成功。 */
  function pdHostCall(name) {
    if (!A || typeof A[name] !== 'function') {
      return Promise.reject(new Error('宿主桥没有 ' + name));
    }
    var args = Array.prototype.slice.call(arguments, 1);
    return Promise.resolve(A[name].apply(A, args)).then(function (r) {
      if (r && r.ok === false) throw new Error(r.error || '宿主调用失败');
      return r;
    });
  }

  function getJSON(path) {
    return api(path, { cache: 'no-store' });
  }

  function postJSON(path, body) {
    return api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
  }

  function fmt(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var mm = (h ? h + ':' : '') + (m < 10 && h ? '0' + m : m);
    return mm + ':' + (s < 10 ? '0' + s : s);
  }

  function fill(el) {
    var min = Number(el.min || 0);
    var max = Number(el.max || 100);
    var v = Number(el.value || 0);
    var p = max > min ? ((v - min) / (max - min)) * 100 : 0;
    el.style.setProperty('--fill', p.toFixed(2) + '%');
    el.style.setProperty('--p-num', (p / 100).toFixed(4));
    el.style.setProperty('--attr-min', String(min));
    el.style.setProperty('--attr-max', String(max));
    el.style.setProperty('--control-value', String(v));
  }

  /** 图标只在**真的变了**的时候写 innerHTML。
   *
   *  为什么：paint() 每 300ms 跑一拍，原来每一拍都重写 #pdFull / #pdPlay / #pdMute
   *  的 innerHTML。用户按下的那一下如果正好赶上这一拍，mousedown 落在旧 SVG 上、
   *  mouseup 落在新 SVG 上 —— 两个目标不是同一个节点，浏览器就**不发 click**。
   *  表现就是「全屏键有时候点不动，得点两三次」。
   *  图标没变就一个字节都不动，按钮节点从此是稳定的。 */
  function icon(el, svg) {
    if (!el || el.__ic === svg) return;
    el.__ic = svg;
    el.innerHTML = svg;
  }

  function tracks(type) {
    var list = (S.st && S.st.tracks) || [];
    if (!Array.isArray(list)) return [];
    return list.filter(function (t) { return t && t.type === type; });
  }

  /* ------------------------------------------------------------ 选集队列
     由调用方（详情页 / 在线源）自报：**播放动作也由它给**，这样本地文件和
     在线解析走的是同一套，播放器这边不需要知道"这是哪来的集"。
     items: [{ label, path?, seen? }]，index 是当前这一集。 */
  function setQueue(items, index, playFn) {
    S.queue = {
      items: Array.isArray(items) ? items.slice() : [],
      index: Math.max(0, Number(index) || 0),
      play: typeof playFn === 'function' ? playFn : null
    };
    paintQueueBtn();
    if (S.menu === 'queue') { S.menuSig = ''; C.renderMenu(); }
  }

  function queueHas() {
    return !!(S.queue && S.queue.items && S.queue.items.length > 1 && S.queue.play);
  }

  function paintQueueBtn() {
    var b = $('pdQueue');
    if (!b) return;
    b.hidden = !queueHas();
    /* ⚠ 只改 #pdQueueLabel，不许写 b.textContent —— 那会把刚加的列表图标一起吃掉
       。 */
    var lb = $('pdQueueLabel');
    if (lb && queueHas()) lb.textContent = (S.queue.index + 1) + '/' + S.queue.items.length;
  }

  function stepQueue(dir) {
    if (!queueHas()) return;
    var i = S.queue.index + dir;
    if (i < 0 || i >= S.queue.items.length) return;
    goQueue(i);
  }

  function goQueue(i) {
    if (!queueHas() || i === S.queue.index) return;
    C.reportProgress(true, !!(S.st && S.st.ended));
    S.lastEnded = false;
    S.nearEndFired = false;
    S.optUntil = 0;
    S.optPos = -1;
    S.chapSig = '';
    S.skipAct = null;
    S.prefAppliedKey = '';
    C.resetDanmakuForMedia(true);
    S.playingAt = 0;
    S.lastErr = '';
    S.queue.index = i;
    /* 换集清零：新的一集重新有连播卡，「留在本集」也不跨集生效。 */
    S.stayOnEp = false;
    S.nextCard = 'hidden';
    S.nextCardKey = '';
    paintQueueBtn();
    C.closeMenu(true);
    S.queue.play(i);
  }

  /* ------------------------------------------------------------ 骨架与挂载 */

  function build() {
    var root = document.createElement('div');
    root.className = 'pdock';
    root.id = 'pdock';
    root.innerHTML =
      '<div class="pdtop">'
      + '<div class="pdtop-in">'
      + '<div class="pdtop-lead">'
      + '<span class="pddot" aria-hidden="true"></span>'
      + '<b id="pdTitle">播放器</b><span id="pdSub"></span>'
      + '</div>'
      + '<div class="pdtop-actions">'
      + '<button class="pdchip" id="pdQueue" type="button" aria-label="选集" hidden>' + ICON.list + '<span id="pdQueueLabel">选集</span></button>'
      + '<button class="pdchip pdsrcbtn" id="pdSrc" type="button" aria-label="切换在线源">'
      + '<img id="pdSrcIco" class="pdsrcico" alt=""><span id="pdSrcLabel">源</span></button>'
      + '<button class="pdchip" id="pdEnh" type="button" aria-label="' + (window.MHWEB ? '栏外观' : '画质增强') + '">' + ICON.spark + '<span id="pdEnhLabel">' + (window.MHWEB ? '外观' : '增强') + '</span></button>'
      + '</div>'
      + '</div>'
      + '</div>'
      + '<div class="pdbody">'
      + '<div class="pdstage" id="pdStage">'
      + '<div class="pddm" id="pdDm" aria-hidden="true"></div>'
      + '<div class="pdtip" id="pdTip">' + DOTS + '</div>'
      + '<button class="pdskip" id="pdSkip" type="button" hidden>跳过片头</button>'
      /* 片尾连播卡：最后约 15 秒浮在右下角，与「跳过片尾」同位不并排。
         pointer-events:auto —— .pdstage 自己不吃鼠标，卡片必须自己接。 */
      + '<div class="pdnext" id="pdNextCard" hidden>'
      + '<div class="pdnext-row"><span class="pdnext-t" id="pdNextTitle">下一集</span>'
      + '<span class="pdnext-sp"></span>'
      + '<button class="pdnext-btn pdnext-go" id="pdNextGo" type="button">立即播放</button>'
      + '<button class="pdnext-btn" id="pdNextStay" type="button">留在本集</button></div>'
      + '<div class="pdnext-foot"><span class="pdnext-bar"><i id="pdNextBar"></i></span>'
      + '<span class="pdnext-n" id="pdNextSec"></span></div>'
      + '</div>'
      /* 画面中央的操作提示（播放/暂停、2×、音量、全屏）。绝对定位、不吃布局、
         不挡鼠标 —— 「图标显示在视频中间（应当是不影响画面的）」。 */
      + '<div class="pdosd" id="pdOsd" aria-hidden="true">'
      + '<span class="pdosd-i"></span><span class="pdosd-t" hidden></span></div>'
      + '</div>'
      + '<div class="pdmenu" id="pdMenu" hidden>'
      + '<div class="pdmenu-resize" id="pdMenuResize" role="separator" aria-orientation="vertical"'
      + ' aria-label="拖动调整播放器侧边栏宽度" aria-valuemin="248" aria-valuemax="420"'
      + ' tabindex="0" title="拖动调整宽度 · 双击还原默认"></div>'
      + '<div class="pdmwrap" id="pdMenuIn"></div></div>'
      + '</div>'
      + '<div class="pdbottom">'
      + '<div class="pdbottom-in">'
      + '<div class="pdprog" id="pdProg">'
      + '<input class="pdrange pdseek" id="pdSeek" type="range" min="0" max="1000" value="0" step="1" aria-label="进度">'
      + '<div class="pdchaps" id="pdChaps" aria-hidden="true"></div>'
      + '<div class="pdprev-pop" id="pdPrevPop" hidden>'
      + '<img class="pdprev-img" id="pdPrevImg" alt="" hidden>'
      + '<div class="pdprev-meta"><span id="pdPrevTime">00:00</span><small id="pdPrevChap"></small></div>'
      + '</div>'
      + '</div>'
      + '<div class="pdrow">'
      + '<div class="pdrow-l">'
      + '<button class="pdbtn" id="pdPrev" type="button" aria-label="上一集">' + ICON.prev + '</button>'
      + '<button class="pdbtn" id="pdPlay" type="button" title="播放 / 暂停（Space）" aria-label="播放/暂停">' + ICON.play + '</button>'
      + '<button class="pdbtn" id="pdNext" type="button" aria-label="下一集">' + ICON.next + '</button>'
      + '<span class="pdtime" id="pdTime">00:00 / 00:00</span>'
      + '</div>'
      + '<div class="pdgrow"></div>'
      + '<div class="pdrow-r">'
      + '<div class="pdvolbox">'
      + '<button class="pdbtn" id="pdMute" type="button" aria-label="静音">' + ICON.vol + '</button>'
      + '<input class="pdrange pdvol" id="pdVol" type="range" min="0" max="100" value="50" step="1" aria-label="音量">'
      + '</div>'
      + '<div class="pdslot-tools">'
      + '<button class="pdchip" id="pdDmBtn" type="button" aria-label="弹幕（D）">' + ICON.dm + '<span>弹幕</span></button>'
      + '<button class="pdchip" id="pdSubs" type="button" aria-label="字幕轨">' + ICON.subs + '<span>字幕</span></button>'
      + '<button class="pdchip" id="pdAudio" type="button" aria-label="音轨">' + ICON.audio + '<span>音轨</span></button>'
      + '</div>'
      + '<span class="pdsep" aria-hidden="true"></span>'
      + '<button class="pdbtn" id="pdFull" type="button" title="全屏（F）" aria-label="全屏">' + ICON.full + '</button>'
      + '</div>'
      + '</div>'
      + '</div>'
      + '</div>'
      + '<div class="pderr" id="pdErr" hidden></div>';
    return root;
  }

  function mount() {
    /* 2026-11-24：搜索页（.anifinder）也走同一条停靠路径。
       以前只认详情卡，搜索页播放时另起 .pdstandalone 全屏层，被搜索弹层压住 ——
       用户截图里就是“视频在放，但被搜索页盖住”。
       取 DOM 里**最后**一个：详情卡上又叠了搜索页时，播放器要停在上层那一页，
       不能停到后面被盖住的详情卡里。 */
    var modals = document.querySelectorAll('.modal.anidetail, .modal.anifinder, .modal.tagpick');
    var hostModal = modals.length ? modals[modals.length - 1] : null;
    var root = build();
    if (hostModal) {
      hostModal.classList.add('pd-split');
      if (hostModal.classList.contains('anidetail') || hostModal.classList.contains('anifinder')) {
        /* 首次打开按设置项 pdPeekDefault 决定左页默认收起（默认 true = 收起）。 */
        if (S.pdPeekDefault !== false) hostModal.classList.add('pd-peek');
      }
      hostModal.appendChild(root);
      S.wrap = hostModal;
      S.hostKind = hostModal.classList.contains('anifinder') ? 'finder' : 'detail';
    } else {
      var wrap = document.createElement('div');
      wrap.className = 'modal pdstandalone';
      wrap.appendChild(root);
      document.body.appendChild(wrap);
      S.wrap = wrap;
      S.hostKind = 'standalone';
    }
    /* 停靠页之前的整页弹层藏起来（视频洞不能被下层页面涂满）；独立播放器全显示 */
    paintUnder(hostModal);
    S.root = root;
    bind();
    /* 视频窗是独立顶层窗，页面布局一动它就得跟着动。以前靠"猜时间点"
       （早先那套 layoutDuring(220) + settle 延时表），全屏、卡片收起、
       抽屉、窗口缩放四条路各猜一遍，猜错就是"画面和窗口分离"。
       现在改成**盯 stage 的真实尺寸**：CSS 过渡每走一帧 ResizeObserver 就报一次，
       跟着发矩形 —— 动画和视频边天然同步，不需要任何延时表。 */
    if (window.ResizeObserver) {
      S.ro = new ResizeObserver(function () {
        C.watchStart();
        C.layoutOnce();
        if (S.dm) S.dm.resize();
      });
      S.ro.observe($('pdStage'));
    }
    if (window.MHDanmaku && $('pdDm')) {
      S.dm = window.MHDanmaku.create($('pdDm'));
    }
    /* 位置变、尺寸不变的情况 ResizeObserver 不报（独立播放器居中、外壳已顶到
       max-width 还在放大窗口）—— 补一条窗口 resize，见 C.onWinResize。 */
    window.addEventListener('resize', C.onWinResize);
    /* 打开播放器也走"从下方浮出"这一套（和关闭回详情/回一级菜单同款）；
       以前 pdock-in 是从右边 24px 滑进来，会被读成"向右滑动"。 */
    C.floatIn(root);
  }

  function paintUnder(host) {
    var pages = document.querySelectorAll(
      '.modal.anidetail, .modal.anifinder, .modal.tagpick');
    var idx = -1;
    for (var i = 0; i < pages.length; i++) {
      if (pages[i] === host) { idx = i; break; }
    }
    for (var j = 0; j < pages.length; j++) {
      pages[j].classList.toggle('pd-under', idx >= 0 && j < idx);
    }
  }
  function clearUnder() {
    var list = document.querySelectorAll('.modal.pd-under');
    for (var i = 0; i < list.length; i++) list[i].classList.remove('pd-under');
  }
  /** 播放器关闭时把整叠停靠页的抽拉/隐藏态全部摘掉（不只是当前宿主）：
   *  下层页带着残留 pd-split 会被 overlay 的 stackable 排除，既永不 page-under 隐藏，
   *  又让 body.has-page 失效，主界面与多张左页同时露出来。keep 留给停靠时左页已关闭
   *  的当前宿主在退场期间继续保持停靠态。 */
  function releaseDock(keep) {
    var list = document.querySelectorAll(
      '.modal.pd-split, .modal.pd-under, .modal.pd-peek, .modal.pd-full');
    for (var i = 0; i < list.length; i++) {
      if (keep && list[i] === keep) continue;
      list[i].classList.remove('pd-split', 'pd-under', 'pd-peek', 'pd-full');
    }
    if (window.PAGES && typeof window.PAGES.rescan === 'function') window.PAGES.rescan();
  }

  /* --------------------------------------------------------------- 事件 */

  function bind() {
    var root = S.root;
    if (!root) return;
    icon($('pdPlay'), ICON.play);
    icon($('pdMute'), ICON.vol);
    icon($('pdFull'), ICON.full);
    icon($('pdPrev'), ICON.prev);
    icon($('pdNext'), ICON.next);

    $('pdQueue').onclick = function () {
      if (S.menu === 'queue') C.closeMenu();
      else C.openMenu('queue');
    };
    $('pdPrev').onclick = function () { stepQueue(-1); };
    $('pdNext').onclick = function () { stepQueue(1); };

    $('pdPlay').onclick = function () {
      C.clickDrop();
      pdHostCall('mh_player_cmd', 'toggle').catch(function () { });
    };
    $('pdMute').onclick = function () {
      pdHostCall('mh_player_cmd', 'mute', !(S.st && S.st.mute)).catch(function () { });
    };
    $('pdSubs').onclick = function () { C.openMenu('sub'); };
    $('pdSrc').onclick = function () { C.openMenu('src'); };
    $('pdAudio').onclick = function () { C.openMenu('audio'); };
    if ($('pdDmBtn')) $('pdDmBtn').onclick = function () { C.openMenu('dm'); };
    if ($('pdSkip')) $('pdSkip').onclick = function () { C.runSkipAction(S.skipAct); };
    if ($('pdNextGo')) $('pdNextGo').onclick = C.nextCardPlayNow;
    if ($('pdNextStay')) $('pdNextStay').onclick = C.nextCardStay;
    C.bindMenuResize();
    $('pdEnh').onclick = function () {
      if (window.MHWEB || S.plugins) { C.openMenu('enh'); return; }
      getJSON('/api/anime/plugins')
        .then(function (p) { if (p && p.ok !== false) S.plugins = p; C.openMenu('enh'); })
        .catch(function () { C.openMenu('enh'); });
    };
    $('pdFull').onclick = function () { C.setFull(!S.full); };
    C.bindGlassSync();

    /* 播放器自己的关闭键已删：退出只靠顶栏全局返回键 / Esc / 小窗还原与关闭。
       详情卡自己的「关闭」只收卡片、不收播放器（见 anime-detail.js 的
       C.close 分支），也不再需要"收起/唤回"这条中间态。 */

    var seek = $('pdSeek');
    seek.addEventListener('pointerdown', function () {
      S.dragSeek = true;
      if (C.INPUT) C.fireInput(C.INPUT.setBlocked(true));
      C.showBars();
    });
    seek.addEventListener('input', function () {
      var val = Number(seek.value) || 0;
      var dur = Number(S.st && S.st.duration) || 0;
      $('pdTime').textContent = fmt(val) + ' / ' + fmt(dur);
      fill(seek);
      // 本地视频拖动进度条时 55ms 节流发关键帧预览，画面随滑块实时刷新。
      if (S.st && S.st.kind !== 'url' && dur > 0) {
        var now = Date.now();
        if (now - S.dragPreviewAt >= 55) {
          S.dragPreviewAt = now;
          C.sendCmd('seek_preview', val);
        }
      }
    });
    seek.addEventListener('change', function () {
      S.dragSeek = false;
      if (C.INPUT) C.fireInput(C.INPUT.setBlocked(false));
      var target = Number(seek.value) || 0;
      C.optimisticSeek(target);
      C.sendCmd('seek', target, { sync: true });
    });
    seek.addEventListener('pointerup', function () {
      S.dragSeek = false;
      if (C.INPUT) C.fireInput(C.INPUT.setBlocked(false));
    });
    seek.addEventListener('pointermove', function (ev) { C.updateSeekPreview(ev.clientX); }, { passive: true });
    seek.addEventListener('pointerleave', C.hideSeekPreview);
    seek.addEventListener('pointercancel', C.hideSeekPreview);

    var vol = $('pdVol');
    vol.addEventListener('input', function () {
      fill(vol);
      C.pushVol((Number(vol.value) || 0) * VOL_SCALE);
    });
    /* 光标在音量条 / 音量图标上滚轮：一格 = 4 个滑块单位（= 8% 实际音量）。
       屏幕提示只显示滑块刻度（0–100），不显示 200 的实际增益。
       preventDefault 拦掉背后的页面滚动，必须 passive:false 才拦得住。 */
    function volWheel(ev) {
      ev.preventDefault();
      var d = ev.deltaY;
      if (!d) return;
      var cur = Number(vol.value) || 0;
      var nv = Math.max(0, Math.min(100, cur + (d < 0 ? 4 : -4)));
      if (nv === cur) return;
      vol.value = String(nv);
      fill(vol);
      C.pushVol(nv * VOL_SCALE);
      C.osd(ICON.vol, nv + '%');
    }
    vol.addEventListener('wheel', volWheel, { passive: false });
    $('pdMute').addEventListener('wheel', volWheel, { passive: false });

    /* 点**视频画面区域**才收抽屉。
       上一版的判据是"不在 #pdMenu/#pdEnh/#pdSubs/#pdAudio 里就收" ——
       于是拖进度条、拖音量、滚选集列表、点底栏任何一个按钮，全被当成
       "点空白"，抽屉啪一下就收了。 */
    root.addEventListener('pointerdown', function (e) {
      if (!S.menu) return;
      var t = e.target;
      if (!t || !t.closest) return;
      if (!t.closest('.pdstage')) return;
      C.closeMenu();
      /* 这一下只负责收抽屉，**不许**再当成"点画面暂停/播放"。
         和阅读器同一套口径（reader.js 的 readerOnClick：菜单开着时点内容只收菜单）。
         「单击播放画面非退出侧边栏而是直接停止视频播放」——
         根因就是 pointerdown 收抽屉、紧接着 click 又把播放器暂停了。 */
      S.clickMute = Date.now();
    }, true);

    /* 光标活动：DOM 能收到的那部分（上下栏本身、抽屉、按钮）走这里；
       画面那一块交给宿主喂 hover()（见上面 C.onCursor 的注释）。 */
    root.addEventListener('pointermove', function (e) {
      C.onCursor(e.clientX, e.clientY);
    }, { passive: true });
    /* ⚠ 这里原来有一条 pointerdown → C.showBars()：**任何点击**（画面、按钮、
       拖进度）都会把上下栏叫出来。 点名删掉：
       「任何例如单击、双击以及右键操作，通通不允许调用出上下栏」。
       栏只由光标贴上/下边唤出（C.onCursor）。 */
    /* 鼠标从窗口外移进来时不一定有 pointermove（比如从别的位置贴到边上），
       补一层 mouseenter。 */
    root.addEventListener('mouseenter', function (e) {
      C.onCursor(e.clientX, e.clientY);
    }, { passive: true });

    /* 画面上的鼠标动作（B1：WebView2 在视频窗之上，DOM 全收）：
       单击先进入双击判别窗口（约 220–300ms）再落地播放/暂停，双击直接撤掉排队定时器并切全屏，
       全程不暂停、不闪暂停图标；同时兼容轻微鼠标位移（<=16px）导致的两次 detail=1 双击。 */
    C.bindStageClicks($('pdStage'));
  }

  return {
    /* C.host 是历史公开名，与 C.pdHostCall 同指上面的唯一实现。 */
    host: pdHostCall, pdHostCall: pdHostCall, getJSON: getJSON, postJSON: postJSON, fmt: fmt, fill: fill, icon: icon,
    tracks: tracks, setQueue: setQueue, queueHas: queueHas, paintQueueBtn: paintQueueBtn,
    stepQueue: stepQueue, goQueue: goQueue, build: build, mount: mount, bind: bind,
    paintUnder: paintUnder, clearUnder: clearUnder, releaseDock: releaseDock
  };
};
