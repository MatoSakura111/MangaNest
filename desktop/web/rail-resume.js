/* 左栏「继续阅读 / 继续观看」：漫画与动画各自渲染到固定原生容器
   （#railResume / #aniResume），数据源与点击行为不变；海报 3:4 竖版展示进度。
   书名/番名是磁盘目录名，必须转义再拼 HTML —— 用 core.js 那份全局 esc / escAttr。 */
(function () {
  var libBox = document.getElementById('railResume');
  var aniBox = document.getElementById('aniResume');
  var box = libBox;
  if (!libBox && !aniBox) return;

  var MAX = 50;                 // 横向滚动最多展示 50 张竖版海报
  var railSeq = { m: 0, a: 0 };   // 漫画 / 动画请求序号（防乱序）
  var ANI_ITEMS = [];           // 最近一次成功渲染的继续观看列表（供点击/右键按 key 回查）

  /* ---------------- 可折叠标题条：漫画/动画各自独立记忆 ---------------- */
  var COLLAPSE_KEY = 'resumeCollapsed';
  var collapse = { lib: false, anime: false };
  var collapseSeq = 0;      /* 本地切换意图序号：只认最后一次点击 */
  var collapsePending = 0;  /* 自身保存挂起数：期间忽略外部配置回写 */

  function railMeta(target) {
    if (target === aniBox) return { key: 'anime', scrollId: 'aniResumeScroll' };
    return { key: 'lib', scrollId: 'railResumeScroll' };
  }
  function railTitleOf(target) {
    return target === aniBox ? '继续观看' : '继续阅读';
  }
  function syncTitleState(title, label, collapsed) {
    if (!title || typeof title.setAttribute !== 'function') return;
    title.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    title.setAttribute('data-state', collapsed ? 'closed' : 'open');
  }
  function normCollapsed(raw) {
    var o = (raw && typeof raw === 'object') ? raw : {};
    return { lib: o.lib === true, anime: o.anime === true };
  }
  function prefersReduced() {
    try {
      return !!(typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) { return false; }
  }
  function foldBox(el) {
    var cs = null;
    try {
      var gcs = (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function')
        ? window.getComputedStyle
        : (typeof getComputedStyle === 'function' ? getComputedStyle : null);
      if (gcs) cs = gcs(el);
    } catch (e) { }
    var r = (el && typeof el.getBoundingClientRect === 'function') ? el.getBoundingClientRect() : null;
    var h = 0;
    if (r) h = (typeof r.height === 'number') ? r.height : ((Number(r.bottom) || 0) - (Number(r.top) || 0));
    return {
      height: Math.max(0, Math.round(h || 0)),
      pb: (cs && cs.paddingBottom) || '0px'
    };
  }
  function foldApply(el, box) {
    if (!el || !el.style) return;
    el.style.height = box.height + 'px';
    el.style.paddingBottom = box.pb;
  }
  function foldCancel(target) {
    var a = target && target._rrFoldAnim;
    if (!a) return;
    target._rrFoldAnim = null;
    if (a.timer && typeof clearTimeout === 'function') clearTimeout(a.timer);
    if (a.el && typeof a.el.removeEventListener === 'function') a.el.removeEventListener('transitionend', a.end);
  }
  function foldSettle(target) {
    if (!target) return;
    var a = target._rrFoldAnim;
    var sc = (a && a.el) ? a.el
      : ((typeof target.querySelector === 'function') ? target.querySelector('.rrscroll') : null);
    foldCancel(target);
    if (!sc) return;
    if (sc.classList && typeof sc.classList.remove === 'function') sc.classList.remove('rrfold-anim');
    if (sc.style) { sc.style.height = ''; sc.style.paddingBottom = ''; }
  }
  function startFoldAnim(target, sc) {
    var finish = function (e) {
      if (e && (e.target !== sc || e.propertyName !== 'height')) return;
      foldCancel(target);
      if (sc.classList && typeof sc.classList.remove === 'function') sc.classList.remove('rrfold-anim');
      if (sc.style) { sc.style.height = ''; sc.style.paddingBottom = ''; }
    };
    var a = { el: sc, end: finish, timer: 0 };
    if (typeof setTimeout === 'function') {
      a.timer = setTimeout(finish, 320);
      if (a.timer && typeof a.timer.unref === 'function') a.timer.unref();
    }
    target._rrFoldAnim = a;
    if (typeof sc.addEventListener === 'function') sc.addEventListener('transitionend', finish);
  }
  function applyCollapse(target, key, collapsed, animate) {
    collapse[key] = !!collapsed;
    if (!target) return;
    var next = !!collapsed;
    var sc = (typeof target.querySelector === 'function') ? target.querySelector('.rrscroll') : null;
    var title = (typeof target.querySelector === 'function') ? target.querySelector('.rrtitle') : null;
    if (title) syncTitleState(title, railTitleOf(target), next);
    if (!animate || !sc || prefersReduced()) {
      foldSettle(target);
      if (target.classList && typeof target.classList.toggle === 'function') target.classList.toggle('is-collapsed', next);
      return;
    }
    foldSettle(target);
    if (next) {
      var from = foldBox(sc);
      if (target.classList && typeof target.classList.add === 'function') target.classList.add('is-collapsed');
      foldApply(sc, from);
      void sc.offsetHeight;
      if (sc.classList && typeof sc.classList.add === 'function') sc.classList.add('rrfold-anim');
      foldApply(sc, { height: 0, pb: '0px' });
      startFoldAnim(target, sc);
    } else {
      if (target.classList && typeof target.classList.remove === 'function') target.classList.remove('is-collapsed');
      var full = foldBox(sc);
      foldApply(sc, { height: 0, pb: '0px' });
      void sc.offsetHeight;
      if (sc.classList && typeof sc.classList.add === 'function') sc.classList.add('rrfold-anim');
      foldApply(sc, full);
      startFoldAnim(target, sc);
    }
  }
  function applyCollapseFromConfig(raw) {
    var next = normCollapsed(raw);
    if (collapse.lib !== next.lib) applyCollapse(libBox, 'lib', next.lib, false);
    if (collapse.anime !== next.anime) applyCollapse(aniBox, 'anime', next.anime, false);
  }
  function syncCollapseFromConfig(detail) {
    var seq = collapseSeq;
    if (detail && typeof detail === 'object') {
      if (detail[COLLAPSE_KEY] && typeof detail[COLLAPSE_KEY] === 'object') {
        applyCollapseFromConfig(detail[COLLAPSE_KEY]);
        return;
      }
      if (detail.config && typeof detail.config === 'object'
        && detail.config[COLLAPSE_KEY] && typeof detail.config[COLLAPSE_KEY] === 'object') {
        applyCollapseFromConfig(detail.config[COLLAPSE_KEY]);
        return;
      }
    }
    if (window.MHCFG && typeof window.MHCFG.get === 'function') {
      try {
        Promise.resolve(window.MHCFG.get()).then(function (d) {
          if (seq !== collapseSeq) return;
          applyCollapseFromConfig(d && d.config ? d.config[COLLAPSE_KEY] : null);
        }).catch(function () { });
      } catch (e) { }
    }
  }
  function initCollapseConfig() {
    if (!window.MHCFG || typeof window.MHCFG.get !== 'function') return;
    var seq = collapseSeq;
    try {
      Promise.resolve(window.MHCFG.get()).then(function (d) {
        if (seq !== collapseSeq || collapsePending > 0) return;
        applyCollapseFromConfig(d && d.config ? d.config[COLLAPSE_KEY] : null);
      }).catch(function () { });
    } catch (e) { }
  }
  function saveCollapse() {
    var seq = ++collapseSeq;
    if (typeof post !== 'function') return;
    var body = {};
    body[COLLAPSE_KEY] = { lib: !!collapse.lib, anime: !!collapse.anime };
    collapsePending += 1;
    var p;
    try {
      p = post('/api/config', body);
    } catch (e) {
      collapsePending = Math.max(0, collapsePending - 1);
      return;
    }
    if (!p || typeof p.then !== 'function') {
      collapsePending = Math.max(0, collapsePending - 1);
      return;
    }
    p.then(function (res) {
      collapsePending = Math.max(0, collapsePending - 1);
      if (seq !== collapseSeq) return;
      syncCollapseFromConfig(res);
    }, function () {
      collapsePending = Math.max(0, collapsePending - 1);
    });
  }
  function toggleRail(target) {
    if (!target) return;
    var meta = railMeta(target);
    applyCollapse(target, meta.key, !collapse[meta.key], true);
    saveCollapse();
  }

  /* ---------------- 漫画：继续阅读 ---------------- */
  function rrCardHtml(cls, attrs, title, picHtml, pct, bodyHtml) {
    return '<button class="rrcard' + cls + '" type="button"' + attrs
      + ' title="' + title + '">'
      + '<span class="rrpic">' + picHtml
      + '<span class="rrbar"><span style="width:' + pct + '%"></span></span>'
      + '</span>'
      + '<span class="rrbody">' + bodyHtml + '</span></button>';
  }

  function cardOf(it, i) {
    var pct = it.total > 0 ? Math.round(it.page / it.total * 100) : 0;
    if (pct < 1) pct = 1;
    return rrCardHtml('', ' data-id="' + esc(it.id) + '"', esc(it.title),
      coverImgHtml('/api/thumb/' + encodeURIComponent(it.id), {
        cls: 'rrcov skel', width: 300, height: 400, w: libCoverFitWidth(100), alt: '',
        loading: 'lazy', decoding: 'async',
        order: ['class', 'width', 'height', 'src', 'alt', 'loading', 'decoding'],
      }), pct,
      '<b>' + esc(it.title) + '</b>'
      + '<i>' + (it.page || 0) + ' / ' + (it.total || 0) + ' 页</i>');
  }

  /* ---------------- 动画：继续观看 ---------------- */
  /* 卡片稳定标识：只用后端 DTO 的 key（或来源身份），绝不按标题重算合并键。 */
  function aniKeyOf(it) {
    if (!it) return '';
    if (it.key) return String(it.key);
    var pt = it.primaryTarget || (Array.isArray(it.targets) && it.targets[0]) || it;
    if (pt.sourceKind === 'online' || pt.online || it.online) {
      return 'online:' + String(pt.source || '') + ':' + String(pt.sid || pt.name || it.name || '');
    }
    return 'local:' + String(pt.dir || pt.path || it.dir || it.path || it.name || '');
  }

  function findAniByKey(key) {
    if (!key) return null;
    var k = String(key);
    for (var i = 0; i < ANI_ITEMS.length; i++) {
      if (aniKeyOf(ANI_ITEMS[i]) === k) return ANI_ITEMS[i];
    }
    return null;
  }

  function primaryTargetOf(it) {
    if (!it) return null;
    if (it.primaryTarget && typeof it.primaryTarget === 'object') return it.primaryTarget;
    if (Array.isArray(it.targets) && it.targets.length) return it.targets[0];
    return it;
  }

  function targetIsOnline(t) {
    return !!(t && (t.sourceKind === 'online' || t.online === true));
  }

  function srcLabelOf(t) {
    if (!t) return '';
    var kind = targetIsOnline(t) ? '在线' : '本地';
    var lbl = t.label || (Number(t.onlineEp || t.ep) > 0 ? ('第 ' + Number(t.onlineEp || t.ep) + ' 集') : '');
    var extra = t.source ? (' · ' + t.source) : '';
    return kind + (lbl ? (' · ' + lbl) : '') + extra;
  }

  function aniCardOf(it, i) {
    var pt = primaryTargetOf(it);
    var v = pt ? Object.assign({}, it, pt) : it;
    var cnt = Number(v.count) || 0;
    var epNo = Number(v.ep) || 0;
    var pct = cnt > 0 && epNo > 0
      ? Math.round((epNo / cnt) * 100)
      : (Number(v.duration) > 0 && Number(v.pos) > 0
        ? Math.round((Number(v.pos) / Number(v.duration)) * 100)
        : 0);
    if (v.done && cnt > 0 && epNo >= cnt) pct = 100;
    if (pct > 100) pct = 100;
    if (pct < 1) pct = 1;
    var subText = (v.nextUp || v.done)
      ? (v.label || '')
      : (Number(v.pos) > 5 ? ((v.label || '') + ' · ' + window.fmtClock(v.pos)) : (v.label || ''));
    var dispName = it.displayTitle || v.name || it.name || '';
    var tipText = v.done
      ? (dispName + ' · 已看完 ' + (v.label || ''))
      : (dispName + ' · ' + subText);
    var startSec = (v.nextUp || v.done) ? 0 : Math.floor(Number(v.pos) || 0);
    var isOnlinePrimary = targetIsOnline(pt) || (!pt && !!it.online);
    // 合并卡若本地有目录则本地封面优先（最稳，不走远程图床防盗链/熔断）；
    // 纯在线卡用远程 cover，onerror 时自动回退本地 dir 封面并重试，绝不裸破图。
    var hasLocalDir = !isOnlinePrimary && (v.path || v.dir);
    var rw = libCoverFitWidth(100);
    var localCoverUrl = v.dir
      ? ('/api/anime/cover?dir=' + encodeURIComponent(v.dir)
        + (hasLocalDir && v.path ? ('&path=' + encodeURIComponent(v.path)) : '') + '&w=' + rw)
      : '';
    var src = hasLocalDir
      ? localCoverUrl
      : (v.cover
        ? mhAnimeCoverSrc(v.cover, rw)
        : (localCoverUrl || (it.coverUrl || '')));
    var covHtml = src
      ? '<img class="rrcov skel" width="300" height="400" alt="" loading="eager" decoding="async"'
        + ' src="' + escAttr(src) + '"'
        + (v.dir ? ' data-fbdir="' + escAttr(v.dir) + '"' : '')
        + ' onerror="rrCoverError(this)">'
      : '<span class="rrcov"></span>';
    // 精简副文本：只保留「集数标签 · 共N集」，去掉会把「共170集」截成「共1…」的长串和硬 slice。
    var epLabel = v.label || ('第 ' + epNo + ' 集');
    var shortLabel = String(epLabel).replace(/\s+/g, '');
    var timeTail = (!v.nextUp && !v.done && Number(v.pos) > 5)
      ? (' · ' + window.fmtClock(v.pos)) : '';
    var info = it.countLabel || (cnt > 0
      ? (shortLabel + timeTail + ' · 共' + cnt + '集')
      : (shortLabel + timeTail));
    var pinHtml = it.pinned ? '<span class="rr-pin" aria-label="已置顶"></span>' : '';
    return rrCardHtml(' anircard' + (it.pinned ? ' is-pinned' : ''),
      ' data-key="' + escAttr(aniKeyOf(it)) + '"'
      + ' data-path="' + escAttr(v.path || it.path || '') + '"'
      + ' data-start="' + startSec + '"',
      escAttr(tipText), covHtml, pct,
      '<b>' + pinHtml + esc(dispName) + '</b><i>' + esc(info) + '</i>');
  }

  /* 继续观看封面自愈：① 有本地目录先回落本地封面接口；② 带 retry=1（绕过后端负缓存）最多重试 5 次。
     不用 display:none 隐藏，避免永远破图却像空白卡。 */
  function rrCoverErrorImpl(img) {
    if (!img || !img.getAttribute) return;
    var n = parseInt(img.getAttribute('data-rrtry') || '0', 10) || 0;
    var fb = img.getAttribute('data-fbdir') || '';
    var fbUsed = img.getAttribute('data-fbused') || '';
    var localU = fb
      ? '/api/anime/cover?dir=' + encodeURIComponent(fb) + '&w=' + libCoverFitWidth(100)
      : '';
    if (localU && fbUsed !== localU) {
      img.setAttribute('data-fbused', localU);
      img.setAttribute('data-rrtry', String(n));
      img.src = localU + (localU.indexOf('?') >= 0 ? '&' : '?') + 'retry=1';
      return;
    }
    if (n >= 5) return;
    var raw = img.getAttribute('src') || '';
    if (!raw) return;
    raw = raw.replace(/([?&])(?:_r|retry)=[^&]*/g, '').replace(/[?&]$/, '');
    img.setAttribute('data-rrtry', String(n + 1));
    var timerFn = (typeof setTimeout === 'function') ? setTimeout : null;
    var delay = 1500 * (n + 1);
    var fire = function () {
      if (!img.isConnected && typeof document !== 'undefined' && document.documentElement) {
        var ok = document.documentElement.contains ? document.documentElement.contains(img) : true;
        if (!ok) return;
      }
      img.src = raw + (raw.indexOf('?') >= 0 ? '&' : '?') + 'retry=1&_r=' + Date.now();
    };
    if (timerFn) {
      var t = timerFn(fire, delay);
      if (t && typeof t.unref === 'function') t.unref();
    } else {
      fire();
    }
  }
  window.rrCoverError = rrCoverErrorImpl;

  /* ---------------- 横向海报条：滚轮横滑 + 鼠标拖拽 ---------------- */
  var railBound = (typeof WeakSet === 'function') ? new WeakSet() : null;
  var railResizeBound = false;
  var railReportMap = (typeof WeakMap === 'function') ? new WeakMap() : null;
  var railReportList = [];
  var suppressClickUntil = 0;

  function nowMs() {
    return (typeof performance === 'object' && performance && typeof performance.now === 'function')
      ? performance.now() : Date.now();
  }

  function railScrollOf(target) {
    return (target && typeof target.querySelector === 'function')
      ? target.querySelector('.rrscroll') : null;
  }

  function railReportOf(sc) {
    if (!sc) return null;
    if (railReportMap) return railReportMap.get(sc) || null;
    for (var i = 0; i < railReportList.length; i++) {
      if (railReportList[i].sc === sc) return railReportList[i].fn;
    }
    return null;
  }

  /* 模块级单例 resize handler：只遍历当前 DOM 里存活的 .rrscroll，不保活旧节点。 */
  function onRailResize() {
    var boxes = [libBox, aniBox];
    var seen = [];
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i];
      if (!b || typeof b.querySelector !== 'function') continue;
      var sc = b.querySelector('.rrscroll');
      if (!sc || seen.indexOf(sc) >= 0) continue;
      seen.push(sc);
      var fn = railReportOf(sc);
      if (typeof fn === 'function') fn();
    }
  }

  function bindRailScroll(sc) {
    if (!sc || typeof sc.addEventListener !== 'function') return;
    if (railBound) {
      if (railBound.has(sc)) return;
      railBound.add(sc);
    }
    var drag = null;          /* 内容区拖拽 */
    var thumbDrag = null;     /* 底部提示条 thumb/track 拖拽 */
    var animTarget = null;    /* 统一 rAF 目标值缓动 */
    var animRaf = 0;
    var animLastT = 0;
    var xFlashTimer = 0;
    var scrollRaf = 0;
    var HOTGAP = 6;           /* 热区下沿允许超出元素底边的像素 */
    var THUMB_TOL = 24;       /* thumb 左右横向抓取宽容(px) */
    var SNAP_PX = 20;         /* 松手/落点离端点该像素内直接吸附到精确端点 */

    /* 卡片底边几何：优先取第一个 .rrcard 的 rect.bottom；测试桩无子卡时回退 rect.bottom - padBottom */
    function cardsBottomOf(rect) {
      var rb = (Number(rect && rect.bottom) || 0);
      var card = null;
      try { card = (typeof sc.querySelector === 'function') ? sc.querySelector('.rrcard') : null; } catch (err) { card = null; }
      if (card && typeof card.getBoundingClientRect === 'function') {
        var cb = card.getBoundingClientRect();
        var bottom = Number(cb && cb.bottom);
        if (isFinite(bottom)) return bottom;
      }
      var padBottom = 12;
      try {
        if (typeof getComputedStyle === 'function') {
          var cs = getComputedStyle(sc);
          var pb = cs && parseFloat(cs.paddingBottom);
          if (isFinite(pb)) padBottom = pb;
        }
      } catch (err) { }
      return rb - padBottom;
    }
    /* 滑条热区：上界=卡片底边(允许 -1 容差)，下沿到元素底边 +6px；y 低于卡片底边不算热区 */
    function inHotZone(rect, cy) {
      if (!rect) return false;
      var cb = cardsBottomOf(rect);
      return cy >= cb - 1 && cy <= (Number(rect.bottom) || 0) + HOTGAP;
    }

    function flashX(ms) {
      if (!sc.classList || typeof sc.classList.add !== 'function') return;
      sc.classList.add('is-scrolling-x');
      if (xFlashTimer && typeof clearTimeout === 'function') clearTimeout(xFlashTimer);
      if (typeof setTimeout === 'function') {
        xFlashTimer = setTimeout(function () {
          xFlashTimer = 0;
          if (sc.classList && typeof sc.classList.remove === 'function') sc.classList.remove('is-scrolling-x');
        }, ms);
      }
    }

    function reportXProgress() {
      try {
        var sw = Number(sc.scrollWidth) || 0;
        var cw = Number(sc.clientWidth) || 0;
        var max = sw - cw;
        if (!sc.style || typeof sc.style.setProperty !== 'function') return;
        if (max > 4 && sw > 0) {
          /* thumb 宽度保留 2 位小数，避免整数四舍五入造成端点差几像素 */
          var pct = Math.max(18, Math.min(100, cw / sw * 100));
          var leftNow = Number(sc.scrollLeft) || 0;
          var ratio = Math.max(0, Math.min(1, leftNow / max));
          /* 端点吸附：极近两端直接取满，保证滑条真正贴边到尽头/原点 */
          if (leftNow <= 0.5) ratio = 0;
          else if (leftNow >= max - 1) ratio = 1;
          var pos = ratio * 100;
          sc.style.setProperty('--rr-pct', pct.toFixed(2) + '%');
          sc.style.setProperty('--rr-w', pct.toFixed(2) + '%');
          sc.style.setProperty('--rr-track', '100%');
          sc.style.setProperty('--rr-pos', pos.toFixed(2) + '%');
        } else {
          /* 未铺满也保留一整条贯通底轨，视觉与溢出态同源 */
          sc.style.setProperty('--rr-pct', '100%');
          sc.style.setProperty('--rr-w', '100%');
          sc.style.setProperty('--rr-track', '100%');
          sc.style.setProperty('--rr-pos', '0%');
        }
      } catch (err) { }
    }

    function maxScroll() { return Math.max(0, (Number(sc.scrollWidth) || 0) - (Number(sc.clientWidth) || 0)); }
    function clampV(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
    /* 设备像素网格对齐：DPR 非整数时 CSS 整数像素并非整物理像素，滚动写入必须落到 round(v*dpr)/dpr，否则合成器会留下亚像素残影。 */
    function dprNow() { var d = (typeof window !== 'undefined' && window.devicePixelRatio) || 1; return d > 0 ? d : 1; }
    function devAlign(v) { var d = dprNow(); return Math.round(v * d) / d; }
    function writeSL(v) { try { sc.scrollLeft = devAlign(v); } catch (err) { try { sc.scrollLeft = v; } catch (e2) { } } }

    /* 端点吸附：max<=0 归 0；离端点 px 内吸到精确端点，中间值原样保留（不吸附正常中段滚动） */
    function snapEnd(v, max, px) {
      if (!(max > 0)) return 0;
      v = Number(v) || 0;
      if (v <= px) return 0;
      if (v >= max - px) return max;
      return v;
    }

    function cancelAnim() {
      if (animRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(animRaf);
      animRaf = 0;
      animTarget = null;
      animLastT = 0;
    }

    /* 统一 rAF 缓动：k = 1 - exp(-dt/55)，永不越过目标/边界（无过冲无回弹） */
    function animLoop(now) {
      animRaf = 0;
      if (animTarget === null) return;
      if (typeof document !== 'undefined' && document && document.hidden) { animTarget = null; animLastT = 0; return; }
      now = now || nowMs();
      var dt = animLastT ? Math.min(64, now - animLastT) : 16;
      animLastT = now;
      var max = maxScroll();
      animTarget = clampV(animTarget, 0, max);
      var cur = Number(sc.scrollLeft) || 0;
      var diff = animTarget - cur;
      if (Math.abs(diff) <= 1.5) {
        /* 收敛：端点精确强制 0 / max（浏览器会原生 clamp 到真实最大），中间点落设备像素网格，杜绝残留偏差切掉首卡左缘。 */
        var endTarget = (animTarget <= 0.6) ? 0 : ((animTarget >= max - 0.6) ? max : devAlign(animTarget));
        try { sc.scrollLeft = endTarget; } catch (err) { }
        animTarget = null;
        animLastT = 0;
        reportXProgress();
        return;
      }
      var k = 1 - Math.exp(-dt / 55);
      var next = cur + diff * k;
      if ((diff > 0 && next > animTarget) || (diff < 0 && next < animTarget)) next = animTarget;
      /* 写整数像素：避免桌面 Chromium 在合成滚动层里按不同亚像素偏移栅格化文字层/图片层产生残影 */
      writeSL(clampV(next, 0, max));
      reportXProgress();
      animRaf = requestAnimationFrame(animLoop);
    }

    function startAnim(target) {
      animTarget = clampV(Number(target) || 0, 0, maxScroll());
      if (typeof requestAnimationFrame !== 'function') {
        writeSL(animTarget); animTarget = null; reportXProgress(); return;
      }
      if (animRaf) return;
      animLastT = 0;
      animRaf = requestAnimationFrame(animLoop);
    }

    /* 惯性：松手按最近采样速度投一个自然衰减的滑行目标，再交给统一 rAF 平滑收敛 */
    function applyMomentum(d) {
      var s = (d && d.samples) || [];
      var v = 0;
      if (s.length >= 2) {
        var first = s[0];
        var last = s[s.length - 1];
        var dt = last.t - first.t;
        if (!(dt > 0)) dt = 16;
        v = (last.left - first.left) / dt;   /* px/ms */
      }
      /* 低速时 projected 自然≈0；统一 clamp 到 [0,max] 后吸附近端点，再走现有平滑收敛 */
      var projected = v * 140;
      var max = maxScroll();
      var target = clampV((Number(sc.scrollLeft) || 0) + projected, 0, max);
      startAnim(snapEnd(target, max, SNAP_PX));
    }

    function pushSample(d, x) {
      if (!d) return;
      if (!d.samples) d.samples = [];
      d.samples.push({ x: x, t: nowMs(), left: Number(sc.scrollLeft) || 0 });
      if (d.samples.length > 6) d.samples.shift();
    }

    function rectOf() {
      return (typeof sc.getBoundingClientRect === 'function') ? sc.getBoundingClientRect() : null;
    }
    function setHover(on) {
      if (sc.classList && typeof sc.classList.toggle === 'function') sc.classList.toggle('is-rr-hover', !!on);
    }
    function setDragCls(on) {
      if (sc.classList && typeof sc.classList.toggle === 'function') sc.classList.toggle('is-rr-drag', !!on);
    }

    sc.addEventListener('dragstart', function (e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
    });

    sc.addEventListener('wheel', function (e) {
      var dx = Number(e.deltaX) || 0;
      var dy = Number(e.deltaY) || 0;
      /* 触控板原生横滑：取消在途平滑动画（防旧 animTarget 把位置拉回），走默认，仅视觉提示 */
      if (Math.abs(dx) > Math.abs(dy)) {
        cancelAnim();
        if (Math.abs(dx) > 4) flashX(450);
        return;
      }
      if (!(Math.abs(dy) > 0 && Math.abs(dx) < 10)) return;
      var left = Number(sc.scrollLeft) || 0;
      var max = maxScroll();
      var base = (animTarget !== null) ? animTarget : left;
      var raw = Math.abs(dy);
      var step = (raw >= 50) ? 110 : Math.min(110, raw);
      var dir = dy > 0 ? 1 : -1;
      var nextTarget = snapEnd(clampV(base + dir * step, 0, max), max, SNAP_PX);
      /* 边界：继续朝边界外滚不拦截，把竖滚交还页面（不 preventDefault） */
      if (max <= 0) return;
      /* 只有真实 scrollLeft 已到端点且无向该端点的在途追赶，才把滚轮交还页面竖滚；
         目标已到端点但实际尚未追到位时，继续 preventDefault 并平滑追赶至精确 0 / max，绝不半路丢给原生。 */
      var atRight = left >= max - 1.5;
      var atLeft = left <= 1.0;
      var chasingRight = animTarget !== null && animTarget >= max - 1.5;
      var chasingLeft = animTarget !== null && animTarget <= 1.0;
      if (dir > 0 && atRight && (animTarget === null || chasingRight)) return;
      if (dir < 0 && atLeft && (animTarget === null || chasingLeft)) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      flashX(450);
      startAnim(nextTarget);
    }, { passive: false });

    function capPtr(id, on) {
      if (typeof sc.setPointerCapture !== 'function') return false;
      try {
        if (on) sc.setPointerCapture(id);
        else if (typeof sc.releasePointerCapture === 'function') sc.releasePointerCapture(id);
        return !!on;
      } catch (err) { return false; }
    }

    function writePos(v) { writeSL(v); reportXProgress(); }

    function makeDrag(e, left, extra) {
      var x = Number(e.clientX) || 0;
      return Object.assign({
        id: e.pointerId, startX: x, startLeft: left, moved: false, captured: false,
        samples: [{ x: x, t: nowMs(), left: left }]
      }, extra || {});
    }

    function startTrackPointer(e, rect) {
      var trackW = Number(sc.clientWidth) || Number(rect && rect.width) || 0;
      var max = maxScroll();
      var sw = Number(sc.scrollWidth) || 0;
      var frac = (sw > 4 && trackW > 0) ? Math.max(0.18, Math.min(1, trackW / sw)) : 1;
      var thumbW = frac * trackW;
      var range = trackW - thumbW;
      var left = Number(sc.scrollLeft) || 0;
      var ratio = max > 0 ? clampV(left / max, 0, 1) : 0;
      var thumbLeft = ratio * range;
      var localX = (Number(e.clientX) || 0) - (Number(rect && rect.left) || 0);
      /* 左右各 THUMB_TOL px 宽容：落在 thumb 附近即抓 thumb，超过则按 track 平滑跳转 */
      var onThumb = range <= 0 ? true : (localX >= thumbLeft - THUMB_TOL && localX <= thumbLeft + thumbW + THUMB_TOL);
      thumbDrag = makeDrag(e, left, {
        mode: onThumb ? 'thumb' : 'track',
        trackW: trackW, thumbW: thumbW, range: range, max: max
      });
      /* thumb 命中立即 capture（不走内容区 6px 阈值延迟路径） */
      thumbDrag.captured = capPtr(e.pointerId, true);
      setDragCls(true);
      setHover(false);
      if (!onThumb && range > 0) {
        /* 点在 track 空白：左右端留白区精确贴边，其余按比例并吸附近端点（之后可继续拖动跟手） */
        if (localX <= THUMB_TOL) {
          startAnim(0);
        } else if (localX >= trackW - THUMB_TOL) {
          startAnim(max);
        } else {
          var clickRatio = trackW > 0 ? clampV(localX / trackW, 0, 1) : 0;
          startAnim(snapEnd(clickRatio * max, max, 8));
        }
      }
    }

    function moveThumb(e) {
      var cx = Number(e.clientX) || 0;
      if (thumbDrag.mode === 'track' && !thumbDrag.moved) {
        /* 从空白处开始拖动：以当前落位为锚继续跟手 */
        thumbDrag.moved = true;
        thumbDrag.startLeft = Number(sc.scrollLeft) || 0;
        thumbDrag.startX = cx;
        cancelAnim();
      }
      if (thumbDrag.mode === 'thumb') thumbDrag.moved = true;
      if (thumbDrag.range > 0) {
        var dx = cx - thumbDrag.startX;
        writePos(clampV(thumbDrag.startLeft + dx / thumbDrag.range * thumbDrag.max, 0, thumbDrag.max));
      }
      pushSample(thumbDrag, cx);
      if (typeof e.preventDefault === 'function') e.preventDefault();
    }

    function endThumb(e) {
      if (!thumbDrag || (e && thumbDrag.id !== e.pointerId)) return;
      var d = thumbDrag;
      thumbDrag = null;
      if (d.captured) capPtr(d.id, false);
      setDragCls(false);
      suppressClickUntil = nowMs() + 120;
      if (d.moved) applyMomentum(d);
      reportXProgress();
    }

    function moveContent(e) {
      var dx = (Number(e.clientX) || 0) - drag.startX;
      var adx = Math.abs(dx);
      if (adx > drag.maxDx) drag.maxDx = adx;
      if (!drag.moved) {
        if (adx <= 6) return;
        drag.moved = true;
        drag.captured = capPtr(e.pointerId, true);
        if (sc.style) {
          sc.style.cursor = 'grabbing';
          sc.style.userSelect = 'none';
          sc.style.webkitUserSelect = 'none';
        }
      }
      writePos(drag.startLeft - dx);
      pushSample(drag, Number(e.clientX) || 0);
      if (typeof e.preventDefault === 'function') e.preventDefault();
    }

    sc.addEventListener('pointerdown', function (e) {
      if (!e || e.button !== 0) return;
      cancelAnim();
      var rect = rectOf();
      var cy = Number(e.clientY) || 0;
      /* 底部提示条热区：按下进入 thumb/track 交互，阻止卡片拖拽与 click */
      if (rect && inHotZone(rect, cy)) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        suppressClickUntil = nowMs() + 120;
        startTrackPointer(e, rect);
        return;
      }
      var tgt = e.target;
      var card = tgt && tgt.closest ? tgt.closest('.rrcard') : null;
      if (card && sc.style) {
        sc.style.userSelect = 'none';
        sc.style.webkitUserSelect = 'none';
      }
      drag = makeDrag(e, Number(sc.scrollLeft) || 0, { downAt: nowMs(), maxDx: 0 });
    });

    sc.addEventListener('pointermove', function (e) {
      if (!e) return;
      if (thumbDrag && thumbDrag.id === e.pointerId) { moveThumb(e); return; }
      if (drag && drag.id === e.pointerId) { moveContent(e); return; }
      /* 悬停反馈：底部热区显示可拖光标并略微加粗 */
      var rect = rectOf();
      var cy = Number(e.clientY) || 0;
      setHover(inHotZone(rect, cy));
    });

    function endDrag(e) {
      if (!drag || (e && drag.id !== e.pointerId)) return;
      var d = drag;
      drag = null;
      if (d.captured) capPtr(d.id, false);
      if (sc.style) {
        sc.style.cursor = '';
        sc.style.userSelect = '';
        sc.style.webkitUserSelect = '';
      }
      if (d.moved || (nowMs() - d.downAt >= 450 && d.maxDx > 3)) {
        suppressClickUntil = nowMs() + 120;
      }
      if (d.moved) applyMomentum(d);
      reportXProgress();
    }
    sc.addEventListener('pointerup', function (e) { endThumb(e); endDrag(e); });
    sc.addEventListener('pointercancel', function (e) { endThumb(e); endDrag(e); });
    sc.addEventListener('lostpointercapture', function (e) {
      var pid = e && e.pointerId;
      if (thumbDrag && thumbDrag.id === pid) endThumb(e);
      if (drag && drag.id === pid) endDrag(e);
      /* id 早退导致状态残留时统一清掉拖拽类 */
      if (!thumbDrag && !drag) setDragCls(false);
    });
    sc.addEventListener('pointerleave', function () { setHover(false); });
    sc.addEventListener('scroll', function () {
      /* 单帧 rAF 合并滚动事件；无 rAF 环境退回同步刷新 */
      if (typeof requestAnimationFrame === 'function') {
        if (!scrollRaf) {
          scrollRaf = requestAnimationFrame(function () {
            scrollRaf = 0;
            reportXProgress();
          });
        }
      } else {
        reportXProgress();
      }
      /* 仅在尚未处于激活态时闪一次，避免每次 scroll 重置 380ms timer */
      if (!sc.classList || typeof sc.classList.contains !== 'function' || !sc.classList.contains('is-scrolling-x')) {
        flashX(380);
      }
    }, { passive: true });

    function cleanupRailScroll() {
      cancelAnim();
      if (scrollRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
      if (xFlashTimer && typeof clearTimeout === 'function') clearTimeout(xFlashTimer);
      xFlashTimer = 0;
      setHover(false);
      setDragCls(false);
    }
    sc.__rrCleanup = cleanupRailScroll;

    reportXProgress();
    if (railReportMap) railReportMap.set(sc, reportXProgress);
    else railReportList.push({ sc: sc, fn: reportXProgress });
    if (!railResizeBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      railResizeBound = true;
      window.addEventListener('resize', onRailResize, { passive: true });
    }
  }

  function onGuardClick(ev) {
    if (suppressClickUntil && nowMs() < suppressClickUntil) {
      suppressClickUntil = 0;
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
    }
  }

  function paint(target, title, cards) {
    if (!target) return;
    var sig = title + '\u0001' + cards.join('\u0001');
    if (!cards.length) {
      if (target.__rrSig === '' && target.hidden) return;
      foldSettle(target);
      target.__rrSig = '';
      target.hidden = true; target.innerHTML = ''; return;
    }
    /* 切页会重拉 resume；内容未变时绝重写 innerHTML，避免重建节点/图片引发页面抖动。 */
    if (target.__rrSig === sig && !target.hidden) return;
    target.__rrSig = sig;
    /* 重绘前先取消旧 .rrscroll 上仍在跑的 rAF/定时器，防泄漏 */
    var prevSc = (typeof target.querySelector === 'function') ? target.querySelector('.rrscroll') : null;
    if (prevSc && typeof prevSc.__rrCleanup === 'function') { try { prevSc.__rrCleanup(); } catch (err) { } }
    foldSettle(target);
    var meta = railMeta(target);
    var collapsed = !!collapse[meta.key];
    target.innerHTML = '<button type="button" class="rrtitle" aria-expanded="' + (collapsed ? 'false' : 'true')
      + '" aria-controls="' + meta.scrollId + '" data-state="' + (collapsed ? 'closed' : 'open')
      + '"><span class="rrtitle-t">' + esc(title)
      + '</span><span class="rrchev" aria-hidden="true"><svg viewBox="0 0 16 16" aria-hidden="true">'
      + '<path d="M4 6.5 8 10.5 12 6.5"/></svg></span></button>'
      + '<div class="rrscroll" id="' + meta.scrollId + '">' + cards.join('') + '</div>';
    target.hidden = false;
    if (target.classList && typeof target.classList.toggle === 'function') target.classList.toggle('is-collapsed', collapsed);
    bindRailScroll(railScrollOf(target));
    // 渲染后巡检一次：凡已 complete 但 naturalWidth===0 的坏图立即触发一次自愈重拉（不依赖用户手动刷新）。
    if (typeof target.querySelectorAll === 'function') {
      var imgs = target.querySelectorAll('img.rrcov');
      for (var i = 0; i < imgs.length; i++) {
        var im = imgs[i];
        if (im && im.complete && !im.naturalWidth && typeof rrCoverErrorImpl === 'function') {
          rrCoverErrorImpl(im);
        }
      }
    }
  }

  /* ---------------- FE-20：失败保留旧卡片，只加非阻塞错误横条 ---------------- */
  function clearRailError(target) {
    if (!target || typeof target.querySelector !== 'function') return;
    var el = target.querySelector('.rrerr');
    if (!el) return;
    if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el);
    else if (typeof el.remove === 'function') el.remove();
  }

  function showRailError(target, err) {
    if (!target) return;
    var msg = (err && err.message) ? err.message : String(err || '未知错误');
    var el = (typeof target.querySelector === 'function') ? target.querySelector('.rrerr') : null;
    if (!el && typeof document.createElement === 'function') {
      el = window.DedupD1.el('div', 'rrerr');
      el.innerHTML = '<span class="rrerr-msg"></span>'
        + '<button type="button" class="ghost small" data-rrretry="1">重试</button>';
      if (typeof target.appendChild === 'function') target.appendChild(el);
    }
    if (!el) return;
    var span = (typeof el.querySelector === 'function') ? el.querySelector('.rrerr-msg') : null;
    if (span) span.textContent = '加载失败：' + msg;
    target.hidden = false;
  }

  /* 把 DTO target 还原成播放/续播使用的条目（各源独立，不跨源换算集号）。 */
  function playItemFor(card, target) {
    var t = target || primaryTargetOf(card) || card;
    var out = Object.assign({}, card, t);
    out.name = card.displayTitle || card.name || t.name || '';
    out.cover = t.cover || card.cover || '';
    var isOnline = targetIsOnline(t);
    out.online = isOnline;
    out.sourceKind = isOnline ? 'online' : 'local';
    if (isOnline) {
      var onlineEp = Number(t.onlineEp != null ? t.onlineEp : (t.ep != null ? t.ep : card.onlineEp)) || 0;
      out.ep = onlineEp;
      out.onlineEp = onlineEp;
    } else if (t.ep != null) {
      out.ep = Number(t.ep) || 0;
    }
    return out;
  }

  function playResumeItem(item, startOverride, target) {
    if (!item) return;
    var playItem = playItemFor(item, target);
    var path = playItem.path || '';
    var start = (typeof startOverride === 'number')
      ? Math.max(0, Math.floor(startOverride))
      : ((playItem.nextUp || playItem.done) ? 0 : Math.floor(Number(playItem.pos) || 0));
    if (playItem.online || !path) {
      if (window.MHANIME && typeof MHANIME.resumeOnline === 'function') {
        MHANIME.resumeOnline(playItem, { start: start, ep: playItem.ep });
      }
      return;
    }
    var hasEmbedded = !!(window.MHPLAYER && window.manganest && window.manganest.api);
    if (window.MH_WEB && !hasEmbedded) {
      post('/api/anime/open', { path: path, start: start }).then(function (r) {
        if (!r || !r.ok || !r.url) return;
        window.open(r.url, '_blank');
        reload();
      }).catch(function (e) {
        if (window.toast) toast('打开失败：' + ((e && e.message) || e), 3200);
      });
      return;
    }
    var dock = window.MHPLAYER;
    syncResumeLocalQueue(dock, playItem, path);
    (dock ? dock.ensure() : Promise.resolve())
      .then(function () { return post('/api/anime/open', { path: path, start: start }); })
      .then(function (r) {
        if (!r || !r.ok) return;
        reload();
      }).catch(function (e) {
        if (window.toast) toast('打开失败：' + ((e && e.message) || e), 3200);
      });
  }

  /* 本地直开（独立播放器）也要按当前番剧真实剧集建立队列；数据不足则清空旧队列，
     绝不沿用上一部番的闭包。meta 随队列记录番剧标识，供播放器会话守卫校验。 */
  function resumeEpNo(ep, idx) {
    var n = Number(ep && (ep.ep || ep.no || ep.e));
    return (isFinite(n) && n > 0) ? n : (idx + 1);
  }

  function syncResumeLocalQueue(dock, playItem, path) {
    if (!dock || typeof dock.setQueue !== 'function') return;
    var ser = null;
    try {
      if (window.MHANIME && typeof MHANIME.findSeries === 'function') ser = MHANIME.findSeries(playItem);
    } catch (e) { }
    var eps = (ser && Array.isArray(ser.eps) && ser.eps.length) ? ser.eps
      : (Array.isArray(playItem.eps) ? playItem.eps : []);
    var all = eps.filter(function (ep) { return ep && ep.path; });
    var meta = {
      series: (ser && (ser.key || ser.dir || ser.name)) || playItem.key || playItem.dir || path,
      title: (ser && ser.name) || playItem.name || '',
      dir: (ser && ser.dir) || playItem.dir || ''
    };
    if (all.length < 2) {
      dock.setQueue([], 0, null, meta);
      return;
    }
    var seenMap = (ser && ser.seen && typeof ser.seen === 'object') ? ser.seen : {};
    var idx = 0;
    var items = all.map(function (ep, i) {
      if (ep.path === path) idx = i;
      var n = resumeEpNo(ep, i);
      return {
        label: '第 ' + n + ' 集',
        full: String(ep.name || ''),
        path: ep.path,
        seen: !!seenMap[ep.path]
      };
    });
    dock.setQueue(items, idx, function (i) {
      var it = items[i];
      if (!it || !it.path) return;
      if (dock.isOpen && !dock.isOpen()) return;
      post('/api/anime/open', { path: it.path, start: 0 }).then(function (r) {
        if (!r || !r.ok) return;
        if (dock.kickTick) dock.kickTick();
        reload();
      }).catch(function (e) {
        if (window.toast) toast('打开失败：' + ((e && e.message) || e), 3200);
      });
    }, meta);
  }

  /* ---------------- FE-12：管理操作串行队列 + 最新序号才广播 ---------------- */
  var manageSeq = 0;
  var manageBusy = 0;
  var manageChain = Promise.resolve();

  function setManageBusy(on) {
    if (!rrCtx || typeof rrCtx.querySelectorAll !== 'function') return;
    var btns = rrCtx.querySelectorAll('button[data-rract]');
    Array.prototype.forEach.call(btns, function (b) { b.disabled = !!on; });
  }

  function manageProgress(item, payload, okMsg) {
    if (!item) return Promise.resolve(null);
    var seq = ++manageSeq;
    var pt = primaryTargetOf(item) || item;
    var body = Object.assign({
      key: item.key || '',
      name: item.name || pt.name || '',
      dir: item.dir || pt.dir || '',
      bgmSid: Number(item.bgmSid || pt.bgmSid) || 0,
      count: Number(item.count != null ? item.count : pt.count) || 0,
      cover: item.cover || pt.cover || '',
      sid: item.sid || pt.sid || '',
      source: item.source || pt.source || '',
      year: item.year || pt.year || '',
      subject: item.subject || pt.subject || '',
      kind: item.kind || pt.kind || '',
      status: item.status || pt.status || '',
      desc: item.desc || pt.desc || ''
    }, payload || {});
    var run = function () {
      return post('/api/anime/progress/manage', body).then(function (r) {
        if (!r || r.ok === false) {
          if (window.toast) toast('操作失败：' + ((r && r.error) || '未知原因'), 3600);
          return r;
        }
        /* 过期响应静默丢弃：不触发 reload / 广播 / 撤销栈 */
        if (seq !== manageSeq) return r;
        if (body.action === 'hide' && window.MHUNDO) {
          MHUNDO.push({
            label: '已从继续观看移出《' + (item.name || '') + '》',
            group: 'resume-hide',
            mergeLabel: function (c) { return '已从继续观看移出 ' + c + ' 部'; },
            undo: function () { return manageProgress(item, { action: 'unhide' }, '已恢复到继续观看'); }
          });
        } else if (body.action === 'pin' && window.MHUNDO) {
          MHUNDO.push({
            label: r.pinned ? ('已置顶《' + (item.name || '') + '》') : ('已取消置顶《' + (item.name || '') + '》'),
            undo: function () { return manageProgress(item, { action: 'pin' }, ''); }
          });
        } else if (okMsg && window.toast) {
          toast(okMsg, 2600);
        }
        reload();
        try { window.dispatchEvent(new CustomEvent('mh:anime-progress', { detail: Object.assign({}, body, r) })); } catch (e) { }
        if (window.MHANIME && typeof MHANIME.reload === 'function') MHANIME.reload();
        return r;
      }).catch(function (e) {
        if (window.toast) toast('操作失败：' + ((e && e.message) || e), 3600);
        return null;
      });
    };
    manageBusy += 1;
    setManageBusy(true);
    var p = manageChain.then(run, run);
    var done = function () {
      manageBusy = Math.max(0, manageBusy - 1);
      setManageBusy(manageBusy > 0);
      return null;
    };
    manageChain = p.then(done, done);
    return p;
  }

  function copyTitle(text) {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          if (window.toast) toast('已复制番名：' + text, 2200);
        }, function () {
          if (window.toast) toast('复制失败', 2200);
        });
        return;
      }
    } catch (e) { }
    if (window.toast) toast('复制失败', 2200);
  }

  /* ---------------- 自定义已看到第几集弹层 ---------------- */
  function openSetEpModal(item) {
    if (!item) return;
    var old = document.getElementById('rrEpModal');
    if (old && old.parentNode) old.parentNode.removeChild(old);

    var localSer = (window.MHANIME && typeof MHANIME.findSeries === 'function')
      ? MHANIME.findSeries(item) : null;
    var epsArr = (localSer && Array.isArray(localSer.eps) && localSer.eps.length)
      ? localSer.eps : null;
    var total = Math.max(
      Number(item.count) || 0,
      epsArr ? epsArr.length : 0,
      Number(item.ep) || 0
    );
    var curEp = Number(item.ep) || 1;
    var defEp = item.nextUp ? Math.max(1, curEp - 1) : curEp;
    var defDone = !!(item.nextUp || item.done);

    var chipCount = total > 0 ? Math.min(total, 120) : 0;
    var chipsHtml = '';
    if (chipCount > 0) {
      var list = [];
      for (var n = 1; n <= chipCount; n += 1) {
        var lbl = (epsArr && epsArr[n - 1] && epsArr[n - 1].e)
          ? Number(epsArr[n - 1].e) : n;
        list.push('<button class="rrep-chip' + (lbl === defEp ? ' on' : '') + '" type="button" data-epv="' + lbl + '">' + lbl + '</button>');
      }
      chipsHtml = '<div class="rrep-grid">' + list.join('') + '</div>';
    }

    var shell = MHUI.modalShell({
      /* modalShell 拼出外层 class 'modal rrepmodal'、内层 'modalbox rrepbox'（07-flows.css 契约类名） */
      className: 'rrepmodal',
      boxClass: 'rrepbox',
      html: '<div class="mhead"><b>自定义观看进度 · ' + esc(item.name || '') + '</b>'
        + '<button class="iconbtn mclose" type="button" data-rrep="close" title="关闭（Esc）" aria-label="关闭">'
        + (window.ICON && typeof window.ICON.svg === 'function' ? window.ICON.svg('close', 16) : '') + '</button>'
        + '</div><div class="mbody">'
        + '<div class="rrep-row">'
        + '<label for="rrEpInput">已看到第</label>'
        + '<input id="rrEpInput" class="rrep-in" type="number" min="0" max="9999" value="' + defEp + '">'
        + '<span>集' + (total > 0 ? (' / 共 ' + total + ' 集') : '') + '（填 0 重置）</span>'
        + '</div>'
        + '<label class="rrep-chk"><sl-switch id="rrEpDone"' + (defDone ? ' checked' : '') + '></sl-switch>'
        + '<span>该集已看完（继续观看自动推进到下一集）</span></label>'
        + chipsHtml
        + '<div class="rrep-acts">'
        + (total > 0 ? '<button class="ghost small" type="button" data-rrep="all">全部已看</button>' : '')
        + '<span class="rrep-sp"></span>'
        + '<button class="ghost small" type="button" data-rrep="close">取消</button>'
        + '<button class="primary small" type="button" data-rrep="save">保存进度</button>'
        + '</div></div>'
    });
    var wrap = shell.wrap;
    wrap.id = 'rrEpModal';

    var inp = wrap.querySelector('#rrEpInput');
    var chk = wrap.querySelector('#rrEpDone');
    var close = shell.close;
    wrap.addEventListener('click', function (ev) {
      if (ev.target === wrap) { close(); return; }
      var chip = ev.target.closest && ev.target.closest('[data-epv]');
      if (chip) {
        var v = Number(chip.getAttribute('data-epv')) || 1;
        if (inp) inp.value = String(v);
        Array.prototype.forEach.call(wrap.querySelectorAll('.rrep-chip'), function (c) {
          c.classList.toggle('on', c === chip);
        });
        return;
      }
      var act = ev.target.closest && ev.target.closest('[data-rrep]');
      if (!act) return;
      var k = act.getAttribute('data-rrep');
      if (k === 'close') { close(); return; }
      if (k === 'all') {
        close();
        manageProgress(item, { action: 'mark_all' }, '已将「' + item.name + '」标为全部已看');
        return;
      }
      if (k === 'save') {
        var epVal = Math.max(0, Math.floor(Number(inp && inp.value) || 0));
        var isDone = !!(chk && chk.checked);
        close();
        if (epVal === 0) {
          manageProgress(item, { action: 'reset' }, '已重置「' + item.name + '」的观看进度');
        } else {
          manageProgress(item, { action: 'set_ep', ep: epVal, done: isDone },
            '已更新进度：' + item.name + ' · 第 ' + epVal + ' 集' + (isDone ? '（已看完）' : ''));
        }
      }
    });
    if (inp) {
      inp.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          var saveB = wrap.querySelector('[data-rrep="save"]');
          if (saveB) saveB.click();
        }
      });
      setTimeout(function () { try { inp.focus(); inp.select(); } catch (e) { } }, 20);
    }
  }

  /* ---------------- 继续观看右键菜单（复用主界面 .ctxmenu 规范） ---------------- */
  var rrCtx = null;
  var rrCtxItem = null;
  var rrCtxEscPop = null;

  function hideRrCtx() {
    if (rrCtxEscPop) { rrCtxEscPop(); rrCtxEscPop = null; }
    if (rrCtx) {
      if (window.MHMOTION) MHMOTION.hideMenu(rrCtx);
      else rrCtx.classList.remove('show');
    }
    rrCtxItem = null;
  }

  function ensureRrCtx() {
    if (rrCtx) return rrCtx;
    rrCtx = window.DedupD1.el('div', 'ctxmenu');
    rrCtx.id = 'rrCtx';
    document.body.appendChild(rrCtx);
    rrCtx.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('button[data-rract]') : null;
      if (!b || b.disabled) return;
      var act = b.getAttribute('data-rract');
      var it = rrCtxItem;
      hideRrCtx();
      if (!it) return;

      var actions = {
        play: function () { playResumeItem(it); },
        restart_ep: function () { playResumeItem(it, 0); },
        detail: function () { if (window.MHANIME && typeof MHANIME.openSeries === 'function') MHANIME.openSeries(it); },
        mark_done: function () {
          var epNo = Number(it.ep) || 1;
          manageProgress(it, { action: 'set_ep', ep: epNo, done: true },
            '已标记「' + (it.label || ('第 ' + epNo + ' 集')) + '」看完');
        },
        set_ep: function () { openSetEpModal(it); },
        mark_all: function () { manageProgress(it, { action: 'mark_all' }, '已将「' + it.name + '」标为全部已看'); },
        pin: function () { manageProgress(it, { action: 'pin' }, it.pinned ? '已取消置顶' : '已置顶到继续观看最前'); },
        fill: function () { if (window.MHANIME && typeof MHANIME.checkAndFill === 'function') MHANIME.checkAndFill(it); },
        reveal: function () {
          if (window.MHANIME && typeof MHANIME.revealDir === 'function') MHANIME.revealDir(it.dir, it.online);
          else post('/api/reveal', { path: it.dir, ensure: !!it.online }).catch(function (e) {
            if (window.toast) toast('打开目录失败：' + ((e && e.message) || e), 3200);
          });
        },
        bgm: function () { if (window.MHANIME && typeof MHANIME.openBangumi === 'function') MHANIME.openBangumi(it); },
        copy: function () { copyTitle(it.name || ''); },
        hide: function () { manageProgress(it, { action: 'hide' }, '已从继续观看移出（再次播放时自动恢复）'); },
        reset: function () {
          var doReset = function () {
            manageProgress(it, { action: 'reset' }, '已重置「' + it.name + '」的全部观看进度');
          };
          /* appConfirm 内部会 htmlEsc（fmtMsg），这里传原文，避免番名里的 & / < 被二次转义。 */
          if (typeof appConfirm === 'function') {
            appConfirm('确定重置「' + (it.name || '') + '」的全部观看进度？').then(function (ok) {
              if (ok) doReset();
            });
          } else {
            doReset();
          }
        }
      };
      if (act.indexOf('src:') === 0) {
        var ti = Number(act.slice(4));
        var targets = Array.isArray(it.targets) ? it.targets : [];
        if (targets[ti]) playResumeItem(it, undefined, targets[ti]);
        return;
      }
      if (actions[act]) actions[act]();
    });
    return rrCtx;
  }

  function showRrCtx(x, y, item, ctxId) {
    var m = ensureRrCtx();
    if (!item) return;
    var ico = function (n) { return window.ICON ? ICON.svg(n, 15) : ''; };
    var hasLocalDir = !!(item.dir && !item.online);
    var targets = Array.isArray(item.targets) ? item.targets : [];
    var rows = [
      { id: 'play', icon: 'play', label: item.nextUp ? ('播放 ' + (item.label || '下一集')) : '继续播放' }
    ];
    if (targets.length > 1) {
      targets.forEach(function (t, ti) {
        rows.push({ id: 'src:' + ti, icon: 'play', label: '来源：' + srcLabelOf(t) });
      });
      rows.push({ sep: true });
    }
    if (!item.nextUp && !item.done && Number(item.pos) > 5) {
      rows.push({ id: 'restart_ep', icon: 'refresh', label: '从本集开头播放' });
    }
    rows.push({ id: 'detail', icon: 'eye', label: '打开详情页' });
    rows.push({ sep: true });
    if (!item.done) {
      rows.push({ id: 'mark_done', icon: 'check', label: '标记当前集已看完' });
    }
    rows.push({ id: 'set_ep', icon: 'edit', label: '自定义已看到第几集…' });
    if (Number(item.count) > 0 && !(item.done && Number(item.ep) >= Number(item.count))) {
      rows.push({ id: 'mark_all', icon: 'check', label: '标为全部已看完' });
    }
    rows.push({ sep: true });
    rows.push({ id: 'pin', icon: 'pin', label: item.pinned ? '取消置顶' : '置顶此番' });
    if (hasLocalDir && !window.MHWEB) {
      rows.push({ id: 'fill', icon: 'download', label: '检查并补缺集' });
      rows.push({ id: 'reveal', icon: 'folder', label: '打开所在文件夹' });
    }
    rows.push({ id: 'bgm', icon: 'link', label: '去 Bangumi 查看' });
    rows.push({ id: 'copy', icon: 'copy', label: '复制番剧名' });
    rows.push({ sep: true });
    rows.push({ id: 'hide', icon: 'close', label: '移出继续观看' });
    rows.push({ id: 'reset', icon: 'trash', label: '重置全部进度', danger: true });

    var openMenu = function () {
      rrCtxItem = item;
      m.innerHTML = rows.map(function (r) {
        if (r.sep) return '<div class="sep"></div>';
        return '<button data-rract="' + r.id + '" type="button"'
          + (r.danger ? ' class="danger"' : '') + '>'
          + ico(r.icon) + '<span>' + esc(r.label) + '</span></button>';
      }).join('');

      m.style.left = '0px';
      m.style.top = '0px';
      if (window.MHMOTION) MHMOTION.showMenu(m);
      else m.classList.add('show');
      var w = m.offsetWidth || 210, h = m.offsetHeight || 320;
      var left = Math.min(x, window.innerWidth - w - 8);
      var top = Math.min(y, window.innerHeight - h - 8);
      m.style.left = Math.max(6, left) + 'px';
      m.style.top = Math.max(6, top) + 'px';
      m.__menuAnchor = { x: x, y: y };
      if (rrCtxEscPop) { rrCtxEscPop(); rrCtxEscPop = null; }
      if (typeof escPush === 'function') rrCtxEscPop = escPush(hideRrCtx, { modal: true });
    };
    var key = 'rr:' + String(ctxId || item.key || item.dir || item.name || '');
    if (window.MHMOTION && window.MHMOTION.menuRequest) {
      window.MHMOTION.menuRequest(m, key, openMenu, function () { hideRrCtx(); });
    } else {
      openMenu();
    }
  }

  window.addEventListener('click', function (ev) {
    if (!rrCtx || !rrCtx.classList.contains('show')) return;
    if (rrCtx.contains(ev.target)) return;
    hideRrCtx();
    ev.stopPropagation();
    ev.preventDefault();
  }, true);

  function aniItemOfCardEl(b) {
    if (!b) return null;
    var k = b.getAttribute ? b.getAttribute('data-key') : '';
    return findAniByKey(k);
  }

  function onCtx(ev) {
    /* 漫画条目复用原生书库右键菜单（LIB.byId + showLibCtx / #ctxMenu），不走动画 #rrCtx */
    var mb = ev.target && ev.target.closest ? ev.target.closest('.rrcard[data-id]') : null;
    if (mb) {
      var mid = mb.getAttribute('data-id');
      var lib = (typeof LIB !== 'undefined' && LIB) || window.LIB;
      var book = (mid && lib && typeof lib.byId === 'function') ? lib.byId(mid) : null;
      var showCtx = (typeof showLibCtx === 'function') ? showLibCtx : window.showLibCtx;
      if (book && typeof showCtx === 'function') {
        ev.preventDefault();
        ev.stopPropagation();
        showCtx(ev.clientX, ev.clientY, book);
      }
      return;
    }
    var b = ev.target && ev.target.closest ? ev.target.closest('.anircard') : null;
    if (!b) return;
    var item = aniItemOfCardEl(b);
    if (!item) return;
    ev.preventDefault();
    ev.stopPropagation();
    /* 快照 item 交给菜单；列表重载不会让菜单回查新数组 */
    showRrCtx(ev.clientX, ev.clientY, item, 'key:' + aniKeyOf(item));
  }

  function onClick(ev) {
    var ttl = ev.target && ev.target.closest ? ev.target.closest('.rrtitle') : null;
    if (ttl) {
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      var host = null;
      if (libBox && libBox.contains && libBox.contains(ttl)) host = libBox;
      else if (aniBox && aniBox.contains && aniBox.contains(ttl)) host = aniBox;
      if (host) toggleRail(host);
      return;
    }
    var retry = ev.target && ev.target.closest ? ev.target.closest('[data-rrretry]') : null;
    if (retry) { ev.preventDefault(); reload(); return; }
    var b = ev.target && ev.target.closest ? ev.target.closest('.rrcard') : null;
    if (!b) return;
    if (b.classList.contains('anircard')) {
      var item = aniItemOfCardEl(b);
      if (item) playResumeItem(item);
      return;
    }
    var id = b.getAttribute('data-id');
    if (id && typeof readerOpen === 'function') readerOpen(id);
  }

  if (libBox) {
    libBox.addEventListener('contextmenu', onCtx);
    libBox.addEventListener('click', onGuardClick, true);
    libBox.addEventListener('click', onClick);
  }
  if (aniBox) {
    aniBox.addEventListener('contextmenu', onCtx);
    aniBox.addEventListener('click', onGuardClick, true);
    aniBox.addEventListener('click', onClick);
  }

  function loadRail(box, url, seqKey, onItems) {
    if (!box) return;
    var seq = ++railSeq[seqKey];
    var p;
    try { p = api(url); }
    catch (e) { if (seq === railSeq[seqKey]) showRailError(box, e); return; }
    Promise.resolve(p).then(function (d) {
      if (seq !== railSeq[seqKey]) return;
      var items = (d && d.items) || [];
      clearRailError(box);
      onItems(items.slice(0, MAX));
    }).catch(function (e) {
      if (seq !== railSeq[seqKey]) return;
      /* 失败不清空已显示卡片：保留旧 DOM，仅加错误横条 + 重试 */
      showRailError(box, e);
    });
  }

  function loadManga() {
    loadRail(libBox, '/api/reading/resume', 'm', function (items) {
      paint(libBox, '继续阅读', items.map(cardOf));
    });
  }

  function loadAnime() {
    loadRail(aniBox, '/api/anime/resume', 'a', function (items) {
      ANI_ITEMS = items;
      hideRrCtx();
      paint(aniBox, '继续观看', ANI_ITEMS.map(aniCardOf));
    });
  }

  function reload() {
    if (document.hidden) return;
    loadManga();
    loadAnime();
  }

  initCollapseConfig();
  window.addEventListener('mh:configchange', function (ev) {
    if (collapsePending > 0) return;
    syncCollapseFromConfig(ev && ev.detail);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', reload);
  } else { reload(); }

  if (document.body) {
    window.addEventListener('mh:tabchange', function () { reload(); });
    window.addEventListener('mh:anime-progress', function () { loadAnime(); });
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) reload();
  });

  window.MHRESUME = { reload: reload };
})();
