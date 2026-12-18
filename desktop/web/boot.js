/* ============================================================================
   R11 · 启动加载动画（boot.js）
   ----------------------------------------------------------------------------
   打开软件时漫画在加载，但窗口里**什么都没有**，
   像卡住了；阅读器进书时那三个点的浮动反而是"在干活"的信号。
   所以这里把那段等待做成一段明确的、看得懂的过场：

       三点呼吸浮动（与阅读器同名 keyframes rlBounce、同节奏）
         → 数据就绪：整页加载页直接淡出，进入已渲染的漫画库

   三条硬规矩（都不能破）：
     1. **4 秒必进界面**。接口卡死/漫画读不出来也必须走完动画进主界面，
        绝不停在加载页 —— 这是 r8「启动遮罩」那条兜底的延续。
     2. 库读得快就按 MIN 兜住（620ms），不为了放动画硬等；
        读得慢就老老实实一直转，读完立刻走。
     3. 用户开了「减少动态效果」→ 直接 120ms 淡出，不走完整淡出。

   谁调它：
     · core.js 的 revealBoot()  → BOOT.reveal()（"可以进界面了"的请求）
     · lib-controller.js 的 loadLibrary 结尾 → BOOT.libReady()（"库画完了"）
   两个信号都到（且当前页是漫画）才真正开翻；当前页不是漫画则只等 reveal。
   ============================================================================ */
(function () {
  'use strict';
  if (window.BOOT) return;

  var body = document.body;
  var veil = document.getElementById('bootVeil');
  var tip = veil ? veil.querySelector('.boot-tip') : null;

  var MIN = 180;        // 首屏就绪后极短兜底，不再人为硬卡
  var OUT = 200;        // 内容淡出（留余量后摘元素）
  var HARD = 5000;      // 硬兜底：最晚 5s 必进主界面，不再因远程壁纸卡死遮罩

  // performance.now() 本身即从页面导航开始计时；网页版脚本下载期间遮罩已展示，不重复计 MIN
  var t0 = (window.performance && performance.now) ? 0 : now();
  var requested = false;   // reveal() 来过
  var libDone = false;     // 漫画画完了
  var bgDone = false;      // 背景图已就绪（或确认无背景图）
  var started = false;     // 已经开始收尾动画
  var finished = false;
  var minTimer = 0, hardTimer = 0;
  var reduce = false;

  function now() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  try {
    reduce = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) { }

  function tabName() {
    try { return (typeof currentTab === 'function') ? currentTab() : ''; } catch (e) { return ''; }
  }

  /* 一句话就够：「正在加载」。以前按页分「正在读取漫画库…」/「正在准备界面…」，
      说前者不如四个字准 —— 也确实是在替用户猜哪一步慢。 */
  function setTip() {
    if (!tip) return;
    tip.textContent = '正在加载';
  }

  /** 条件够了就开始计时收尾；不够就什么都不做（等下一次信号）。 */
  function maybe() {
    if (started || finished) return;
    if (!veil) return finish();
    if (!requested) return;
    if (!bgDone) return;                              // 背景图还没就绪：接着转
    var needLib = tabName() === 'lib';
    if (needLib && !libDone) return;                  // 库还没画完：接着转
    var wait = Math.max(0, MIN - (now() - t0));
    if (!minTimer) minTimer = setTimeout(exit, wait);
  }

  /** 加载就绪：整页加载页直接淡出进入主界面（无翻页 / 缩放 / 收拢）。 */
  function exit() {
    if (started || finished) return;
    started = true;
    if (minTimer) { clearTimeout(minTimer); minTimer = 0; }
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = 0; }

    setTip();

    /* 减少动态效果 / 没有遮罩元素：不折腾，淡一下就完 */
    if (!veil || reduce) return quick();

    /* 先把正文放开、让它在遮罩还盖满整窗时画好首帧，再整页淡出。 */
    body.classList.add('boot-out');
    body.classList.remove('booting');
    veil.setAttribute('data-phase', 'out');
    setTimeout(clearVeil, OUT);
  }

  function quick() {
    body.classList.remove('booting');
    body.classList.remove('boot-out');
    if (veil) {
      veil.style.transition = 'opacity .12s linear';
      veil.style.opacity = '0';
    }
    setTimeout(clearVeil, 140);
  }

  function clearVeil() {
    if (finished) return;
    finished = true;
    body.classList.remove('booting');
    body.classList.remove('boot-out');
    if (veil && veil.parentNode) veil.parentNode.removeChild(veil);
    veil = null;
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = 0; }
    if (minTimer) { clearTimeout(minTimer); minTimer = 0; }
  }

  function finish() {
    finished = true;
    body.classList.remove('booting');
    body.classList.remove('boot-out');
    if (hardTimer) clearTimeout(hardTimer);
  }

  window.BOOT = {
    /** "可以进界面了" —— core.js 的 revealBoot() 转进来的。 */
    reveal: function () {
      if (finished) { body.classList.remove('booting'); return; }
      requested = true;
      setTip();
      maybe();
    },
    /** "漫画库已经画完了" —— lib-controller.js 的 loadLibrary 结尾。 */
    libReady: function () {
      libDone = true;
      maybe();
    },
    /** "背景图已加载完（或确认无背景图）" —— init.js 取完 /api/bg 后调。 */
    bgReady: function () {
      bgDone = true;
      maybe();
    },
    /** 排障口：控制台里 BOOT.state() 能看到现在卡在等谁。 */
    state: function () {
      return {
        requested: requested, libDone: libDone, bgDone: bgDone, started: started,
        finished: finished, tab: tabName(),
        elapsed: Math.round(now() - t0)
      };
    }
  };

  /* 硬兜底从首帧就挂上：万一 init 因为脚本报错根本没走到 revealBoot，
     4s 后也必须把遮罩翻走，绝不能把人关在加载页里。 */
  hardTimer = setTimeout(function () {
    if (started || finished) return;
    bgDone = true;
    libDone = true;
    requested = true;
    exit();
  }, HARD);
})();
