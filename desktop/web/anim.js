/* anim.js — ANIM_215 全站交互动效（C 方案「深度叠化」，2026-10-23 .5）

   为什么单独拆一个文件、何时用 rAF 补间、何时用 CSS keyframes：
   1) 菜单（menuIn / menuOut）与模态框（modalIn / modalOut）已改为纯 CSS keyframes +
      状态类幂等切换（与 .dock 的 dockSetShown 同一原理）：入场只在不可见→可见时播一次，
      已打开时幂等不重播；退场播完（animationend + 定时兜底）才隐藏/执行回调，
      退场途中重开则取消退场并挂 hold 类（animation:none）定在不透明状态。
   2) 只动 transform / opacity：不触发布局，合成层就能做完，240ms 内不掉帧。
   3) prefers-reduced-motion: reduce 时全部退化成瞬时（直接把终态写上），不做任何补间。
   4) 所有入口都做了「拿不到元素就同步执行原逻辑」的保护：动效永远不许是单点故障。

   五处挂点：
     tab 切换   → ANIM.switchTab(nextSection)      （core.js 的 nav 点击里调）
     列表进场   → ANIM.armList() + ANIM.listIn(box, sel)（renderLibrary 里调，只播一次）
     阅读器打开 → ANIM.flipOpen(layer, body)        （reader.js 的 readerRender 里调）
     翻页/跳页/列表与视图切换 → ANIM.tween 系列功能性补间（rAF 仅保留给这些场景）
     翻页       → ANIM.turn(track, outSlot, inSlot, dir, ms, reverse, done)
 大幅跳页 → ANIM.jump(body, ms, swap) （.8：拖动底部进度条 / 跳页码）
     弹层显隐   → ANIM.watchModals()（MutationObserver 盯 #[confirm/color/dirPicker/import]Box 的 hidden）
*/
(function () {
  "use strict";
  var ANIM = window.ANIM = window.ANIM || {};

  var DUR = 240;                      /* 统一时长：240ms */
  var ENTRY_MS = 432;                 /* 阅读器进场：240 × 1.8 */
  var TAB_MS = 360;                   /* 侧栏切页：V5（拍板） */

  var STAGGER = 20;                   /* 列表逐卡间隔 */
  var CLOSE_MS = 230;                 /* 关闭/退出比进入快一点，避免拖沓 */

  /* easeSmooth = p*p*(3-2p)：两端速度为 0，中段快。"深度"感来自这个曲线 + 极小的缩放差。 */
  function ease(p) { return p * p * (3 - 2 * p); }

  /* easeOutCubic：起手就有速度、尾巴长。
     ⚠ 侧栏切页**必须用它，不能用 easeSmooth**：S 型在 p=0 处导数为 0，
       前 1/4 时间画面几乎不动，变化全挤在中段 120ms —— 的原话是
       「动画几乎是没有完成在人眼中就像是瞬移了」。见 ANIM.switchTab 的 V5 说明。 */
  function easeOutCubic(p) { return 1 - Math.pow(1 - p, 3); }

  function reduced() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); }
    catch (e) { return false; }
  }

  /* 逐帧补间：step(e, p) 里 e 是缓动后的进度、p 是线性进度。
     额外挂一个 ms+600 的 setTimeout 兜底：窗口在后台时 rAF 会被暂停，
     没有兜底就会出现"关掉阅读器但层还在"的僵尸 DOM。 */
  function tween(ms, step, done, easeFn) {
    var ez = easeFn || ease;
    var finished = false;
    var finish = function () {
      if (finished) return;
      finished = true;
      if (done) { try { done(); } catch (e) { } }
    };
    if (!(ms > 0) || reduced()) {
      try { step(1, 1); } catch (e) { }
      finish();
      return;
    }
    var t0 = 0;
    var tick = function (ts) {
      if (finished) return;
      if (!t0) t0 = ts;
      var p = Math.min(1, (ts - t0) / ms);
      try { step(ez(p), p); } catch (e) { finish(); return; }
      if (p < 1) requestAnimationFrame(tick); else finish();
    };
    requestAnimationFrame(tick);
    try { setTimeout(finish, ms + 600); } catch (e) { }
  }
  ANIM.tween = tween;
  /* 关闭播放器时壳的收缩曲线：起手就有速度、尾巴减速（收缩不能"先愣一下"） */
  ANIM.easeOutCubic = easeOutCubic;

  /* ------------------------------------------------------------ 2. 漫画库列表进场
     只在「切到漫画」「切列表/卡片视图」时播一次。搜索框每敲一个字都重绘一次，
     每次都播会闪，所以用一次性的 arm 开关，播完自动关。 */
  var armed = false;
  ANIM.armList = function () { armed = true; };

  ANIM.listIn = function (box, sel) {
    if (!armed) return;
    armed = false;
    if (!box || reduced()) return;
    /* r11：启动过场（#bootVeil）还在 = 这次是"开软件的第一屏"。
       过场本身就是入场动画，再叠一层「逐卡淡入」等于同一件事做两遍
       （r7 已经为「进漫画播两遍动画」返工过一次）；而且 60 张卡逐卡错开
       20ms + 240ms ≈ 最多 1.4 秒，很可能在遮罩滑走之后还在动，
       看起来就像「漫画还在自己抖」。所以启动时直接跳过，让卡片一出现就是稳定的。 */
    if (document.getElementById('bootVeil')) return;
    var nodes = box.querySelectorAll(sel || ".librow");
    if (!nodes.length) return;
    var n = Math.min(nodes.length, 60);       /* 上千本时别把首帧拖死 */
    var els = [], i;
    for (i = 0; i < n; i++) {
      els.push(nodes[i]);
      nodes[i].style.opacity = "0";
      nodes[i].style.transform = "translateY(14px)";
    }
    var start = (window.performance && performance.now) ? performance.now() : Date.now();
    var tick = function () {
      var now = (window.performance && performance.now) ? performance.now() : Date.now();
      var t = now - start;
      var alive = 0;
      for (var j = 0; j < els.length; j++) {
        var el = els[j];
        if (!el || !el.parentNode) continue;
        var q = (t - j * STAGGER) / DUR;
        if (q < 0) { alive++; continue; }
        if (q > 1) q = 1;
        var e = ease(q);
        el.style.opacity = String(0.12 + 0.88 * e);
        el.style.transform = "translateY(" + ((1 - e) * 14).toFixed(2) + "px)";
        if (q >= 1) { el.style.opacity = ""; el.style.transform = ""; }
        else alive++;
      }
      if (alive > 0) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    /* 兜底：万一 rAF 没跑（后台），1.2s 后直接把终态写上，别让列表停在 opacity:0 */
    setTimeout(function () {
      for (var j = 0; j < els.length; j++) {
        if (els[j] && els[j].parentNode) { els[j].style.opacity = ""; els[j].style.transform = ""; }
      }
    }, (n - 1) * STAGGER + DUR + 600);
  };

  /* --------------------------------------------------- 2b. 视图切换（网格 ↔ 列表）
     「切到详细列表的动画怎么不统一也就是变了」。
     原因：切视图只是 armList() + renderLibrary() 硬换 innerHTML —— 谁在同一帧里
     又调了一次 renderLibrary（队列刷新、封面自愈、loadLibrary 的收尾），
     那一帧的"逐项淡入"就整个被打掉，于是两个方向的观感一个有一个没有。
     这里统一成一个过场：先整块淡出 + 极轻微收缩（120ms），换内容，再淡回（160ms），
     内容的逐项淡入照旧交给 listIn（时长/位移量仍用同一套常量）。
     两个方向走同一条路，慢动作看也长得一样。 */
  /* 还原 viewSwap 临时加的 will-change，避免整块容器常驻合成层；
     传入 tok 时仅当前令牌可清，防止被中断的旧补间误清后一次补间。 */
  function clearWillChange(box, prev, tok) {
    if (!box || !box.style) return;
    if (tok != null && box.__swapTok !== tok) return;
    box.style.willChange = prev || '';
  }
  ANIM.viewSwap = function (box, swap) {
    if (!box || typeof swap !== 'function') { if (swap) { try { swap(); } catch (e) { } } clearWillChange(box, ''); return; }
    if (reduced()) { try { swap(); } catch (e) { } clearWillChange(box, ''); return; }
    var tok = (box.__swapTok = (box.__swapTok || 0) + 1);
    var prevWC = box.style.willChange;
    if (prevWC === 'opacity, transform') prevWC = '';
    box.style.willChange = 'opacity, transform';
    tween(120, function (e) {
      if (tok !== box.__swapTok) { clearWillChange(box, prevWC, tok); return; }
      box.style.opacity = String(1 - 0.55 * e);
      box.style.transform = 'scale(' + (1 - 0.008 * e).toFixed(4) + ')';
    }, function () {
      if (tok !== box.__swapTok) { clearWillChange(box, prevWC, tok); return; }
      try { swap(); } catch (e) { }
      tween(160, function (e) {
        if (tok !== box.__swapTok) { clearWillChange(box, prevWC, tok); return; }
        box.style.opacity = String(0.45 + 0.55 * e);
        box.style.transform = 'scale(' + (0.992 + 0.008 * e).toFixed(4) + ')';
      }, function () {
        if (tok !== box.__swapTok) { clearWillChange(box, prevWC, tok); return; }
        box.style.opacity = '';
        box.style.transform = '';
        clearWillChange(box, prevWC, tok);
      });
    });
  };

  /* ---------------------------------------------- 2c. 子视图 / 内容区切换（paneIn）
     与 viewSwap 的分工：viewSwap 是「同一块区域原地换列表形态」（先淡出再淡入，两相）；
     paneIn 是「切页签 / 切模式 / 换源 / 异步内容到达」的单相入场 —— 新内容直接以
     from 透明度 + 极小位移起手，第一帧就有响应，不出现空白帧，也不阻塞输入。
     参数：{ axis: 'x'|'y'|'none', dir: 1|-1, dist: 8, ms: 180, from: 0.55（下限 0.55，避免内容透出大片底色闪白） }
     - x：横向切页（设置页签 / 在线源模式 / 面板换类目），dir 与页面方向一致；
     - y：纵向换内容（进/出在线源 / 向导步骤 / 异步结果到达）；
     - none：只淡化（阅读器模式切换等不能碰 transform 的场景）。
     令牌 __floatTok 与 floatIn 共用：快速连点时后一次直接接管，旧补间自动停写。 */
  ANIM.paneIn = function (el, opts) {
    if (!el || !el.style) return;
    var o = opts || {};
    var axis = (o.axis === 'x' || o.axis === 'y') ? o.axis : 'none';
    var dir = o.dir < 0 ? -1 : 1;
    var dist = o.dist == null ? 8 : Number(o.dist);
    var ms = o.ms > 0 ? Number(o.ms) : 180;
    var from = o.from == null ? 0.55 : Math.max(0.55, Math.min(1, Number(o.from)));
    var tok = (el.__floatTok = (el.__floatTok || 0) + 1);
    if (reduced() || !(ms > 0)) {
      el.style.opacity = '';
      if (axis !== 'none') el.style.transform = '';
      el.style.willChange = '';
      return;
    }
    var shift = axis === 'x' ? dir * dist : (axis === 'y' ? dir * dist : 0);
    var fmt = function (e) {
      return 'translate' + (axis === 'x' ? 'X' : 'Y') + '(' + ((1 - e) * shift).toFixed(2) + 'px)';
    };
    /* 同步写初始态：rAF 第一帧之前就位，避免先闪一帧全不透明。
       axis:'none' 绝不碰 transform（阅读器缩放 / 平移就写在同一层上）。 */
    el.style.willChange = 'opacity, transform';
    el.style.opacity = String(from);
    if (axis !== 'none') el.style.transform = fmt(0);
    tween(ms, function (e) {
      if (tok !== el.__floatTok) return;
      el.style.opacity = String(from + (1 - from) * e);
      if (axis !== 'none') el.style.transform = fmt(e);
    }, function () {
      if (tok !== el.__floatTok) return;
      el.style.opacity = '';
      if (axis !== 'none') el.style.transform = '';
      el.style.willChange = '';
    }, easeOutCubic);
  };


  /* ------------------------------------------------------------ 3. 阅读器打开
     2026-10-23 改：**点击即播，不再等首屏图**。
     旧版要等第一张图 load（兜底 320ms），—— 手指点下去到看见动画之间
     空了一段，观感像"点了没反应"。现在立刻开跑，432ms（240 × 1.8，约定放慢
     1.8 倍）里从 0 淡到 1、body 从 1.012 收到 1；图片晚到也只是在黑底上补出来，
     不会再有"先静默再播"的空窗。 */
  ANIM.flipOpen = function (layer, body) {
    if (!layer) return;
    if (!layer.parentNode) return;
    layer.style.opacity = "0";
    if (body) body.style.transform = "scale(1.012)";
    layer.style.willChange = "opacity";
    tween(ENTRY_MS, function (e) {
      layer.style.opacity = String(e);
      if (body) body.style.transform = "scale(" + (1.012 - 0.012 * e).toFixed(4) + ")";
    }, function () {
      layer.style.opacity = "";
      layer.style.willChange = "";
      if (body) body.style.transform = "";
      try { if (window.readerInvalidateFrame) window.readerInvalidateFrame(); } catch (e) { }
    });
  };

  /* ------------------------------------------------------------ 4. 阅读器关闭
     反向 230ms 淡出。调用方把 removeChild 放在 done 里 —— 直接删 = 硬切。
     缓动必须走 easeOutCubic：tween 默认的 S 型在 p=0 处导数为 0，前 1/4 里
     黑幕几乎不动、亮度全挤在中段一下子冲完 —— 退出过程看着像"中途闪一下白"。
     easeOutCubic 起手就有速度、尾巴长，整屏从黑到书库是渐亮而不是爆亮。 */
  ANIM.flipClose = function (layer, body, done) {
    if (!layer || !layer.parentNode) { if (done) done(); return; }
    tween(CLOSE_MS, function (e) {
      layer.style.opacity = String(1 - e);
    }, function () {
      if (done) done();
    }, easeOutCubic);
  };

  /* ------------------------------------------------------------ 5. 翻页（单页 / 双页）
     2026-10-23 改：**只横移 + 淡化，绝不改画面尺寸**。
     上一版给进/出屏乘了 1.012→1 的缩放，是"页面内容发生一定偏移再回归
     原位，这个不行" —— 那是缩放让画面先涨大一点再缩回来，读图时非常出戏。
     现在 --rturn 不再写入（CSS 里默认 1），只写 --ropacity 做交叉淡化：
     出屏 1 → 0（前 74% 就化完）、进屏 0 → 1。轨道仍然是逐帧 translateX，
     画面只会平移，没有任何缩放/形变。 */
  var turnTok = 0;
  var turnDone = null;

  function clearVars(slot) {
    if (!slot || !slot.style) return;
    slot.style.removeProperty("--ropacity");
    slot.style.removeProperty("--rturn");
  }

  ANIM.turn = function (track, outSlot, inSlot, dir, ms, reverse, done) {
    /* 上一次翻页还在跑就被再翻一次：先把上次的收尾跑掉，避免轨道停在半路 */
    if (turnDone) { var d0 = turnDone; turnDone = null; try { d0(); } catch (e) { } }
    var tok = ++turnTok;
    var d = dir > 0 ? 1 : (dir < 0 ? -1 : 0);
    if (!track || !d) { if (done) done(); return; }
    turnDone = done;
    var from = -33.3333;
    var to = from + d * (reverse ? 33.3333 : -33.3333);
    var setOp = function (slot, op) {
      if (!slot || !slot.style) return;
      slot.style.setProperty("--ropacity", String(op));
    };
    if (reduced()) {
      clearVars(outSlot); clearVars(inSlot);
      turnDone = null;
      if (done) done();
      return;
    }
    track.style.transition = "none";     /* 逐帧推进，不要 CSS 过渡来抢 */
    tween(ms > 0 ? ms : DUR, function (e) {
      if (tok !== turnTok) return;
      track.style.transform = "translateX(" + (from + (to - from) * e).toFixed(4) + "%)";
      setOp(outSlot, Math.max(0, 1 - e * 1.35).toFixed(4));
      setOp(inSlot, Math.min(1, e * 1.15).toFixed(4));
    }, function () {
      if (tok !== turnTok) return;
      clearVars(outSlot); clearVars(inSlot);
      track.style.transition = "none";
      track.style.transform = "translateX(-33.3333%)";
      turnDone = null;
      if (done) done();
    });
  };

 /* ------------------------------------------------------------ 5b. 大幅跳页（.8）
     「以此换页，尤其是大幅度换页的过渡生硬有类似残影的样子，
     滚动模式没有这个问题，但是单页或双页模式需要……动画最好要比连续条漫的
     大幅度切页动画速度快两倍。」

     病因不是"动画太短"，是**根本没有动画**：readerGoPage 对非相邻跳页直接
     readerTrackSettle()，三个槽 innerHTML 全清重建、同步换完。旧画面那张合成
     纹理还没被新帧覆盖，于是先看到 1~2 帧旧图 —— 就是的"残影"，然后硬切。

     做法：把"换"这一步藏进一次极短的淡出淡入里。
       p 0 → .45   画面淡到 0（约 85ms）
       p = .45     在**完全不透明为 0 的那一帧**里同步 swap()（重建槽位，看不见）
       p .45 → 1   从 0 淡回来（约 105ms）
     ⚠ 只动 opacity，绝不碰 transform：阅读器的缩放/平移就写在同一层
       （--rzoom / --rpanx / --rpany，以及进场时 body.style.transform），
       碰 transform 会和缩放打架。opacity 是正交的一条，任何缩放下都安全。
     ⚠ 用到的是 tween 的**线性**进度 p（不是缓动后的 e）：p 决定"什么时候换"，
       必须可预测；缓动只留给人眼看到的明暗变化。 */
  var JUMP_MS = 190;                  /* 条漫大跳走 smooth scroll 约 350~450ms，取一半 */
  var jumpTok = 0;                    /* 连续拖两次进度条：后一次作废前一次的补间 */
  ANIM.jump = function (el, ms, swap, done) {
    var tok = ++jumpTok;
 /* 这一处是**原有**的写法，不是这轮加的：jump 的 done 会切页，
       出错不能把阅读器卡在半路，所以留着兜底。 */
    var finish = function () { if (done) { try { done(); } catch (e) { } } };
    var doSwap = function () {
      if (!swap) return;
      var s = swap; swap = null;
      try { s(); } catch (e) { }
    };
    if (!el || !el.style) { doSwap(); finish(); return; }
    if (reduced()) { doSwap(); finish(); return; }
    el.style.willChange = "opacity";
    tween(ms > 0 ? ms : JUMP_MS, function (e, p) {
      if (tok !== jumpTok) return;
      if (swap) {
        /* 还没换：前 45% 淡出；到点了**先写 opacity=0 再换**，
           这样换页发生在"已经完全不透明为 0"的那一帧（顺序不能倒）。 */
        if (p < 0.45) { el.style.opacity = (1 - p / 0.45).toFixed(3); return; }
        el.style.opacity = "0";
        doSwap();
        return;
      }
      el.style.opacity = Math.min(1, Math.max(0, (p - 0.45) / 0.55)).toFixed(3);
    }, function () {
      if (tok !== jumpTok) return;
      doSwap();
      el.style.opacity = "";
      el.style.willChange = "";
      finish();
    });
  };

  /* 页面/卡片从下方浮出：只动 opacity + translateY，不碰宽度、不碰缩放。
     关闭播放器回详情/回一级菜单、换页回港都用这一套（2026-11-30）。
     用 rAF 而不是 CSS keyframes：WebView2 会合帧（见文件头）。 */
  ANIM.floatIn = function (el, opts) {
    if (!el) return;
    var o = opts || {};
    var lift = o.lift == null ? 28 : o.lift;
    var ms = o.ms > 0 ? o.ms : 460;
    var tok = (el.__floatTok = (el.__floatTok || 0) + 1);
    el.style.transition = 'none';
    el.style.opacity = '0';
    el.style.transform = 'translateY(' + lift + 'px)';
    el.style.willChange = 'opacity, transform';
    tween(ms, function (e) {
      if (tok !== el.__floatTok) return;
      el.style.opacity = String(e);
      el.style.transform = 'translateY(' + (lift * (1 - e)).toFixed(2) + 'px)';
    }, function () {
      if (tok !== el.__floatTok) return;
      el.style.transition = '';
      el.style.opacity = '';
      el.style.transform = '';
      el.style.willChange = '';
    }, easeOutCubic);
  };

  /* 瞬态菜单与模态框：状态驱动的纯 CSS 出入场（与 .dock 的 dockSetShown 同一原理）。
     入场只在不可见→可见播一次，已打开幂等不重播；退场播完才回调/隐藏；中途重开取消退场并定住。 */
  var MODAL_OUT_FALLBACK = 180;
  var MENU_OUT_FALLBACK = 130;

  function runMotionCbs(el, key) {
    var list = el[key] || [];
    el[key] = [];
    for (var i = 0; i < list.length; i++) { try { list[i](); } catch (e) { } }
  }

  function completeMenuOut(el) {
    el.classList.remove('mh-menu-leave', 'mh-menu-hold', 'show');
    el.style.pointerEvents = '';
    runMotionCbs(el, '__mMenuCbs');
    var after = el.__afterMenuClose;
    el.__afterMenuClose = null;
    if (after) { try { after(); } catch (e) { } }
  }

  function finishMenuOut(el) {
    if (el.__mMenuT) { clearTimeout(el.__mMenuT); el.__mMenuT = 0; }
    if (!el.classList.contains('mh-menu-leave')) return;
    completeMenuOut(el);
  }

  function bindMenuMotion(el) {
    if (el.__mMenuBound || !el.addEventListener) return;
    el.__mMenuBound = true;
    el.addEventListener('animationend', function (ev) {
      if (ev.target === el && ev.animationName === 'mhMenuOut') finishMenuOut(el);
    });
  }

  ANIM.menuIn = function (el) {
    if (!el) return;
    bindMenuMotion(el);
    el.__mtok = (el.__mtok || 0) + 1;
    if (el.__mMenuT) { clearTimeout(el.__mMenuT); el.__mMenuT = 0; }
    el.style.pointerEvents = '';
    if (el.classList.contains('mh-menu-leave')) {
      el.classList.remove('mh-menu-leave');
      el.classList.add('mh-menu-hold');
      el.classList.add('show');
      el.__mMenuCbs = [];
      return;
    }
    if (el.classList.contains('show')) return;
    el.classList.remove('mh-menu-hold');
    el.classList.add('show');
  };

  ANIM.menuOut = function (el, done) {
    var finish = function () { if (done) done(); };
    if (!el) { finish(); return; }
    bindMenuMotion(el);
    if (!el.classList.contains('show') && !el.classList.contains('mh-menu-leave')) { finish(); return; }
    if (done) (el.__mMenuCbs = el.__mMenuCbs || []).push(finish);
    if (reduced()) {
      if (el.__mMenuT) { clearTimeout(el.__mMenuT); el.__mMenuT = 0; }
      completeMenuOut(el);
      return;
    }
    el.__mtok = (el.__mtok || 0) + 1;
    if (el.classList.contains('mh-menu-leave')) return;
    el.classList.remove('mh-menu-hold');
    el.classList.add('mh-menu-leave');
    el.style.pointerEvents = 'none';
    el.__mMenuT = setTimeout(function () { finishMenuOut(el); }, MENU_OUT_FALLBACK);
  };

  function finishModalOut(el) {
    if (el.__mModalT) { clearTimeout(el.__mModalT); el.__mModalT = 0; }
    if (!el.classList.contains('mh-modal-out')) return;
    el.classList.remove('mh-modal-out', 'mh-modal-hold', 'mh-modal-in');
    el.style.opacity = '';
    el.style.pointerEvents = '';
    runMotionCbs(el, '__mModalCbs');
  }

  function bindModalMotion(el) {
    if (el.__mModalBound || !el.addEventListener) return;
    el.__mModalBound = true;
    el.addEventListener('animationend', function (ev) {
      if (ev.target === el && ev.animationName === 'mhModalBgOut') finishModalOut(el);
    });
  }

  ANIM.modalIn = function (el) {
    if (!el || !el.classList) return;
    if (el.classList.contains('pd-split') || el.classList.contains('pd-full')
        || el.classList.contains('pdstandalone')) return;
    el.__mtok = (el.__mtok || 0) + 1;
    if (el.classList.contains('page')) {
      el.hidden = false;
      var boxP = el.querySelector('.modalbox') || el.firstElementChild;
      if (boxP && !reduced()) ANIM.floatIn(boxP, { ms: 200, lift: 8 });
      return;
    }
    bindModalMotion(el);
    var isLeaving = el.classList.contains('mh-modal-out');
    if (el.__mModalT) { clearTimeout(el.__mModalT); el.__mModalT = 0; }
    el.style.pointerEvents = '';
    el.hidden = false;
    el.style.opacity = '';
    if (isLeaving) {
      el.classList.remove('mh-modal-out', 'mh-modal-in');
      el.classList.add('mh-modal-hold');
      el.__mModalCbs = [];
      return;
    }
    if (el.classList.contains('mh-modal-in') || el.classList.contains('mh-modal-hold')) return;
    el.classList.remove('mh-modal-out', 'mh-modal-hold');
    el.classList.add('mh-modal-in');
  };

  ANIM.modalOut = function (el, done) {
    var finish = function () { if (done) done(); };
    if (!el || !el.classList) { finish(); return; }
    if (el.classList.contains('page')) {
      el.__floatTok = (el.__floatTok || 0) + 1;
      finish();
      var others = document.querySelectorAll('.modal.page:not([hidden])');
      var backToMain = Array.prototype.every.call(others, function (n) { return n === el; });
      if (backToMain) {
        var target = document.querySelector('section.active') || document.querySelector('.wrap');
        if (target) ANIM.floatIn(target, { ms: 240, lift: 8 });
      }
      return;
    }
    bindModalMotion(el);
    el.__floatTok = (el.__floatTok || 0) + 1;
    el.__mtok = (el.__mtok || 0) + 1;
    if (done) (el.__mModalCbs = el.__mModalCbs || []).push(finish);
    if (reduced() || el.hidden) {
      if (el.__mModalT) { clearTimeout(el.__mModalT); el.__mModalT = 0; }
      el.classList.remove('mh-modal-out', 'mh-modal-hold', 'mh-modal-in');
      el.style.opacity = '';
      el.style.pointerEvents = '';
      el.hidden = true;
      runMotionCbs(el, '__mModalCbs');
      return;
    }
    if (el.classList.contains('mh-modal-out')) return;
    el.classList.remove('mh-modal-in', 'mh-modal-hold');
    el.classList.add('mh-modal-out');
    el.style.pointerEvents = 'none';
    el.__mModalT = setTimeout(function () { finishModalOut(el); }, MODAL_OUT_FALLBACK);
  };

  ANIM.watchModals = function () {
    if (!window.MutationObserver) return;
    var ids = ["confirmBox", "colorBox", "dirPicker", "importBox", "shortcutModal"];
    var obs = new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var el = recs[i].target;
        if (el && el.nodeType === 1 && !el.hasAttribute("hidden")) ANIM.modalIn(el);
      }
    });
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (el) obs.observe(el, { attributes: true, attributeFilter: ["hidden"] });
    }
 /*：动态弹层（rtMoreModal / rtCatDialog / mhCopyDialog…）是 createElement
       之后 append 到 body 的，没有任何 hidden 变化可盯 —— 所以直接盯 body 的新增节点。
       modalIn 在 MutationObserver 的回调（microtask）里同步写初始态，不会先闪一帧。 */
    var bodyObs = new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var added = recs[i].addedNodes || [];
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (n && n.nodeType === 1 && n.classList && n.classList.contains("modal")) {
            ANIM.modalIn(n);
          }
        }
      }
    });
    bodyObs.observe(document.body, { childList: true });
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { ANIM.watchModals(); });
  } else {
    ANIM.watchModals();
  }
})();

