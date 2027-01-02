/** 播放器子模块：stage.js（从 player-dock.js 拆分）。 */
window.MHPD_STAGE = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$, BARS_MS = C.BARS_MS, EDGE_TOP = C.EDGE_TOP, EDGE_BOT = C.EDGE_BOT, EDGE_DWELL = C.EDGE_DWELL;

  var MIN_STAGE = 24;

  function stageRect() {
    var st = $('pdStage');
    if (!st) return null;
    var r = st.getBoundingClientRect();
    /* 小于 24px = 布局还没量准（或窗口小到没有视频区）。不挖洞、不发有效矩形，
       交给 layoutOnce 发 0×0 把宿主视觉层挪走，避免旧画面停在原地。 */
    if (r.width < MIN_STAGE || r.height < MIN_STAGE) return null;
    /* 一定要带上 dpr：宿主的 GetDpiForWindow 和 WebView 的实际排版比例可能不一致
       （本机 150% 窗口 / 1.8 排版），乘错了视频窗就整体偏左上。 */
    /* 圆角跟外壳**同源**（--pd-r）：宿主的 SetWindowRgn 也吃这个值。
       页面洞 / 外壳 / region 三处必须是同一个数，差 1px 就是四角一道月牙。 */
    return {
      x: r.left, y: r.top, w: r.width, h: r.height,
      dpr: window.devicePixelRatio || 1,
      /* 视口尺寸（CSS px）。宿主拿它和主窗**客户区物理像素**除一下就知道
         真实的 CSS→物理比例 —— 比信 devicePixelRatio 靠谱（本机 dpr 报 1.8，
         实测排版比例是 1.2，差 50% 就是"视频窗偏左上 + 大小不对"的根源）。 */
      vw: window.innerWidth || 0,
      vh: window.innerHeight || 0,
      r: S.full ? 0 : radius()
    };
  }

  /** 片源的显示宽高比。0 = 不知道 / 用户明确要拉伸（`-1` 档）。
   *
   *  为什么页面要算这个：宿主拿到的矩形就是 mpv 画布的尺寸。画布比例和片源
   *  不一致时 mpv 会在里面加黑边 —— 容器动画每一帧比例都在变，于是"画面先
   *  缩成一条、再突然铺满"。
   *  把矩形锁在片源比例上，mpv 永远刚好铺满，不存在中间态。 */
  function sourceAspect() {
    var st = S.st || {};
    var gen = Number(S.mediaGen) || 0;
    var cache = S.videoAspectCache;
    if (S.open === false || !cache || cache.gen !== gen) {
      cache = S.videoAspectCache = { gen: gen, value: 0 };
    }
    var ov = String(st.aspect == null ? '' : st.aspect).trim().toLowerCase();
    if (ov === '-1') return 0;                       // 右键「拉伸填满」：按容器走
    var m = /^(\d+(?:\.\d+)?)\s*[:x\/]\s*(\d+(?:\.\d+)?)$/.exec(ov);
    if (m) {
      var a = parseFloat(m[1]) / parseFloat(m[2]);
      if (isFinite(a) && a > 0.05 && a < 20) return a;
    }
    var n = Number(ov);
    if (ov && isFinite(n) && n > 0.05 && n < 20) return n;
    var va = Number(st.videoAspect);
    if (isFinite(va) && va > 0.05 && va < 20) {
      cache.value = va;
      return va;
    }
    /* 轮询偶发缺 videoAspect 时沿用同一集最近一次已知比例，避免退回 16/9 抖动；
       换集/关闭时 mediaGen 变化或 open=false 会清掉缓存，不把旧片比例带过去。 */
    if (cache.value > 0.05 && cache.value < 20) return cache.value;
    return 0;
  }

  /** 按片源比例内接（居中）。比例未知 / 要拉伸时原样返回。 */
  function fitAspect(r, a) {
    if (!a) return { x: r.x, y: r.y, w: r.w, h: r.h };
    var w = r.w, h = w / a;
    if (h > r.h) { h = r.h; w = h * a; }
    return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w: w, h: h };
  }

  
  function videoRect(hole) {
    var base = hole;
    
    var a = sourceAspect();
    if (!a && String((S.st || {}).aspect || '').trim() !== '-1') a = 16 / 9;
    var f = fitAspect(base, a);
    return {
      x: f.x, y: f.y, w: f.w, h: f.h,
      dpr: hole.dpr, vw: hole.vw, vh: hole.vh,
      r: S.full ? 0 : hole.r
    };
  }

  /** 外壳圆角（CSS px）。唯一来源是 `:root` 的 `--pd-r`（见 12-player-dock.css）：
   *  页面洞、外壳圆角、发给宿主的 region 半径必须是**同一个数**，
   *  所以这里只读不写，也不许留第二份硬编码（4.4.1 / AC-17）。 */
  function radius() {
    /* 全屏时四角必须是直角：窗口自己已经贴着边，再给播放器 14px 圆角只会在
       四个角露出窗口底色（「全屏状态下四角圆弧是否必要性」）。
       ⚠ 停靠态播放器仍是 86vh 的卡片，有 12px 边距，圆角要跟页面背板同一个数
       （用户第 4 条：占位超出界限）。
       半径会随状态变，缓存要带状态键，不能只缓存一个数。 */
    var key = S.full ? 'f' : '';
    if (S.rKey === key && S.r != null) return S.r;
    S.rKey = key;
    if (S.full) { S.r = 0; return 0; }
    var v = NaN;
    try {
      v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--pd-r'));
    } catch (e) { }
    S.r = (isFinite(v) && v >= 0 && v <= 60) ? v : 14;
    return S.r;
  }

  /** 页面层透明化：主界面藏起来 + 背板铺满整视口（不含洞）。
   *
   *  **播放器一开就切**（不等首帧）：加载期间 `.modalbox` 是半透明的，
   *  底下没有背板就等于把主界面糊在卡片里。 */
  function syncLayer() {
    /* 小窗是独立宿主窗口，主窗不再挖洞/切 pd-mini：只有停靠/全屏才给 body.pd-vid。 */
    document.body.classList.toggle('pd-vid', !!(S.open && !S.mini));
  }

  function round1(v) { return Math.round(v * 10) / 10; }

  /** 背景层挖洞的 path：外框顺时针 + 内洞逆时针（nonzero 下即挖洞）。
   *  洞 = 内接画面 vid 的圆角矩形（视口 CSS 坐标），与原生画面同源。 */
  function holeClip(r, rad) {
    var W = window.innerWidth, H = window.innerHeight;
    var x = r.x, y = r.y, w = r.w, h = r.h;
    rad = Math.max(0, Math.min(rad, w / 2, h / 2));
    var outer = 'M0 0H' + W + 'V' + H + 'H0Z';
    var inner = 'M' + round1(x + rad) + ' ' + round1(y)
      + 'A' + round1(rad) + ' ' + round1(rad) + ' 0 0 0 ' + round1(x) + ' ' + round1(y + rad)
      + 'V' + round1(y + h - rad)
      + 'A' + round1(rad) + ' ' + round1(rad) + ' 0 0 0 ' + round1(x + rad) + ' ' + round1(y + h)
      + 'H' + round1(x + w - rad)
      + 'A' + round1(rad) + ' ' + round1(rad) + ' 0 0 0 ' + round1(x + w) + ' ' + round1(y + h - rad)
      + 'V' + round1(y + rad)
      + 'A' + round1(rad) + ' ' + round1(rad) + ' 0 0 0 ' + round1(x + w - rad) + ' ' + round1(y)
      + 'Z';
    return 'path("' + outer + inner + '")';
  }

  /** 洞 = 视频舞台的**圆角**矩形（视口 CSS 坐标）。12-player-dock.css 用
   *  `--pd-clip` 把 #bgLayer/#bgTint/#glassLayer 剪成"洞外"，洞内透明让
   *  压在 WebView2 下面的视频窗透上来，洞外保留壁纸与玻璃。
   *
   *  开洞四个条件缺一不可（少一个就是"洞开着但窗里没像素" = 透桌面）：
   *    播放器开着 ∧ 非全屏 ∧ 视频窗可见 ∧ 矩形有效
   *  任何一条不成立就收洞，背景层恢复整屏绘制。 */
  function syncHole(stage) {
    var st = document.documentElement.style;
    var r = null;
    if (S.open && !S.full && !S.mini && S.vidShown === true) r = stage || stageRect();
    if (!r) {
      if (S.holeKey !== '') {
        S.holeKey = '';
        st.removeProperty('--pd-clip');
      }
      return null;
    }
    /* 播放器开着时每帧都会调到这里（watchLoop）：值没变就一个字节都不写。
       坐标取整，避免亚像素抖动反复重写 --pd-clip 触发三层全屏重绘。 */
    var rad = r.r == null ? radius() : r.r;
    var key = [Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h), rad, window.innerWidth, window.innerHeight].join(',');
    if (key === S.holeKey) return r;
    S.holeKey = key;
    st.setProperty('--pd-clip', holeClip(r, rad));
    return r;
  }

  /** 把当前视频矩形发给宿主（一次）。ResizeObserver 每帧调它，所以必须便宜：
      量一次 getBoundingClientRect + 一次宿主调用，别在这里做别的。
      **洞与原生画面共用同一个内接矩形 vid**：不多挖一圈漏底色/圆角差。 */
function layoutOnce() {
    if (!S.open) return false;
    /* 小窗态视频在独立窗口里，主窗不再算洞/发 layout。 */
    if (S.mini) return false;
    var stage = stageRect();
    if (!stage) {
      syncHole(null);
      /* 舞台无效时不能只是"不再发新矩形"：宿主会保留上一次的 g，画面仍停在
         旧位置。发一个 0×0 的矩形，让宿主把视觉层挪到屏幕外；等舞台恢复，
         下面会重新发真实矩形，画面自己回来。 */
      if (S.sentVid && S.sentVid.w !== 0) {
        var dead = {
          x: 0, y: 0, w: 0, h: 0,
          dpr: window.devicePixelRatio || 1,
          vw: window.innerWidth || 0,
          vh: window.innerHeight || 0,
          r: 0
        };
        S.sentVid = dead;
        C.host('mh_player_layout', dead).catch(function () { });
        return true;
      }
      return false;
    }
    /* 洞与原生画面共用同一个内接矩形 vid，不多挖一圈漏底色/圆角差。 */
    var vid = videoRect(stage);
    /* 洞每拍都写（幂等：显隐、圆角都要跟上）；宿主那条只在矩形真变了时发。 */
    syncHole(vid);
    var p = S.sentVid;
    if (p && Math.abs(p.x - vid.x) < 0.5 && Math.abs(p.y - vid.y) < 0.5 &&
        Math.abs(p.w - vid.w) < 0.5 && Math.abs(p.h - vid.h) < 0.5 &&
        Math.abs((p.r || 0) - (vid.r || 0)) < 0.01) return false;
    S.sentVid = vid;
    C.host('mh_player_layout', vid).catch(function () { });
    return true;
  }

  /** 窗口尺寸变了（拖边框 / 最大化 / 跨屏换缩放）：ResizeObserver 只在
   *  **尺寸**变了时触发，播放器"尺寸不变、位置变了"（独立播放器居中、窗口
   *  放大但外壳已经顶到 max-width）它一声不响 —— 洞会停在老地方。
   *  这里补一发声明的 resize，rAF 合帧，不做定时轮询（4.1.3）。 */
  function onWinResize() {
    if (!S.open) return;
    watchStart();
    if (S.raf) return;
    S.raf = requestAnimationFrame(function () {
      S.raf = 0;
      layoutOnce();
    });
  }

  /** 位置跟随：过渡/缩放期间逐帧对账，连续 450ms 矩形不变后自动停 rAF 省电；
   *  resize / ResizeObserver / 全屏切换 / 卡片收起再即时唤醒。 */
  var watchRaf = 0;
  var watchMovedAt = 0;
  function watchLoop() {
    watchRaf = 0;
    if (!S.open) return;
    if (layoutOnce()) watchMovedAt = Date.now();
    if (Date.now() - watchMovedAt < 450) {
      watchRaf = requestAnimationFrame(watchLoop);
    }
  }
  var transBound = false;
  function watchStart() {
    if (!transBound) {
      transBound = true;
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('transitionend', function (ev) {
          var t = ev && ev.target;
          if (!t) return;
          if (t.id !== 'pdStage' && !(t.classList && t.classList.contains('pdock'))) return;
          watchStart();
        }, true);
      }
    }
    watchMovedAt = Date.now();
    if (!watchRaf && S.open) watchRaf = requestAnimationFrame(watchLoop);
  }
  function watchStop() {
    if (watchRaf) { cancelAnimationFrame(watchRaf); watchRaf = 0; }
  }

  /** 布局大改（全屏切换 / 卡片收起）：唤醒跟随 rAF 并落定后补两拍。 */
  function settle() {
    watchStart();
    layoutOnce();
    setTimeout(watchStart, 120);
    setTimeout(layoutOnce, 420);
    setTimeout(watchStart, 680);
  }


  /* --------------------------------------------------------------- 全屏 */

  /** 进/出全屏。
   *
   *  第三版等窗口真到位再上 CSS —— 解决"假全屏"（那条 100vw
   *  按旧窗口算、画面没铺满），但**留下了闪屏**（第 2 条）：
   *  轮询要 1~2 帧，这期间窗口已经整屏、页面还是 940px 的停靠版式，
   *  屏幕上就是"小播放器闪一下再铺满"。
   *
   *  现在按方向分开，两边都满足"页面**永远不小于**窗口"：
   *    · 进全屏：先把 .pd-full 挂上（100vw/100vh 跟着窗口尺寸走，窗口怎么变
   *      页面就怎么长），再让窗口去全屏。中间不存在窗口比画面大的那一帧。
   *    · 出全屏：反过来。先让窗口缩回去（这一路页面一直是 100vw，始终铺满），
   *      等它真缩完再摘 .pd-full 回停靠版式。
   *  同一次切换 320ms 内不接受第二次（连点不该来回切）。 */
  function setFull(on, fromKey) {
    if (!S.open) return;
    var want = !!on;
    if (S.mini) { if (want && window.MHPLAYER && window.MHPLAYER.restoreMini) window.MHPLAYER.restoreMini(); return; }
    var now = Date.now();
    if (now - S.fullAt < 320) return;
    S.fullAt = now;
    if (want === S.full) { settle(); return; }
    snapLock();
    S.fullSwitch = true;
    /* ★ 2026-11-27：切换期间**不再藏视频**（原来先 mh_player_video(false)）。
       藏掉的那几百毫秒里，洞和画面都没了，只剩一块空底板 —— 用户
       「播放器全屏切换有点闪」。现在保留画面：宿主侧旧表面会被拉伸到
       新矩形顶上，切完表面重建再变清晰，空窗闪消失。
       代价：过渡那一两帧是"上一帧被轻微拉伸"（不是变形，比例由矩形守着）。 */
    if (want) {
      applyFull(true, fromKey);
      C.host('mh_set_fullscreen', true).catch(function () { });
      confirmFull(true, 0);
      return;
    }
    C.host('mh_set_fullscreen', false).catch(function () { });
    confirmFull(false, 0, fromKey);
  }

  /** 全屏这一拍锁住外壳的 width 过渡（.pd-snap）。
   *
   *  只写 `.modal.pd-full .pdock{transition:...}` 是不够的：**摘掉**这个类时
   *  过渡属性会立刻回到基础规则（含 width .24s），于是出全屏照样从 100vw
   *  慢慢缩回 940px，中间每一帧都是新比例 —— 画面被横向拉一次，就是用户
   *  看到的"闪"。所以两个方向都在切之前先上锁，切完 260ms 再摘。 */
  function snapLock() {
    var root = S.root;
    if (!root) return;
    root.classList.add('pd-snap');
    clearTimeout(S.snapT);
    S.snapT = setTimeout(function () {
      S.snapT = 0;
      if (root) root.classList.remove('pd-snap');
    }, 260);
  }

  /** 等窗口真的换完（最多 1s，超时也照做，别把界面卡住）。
   *  进全屏那一路 CSS 早就挂上了，这里只负责"窗口到位以后再量一次几何"；
   *  出全屏那一路还要等它落定才摘 .pd-full。 */
  function confirmFull(want, n, fromKey) {
    C.host('mh_shell_geom').then(function (g) {
      if (!S.open) return;
      var done = !!(g && g.full) === want || n >= 25;
      if (done) {
        if (!want) applyFull(false, fromKey);
        S.fullSwitch = false;
        settle();
        showVideoSoon();
        return;
      }
      setTimeout(function () { confirmFull(want, n + 1, fromKey); }, 40);
    }).catch(function () {
      if (!want) applyFull(false, fromKey);
      S.fullSwitch = false;
      settle();
      showVideoSoon();
    });
  }

  function showVideoSoon() {
    setTimeout(function () {
      if (!S.open || S.fullSwitch) return;
      C.host('mh_player_video', true).catch(function () { });
      S.vidShown = true;
      layoutOnce();
    }, 80);
  }

  function applyFull(want, fromKey) {
    if (!S.open) return;
    /* 进全屏之前栏是露着还是收着，决定这一拍怎么演（见下面 showBars 那段注释）。 */
    var wasBars = S.bars;
    S.full = !!want;
    if (S.wrap) S.wrap.classList.toggle('pd-full', S.full);
    document.body.classList.toggle('pd-full', S.full);
    if ($('pdFull')) {
      C.icon($('pdFull'), S.full ? ICON.exit : ICON.full);
      $('pdFull').setAttribute('aria-label', S.full ? '退出全屏' : '全屏');
    }
    /* 保持已打开的播放器浮层菜单（画质增强 / 弹幕 / 字幕 / 选集），
       随全屏尺寸自然适应，不再在进出全屏时强行收起。 */
    /* ★  口径（第 2 条）：
         「放大进入的时候上下栏应当是默认关闭的；若进入前上下栏没有收回，
           那么进入全屏模式的时候应当仍然先保留上下栏，然后再跟随动画快速收回去，
           这里的收回去的时长是正常的一半。」
       所以**不再**无条件 showBars()：
         · 进全屏 + 进之前已收起 → 保持收起（不能闪一下）；
         · 进全屏 + 进之前还露着 → 先留着，跟完全屏动画（200ms）再收，
           收的过渡走 .bars-fast = 正常 180ms 的一半（90ms）；
         · 出全屏 → 正常露出并重新计时；**键盘退出（Esc / F）不动栏**。 */

    /* 「播放器全屏状态 esc 退回会触发上下栏」——
       栏是被键盘按下去的，退出时又自己弹出来，等于键盘操作在叫栏
       （和 2026-11-24「键盘操作不许叫栏」同一条口径）。
       所以只有鼠标 / 按钮退出全屏才 showBars()；Esc / F 退出保持原状，
       栏本来收着就继续收着，鼠标贴上/下边才唤出。 */
    if (S.full) {
      clearTimeout(S.barsT);
      S.barsT = 0;
      if (wasBars) {
        S.bars = true;
        paintBars();
        S.barsT = setTimeout(function () {
          S.barsT = 0;
          if (!S.open || !S.full || S.menu) return;
          if (S.root) S.root.classList.add('bars-fast');
          S.bars = false;
          paintBars();
          /* 过渡走完摘掉短时长，别让下一次正常收起也变成一半 */
          setTimeout(function () {
            if (S.root) S.root.classList.remove('bars-fast');
          }, 130);
        }, 200);
      } else {
        S.bars = false;
        paintBars();
      }
    } else if (fromKey) {
      /* 键盘退出：栏保持现在的样子（收着就继续收着），只把自动收起重新计时 */
      if (S.bars) scheduleHide();
    } else {
      showBars();
    }
    /* 进/出全屏：洞的开关跟着 S.full 走（判据在 syncHole 里）。
       settle 的第一拍就会同步几何，别在这里再单独 syncHole 一次 ——
       那一拍量到的是过渡中的矩形。 */
    settle();
    /* 窗口换完再把键盘焦点抢回来 —— 抢早了会被 Windows 还回去（Esc/F 失效） */
    setTimeout(function () { C.host('mh_player_focus').catch(function () { }); }, 120);
  }

  /* --------------------------------------------------------- 上下栏自动收回
   *
   *  口径：
   *    「全屏是假的，上下两栏也不能自动收回（和漫画阅读器一样方法处理，
   *      但是鼠标任意在哪悬浮，两栏都会出现）」
   *    「这个界面的也是一样，我希望上下两栏都不是固定在那的」
   *
   *  和阅读器同一套逻辑：**停手 N ms 就收**；只有光标贴上边 / 贴下边才重新露出。
   *  B1 之后 WebView2 盖在视频窗上面，画面区域的 pointermove 也能收到 ——
   *  不再需要宿主轮询喂坐标，判据全部来自 DOM。
   */

  function barsCanHide() {
    /* 抽屉开着时**不许收栏**：开抽屉的按钮在栏上，栏一收按钮就没了
       （调完底色回头找不到栏是 2026-11-25 的实测）。 */
    return S.open && !S.menu && !C.ctxOpen() && !S.dragSeek;
  }

  function paintBars() {
    var root = S.root;
    if (!root) return;
    root.classList.toggle('bars-off', !S.bars);
    document.body.classList.toggle('pd-bars-off', !S.bars);
  }

  function showBars() {
    clearTimeout(S.barsT);
    S.barsT = 0;
    if (!S.bars) { S.bars = true; paintBars(); }
    scheduleHide();
  }

  function scheduleHide() {
    clearTimeout(S.barsT);
    if (!barsCanHide()) return;
    S.barsT = setTimeout(hideBars, BARS_MS);
  }

  function hideBars() {
    if (!barsCanHide()) return;
    if (!S.bars) return;
    S.bars = false;
    paintBars();
  }

  /** 光标在页面坐标系里的位置（CSS px）。
   *
   *  判据用**播放器自己的矩形**而不是 window.innerHeight：停靠模式下播放器只占
   *  屏幕右半边，用视口高度会把"窗口底部"当成"播放器底部"，收起后再也弹不出来。
   */
  function onCursor(cx, cy) {
    if (!S.open) return;
    var r = S.root ? S.root.getBoundingClientRect() : null;
    var top = r ? r.top : 0;
    var bot = r ? r.bottom : (window.innerHeight || 0);
    var nearEdge = cy <= top + EDGE_TOP || cy >= bot - EDGE_BOT;
    if (!S.bars) {
      /* 收着的时候：贴边 + **停住 EDGE_DWELL** 才弹。中间晃鼠标不弹（明确要求
         不要那种）；快速划过去也不弹 —— 只有真的把光标停在边缘才叫出来。 */
      if (!nearEdge) {
        if (S.edgeT) { clearTimeout(S.edgeT); S.edgeT = 0; }
        return;
      }
      if (!S.edgeT) {
        S.edgeT = setTimeout(function () {
          S.edgeT = 0;
          showBars();
        }, EDGE_DWELL);
      }
      return;
    }
    if (S.edgeT) { clearTimeout(S.edgeT); S.edgeT = 0; }
    if (S.dragSeek) return;   /* 拖进度条时别收 */
    scheduleHide();
  }



  return {
    stageRect: stageRect,
    sourceAspect: sourceAspect,
    fitAspect: fitAspect,
    videoRect: videoRect,
    layoutOnce: layoutOnce,
    radius: radius,
    syncLayer: syncLayer,
    syncHole: syncHole,
    onWinResize: onWinResize,
    watchStart: watchStart,
    watchStop: watchStop,
    settle: settle,
    setFull: setFull,
    applyFull: applyFull,
    barsCanHide: barsCanHide,
    paintBars: paintBars,
    showBars: showBars,
    scheduleHide: scheduleHide,
    hideBars: hideBars,
    onCursor: onCursor
  };
};
