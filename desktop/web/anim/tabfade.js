'use strict';

/* TABFADE_239 —— 切页改成**淡出 → 露出壁纸 → 淡入**（「想要淡入淡出，一定要自然」）
   前几版是「旧页淡出 + 新页 translateY(20px)/scale(.982) 浮起」。要的是纯粹的
   淡，位移那一下让整页像被"推"进来的，跟"自然"正好相反 —— 所以位移与缩放全部删掉。
   只做 crossfade 也不行：两页都是满屏文字/封面，40% 那一帧是双重曝光，糊成一团。
   所以中间垫一层**壁纸替身**（.tabveil，见下面的 makeVeil）：旧页退到壁纸上，
   壁纸再退掉，新页出现。两段各是一次干净的单层淡出。

   ★ 有一条约束没变，改之前必须读完：
     新页**绝不参与透明度动画**。opacity < 1 会让 section 变成独立合成层，层内
     .lookcard/.setcard 的 backdrop-filter 采不到壁纸；收尾清内联样式的瞬间玻璃
     重新采到壁纸，实测卡片区亮度从 43.61 跳回 41.18 —— 就是的
     「颜色突兀地从浅变淡」。隔离实验：静止 41.18 / opacity:1 41.18 /
     transform 41.18 / **opacity:0.999 43.61** / 清空 41.18。

   定位规则（改自 SWITCHFIX_217）：left/top = 旧页真实矩形 − main 矩形，
   **不再**加 main.scrollTop —— 新页进流之后，旧页要冻在用户当前看到的那一屏；
   不写 main.minHeight。 */
(function () {
  "use strict";
  var ANIM = window.ANIM = window.ANIM || {};
  if (ANIM.__r6veil) return;
  ANIM.__r6veil = 1;

 /* 淡的节奏（提速：「淡入淡出有点慢」）：
     旧页 100ms 退到壁纸，壁纸层从 60ms 起跑、130ms 退完 → 全程 190ms。
     两段重叠 40ms，中间没有"空一帧"的停顿。
     缓动一律 smoothstep（两端导数为 0）—— 起手和收尾都不许有速度突变。 */
  var TAB_OUT = 100;
  var TAB_IN = 130;
  var TAB_IN_DELAY = 60;
  var TAB_MS = TAB_IN_DELAY + TAB_IN;
  function smooth(p) { return p * p * (3 - 2 * p); }
  function reduced() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); }
    catch (e) { return false; }
  }

  function strip(el) {
    if (!el || !el.style) return;
    var keep = ["position", "left", "top", "width", "right", "bottom", "zIndex", "pointerEvents", "transform", "opacity", "transformOrigin"];
    for (var i = 0; i < keep.length; i++) el.style[keep[i]] = "";
    el.classList.remove("anim-in", "anim-out");
  }

  /* ---------------------------------------------------------------- TABFADE_239
     切页的"壁纸层"：一个只在动画期间存在的全屏替身，把 main 背后的画面原样重画一遍
     （壁纸 + 遮罩 + main 自己那层薄底），然后让它从 1 淡到 0。

     为什么要它：真正的"淡出 → 淡入"必须有一帧是**干净背景**。直接把新旧两页叠在
     一起做 crossfade，40% 那一帧是两页文字/封面的双重曝光，看着像糊了一层脏东西。
     有了这层，顺序就变成「旧页退到壁纸上 → 壁纸退掉 → 新页」——没有叠影。

     为什么画得出来：main 的背景是纯色叠在 #bgLayer 上，没有 backdrop-filter。
     所以只要把 #bgLayer 的背景图 + 滤镜 + 缩放、#bgTint 的遮罩色、main 自己的
     background-color 抄过来，合成结果与"main 里什么都没有"逐像素一致。
     ⚠ 壁纸那层必须按**视口**尺寸铺、再整体偏移 -mr.left/-mr.top：
       它用的是 background-size:cover，盒子一缩小，裁切位置就变了。 */
  var tabVeil = null;
  function dropVeil() {
    if (tabVeil && tabVeil.parentNode) tabVeil.parentNode.removeChild(tabVeil);
    tabVeil = null;
  }
  function makeVeil(main, mr) {
    var v = document.createElement("div");
    v.className = "tabveil";
    v.style.left = mr.left + "px";
    v.style.top = mr.top + "px";
    v.style.width = mr.width + "px";
    v.style.height = mr.height + "px";
    /* 无壁纸时真实画布底色在 body 上，必须抄过来，否则底色漏空 */
    v.style.backgroundColor = getComputedStyle(document.body).backgroundColor;

    function layerVisible(cs) {
      return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0.001;
    }

    var bg = document.getElementById("bgLayer");
    if (bg) {
      var cs = getComputedStyle(bg);
      if (layerVisible(cs)) {
        var l = document.createElement("i");
        l.style.left = (-mr.left) + "px";
        l.style.top = (-mr.top) + "px";
        l.style.width = (window.innerWidth || mr.width) + "px";
        l.style.height = (window.innerHeight || mr.height) + "px";
        l.style.opacity = cs.opacity;
        l.style.backgroundImage = cs.backgroundImage;
        l.style.backgroundColor = cs.backgroundColor;
        l.style.backgroundSize = cs.backgroundSize;
        l.style.backgroundPosition = cs.backgroundPosition;
        l.style.backgroundRepeat = cs.backgroundRepeat;
        l.style.filter = cs.filter;
        l.style.transform = cs.transform;
        v.appendChild(l);
      }
    }
    var tint = document.getElementById("bgTint");
    if (tint) {
      var ts = getComputedStyle(tint);
      if (layerVisible(ts)) {
        var t = document.createElement("i");
        /* 遮罩 + 壁纸色调现在是两层渐变（05-workspace.css 4.2），只抄颜色会少一层。 */
        t.style.opacity = ts.opacity;
        t.style.backgroundColor = ts.backgroundColor;
        t.style.backgroundImage = ts.backgroundImage;
        v.appendChild(t);
      }
    }
    /* 独立玻璃层：无壁纸时 body:not(.has-bg) 会把它设为 opacity:0，
       必须判断可见性并同步 opacity，否则会以不透明浅色叠出来造成切页白闪。 */
    var glass = document.getElementById("glassLayer");
    if (glass) {
      var gs = getComputedStyle(glass);
      if (layerVisible(gs)) {
        var g = document.createElement("i");
        g.style.opacity = gs.opacity;
        g.style.backgroundColor = gs.backgroundColor;
        v.appendChild(g);
      }
    }
    var m = document.createElement("i");
    m.style.backgroundColor = getComputedStyle(main).backgroundColor;
    v.appendChild(m);

    document.body.appendChild(v);
    return v;
  }

  /* R9FIX_220：tabCur = "正文区当前显示的是哪一页"（显式记账，不再靠扫 .active 反推）。
     tabTok = 切页世代号，每次进入 switchTab 自增；被取代的那一次动画
     （rAF 循环 + setTimeout 兜底）靠它闭嘴。 */
  var tabCur = null;
  var tabTok = 0;

  /* ---------------------------------------------------------------- R9FIX_220
     修「左栏页签连点太快 → 正文区一片空白、导航高亮还亮着」
     （经验上：0.36 秒内连点两次，尤其"点走之后马上点回原来那页"）。

     改动前请先读完这段。三道成因叠在一起，缺一条都复现不出来：
       ① **没有世代号**：每次调用都新起一条 requestAnimationFrame 循环和一条
          setTimeout(finish, TAB_MS + 600)。上一次调用不会因为新调用而失效，
          仍在跑、仍在往 DOM 写内联样式。
       ② **动画期间有两个 section 同时带 .active**（旧页要到 finish 才被摘掉，
          新页一开始就 classList.add('active')）。旧代码靠"扫 main section 里带
          .active 的、取 DOM 顺序最后一个"来反推 cur —— 这种反推在有两页 .active 时
          完全不可靠，很容易把**刚切进来的那页**当成旧页，动画配对就错了。
       ③ **旧那次 finish() 无条件收尾**：它跑 strip(cur)/strip(next) 并执行
          cur.classList.remove('active')。当它的 cur 恰好是新一次切换刚要点亮的那页时，
          结局是**没有任何 section 带 .active** → 正文全空。
          （左栏高亮是 core.js 自己管的，不归 anim.js 摘，所以高亮还亮着 —— 这就是
            "空白 + 高亮正常"的观感来源。）

     本版的修法：
       · 世代号 tabTok：过完入参守卫之后先 `var tok = ++tabTok;`（**守卫必须在前**，
         早退不占号，否则"空操作"会把正在跑的动画闭嘴），tick 与 finish 的**第一行**
         都判 `if (tok !== tabTok) return;`。被取代的那一次彻底闭嘴：不写 DOM、
         不摘 .active、不派发 anim:tab、不动 main.scrollTop；
       · 当前页改用显式变量 tabCur（入口优先用它，只有它已经不可用
         ——被换掉 / 已经不带 .active—— 才回落到扫描）；
       · 量矩形前把 .active 收敛到唯一一个（只留 cur）。两页都 display:block 时
         后一页会被前一页顶下去，量出来的 top 是整页高度的错位，
         动画起手就"凭空往下跳"。

     ⚠ 以下几条是历史踩坑定下来的，**不要改回去**：
       · 新页**绝不写 opacity**（opacity<1 会让 section 变成独立合成层，玻璃卡片
         backdrop-filter 采不到壁纸，收尾清内联样式那一帧掉亮度台阶）。
 .39 起它是**进流**的，连 transform/left/top 都不写；
       · 旧页的 left/top 取「旧页真实矩形 − main 矩形」，**不再加** main.scrollTop
         （加了它就会把人从"读到一半"弹回页首；早期加它是为了让同坐标的**新页**
          渲染在视口里，现在新页进流，那条理由不存在了）；
       · **不许**给 main 写 min-height（会让 main 逃出 grid-row:1、压到 statusbar 底下）。
  ------------------------------------------------------------------------- */
  ANIM.switchTab = function (next, opts) {
    var main = document.querySelector("main");
    if (!main || !next) return false;
    var tok = ++tabTok;
    var all = main.querySelectorAll("section"), cur = null, i;
    var targetScroll = (opts && typeof opts.scrollTop === "number" && opts.scrollTop > 0) ? opts.scrollTop : 0;

    for (i = 0; i < all.length; i++) strip(all[i]);

    if (tabCur && tabCur.parentNode && tabCur.classList.contains("active")) {
      for (i = 0; i < all.length; i++) { if (all[i] === tabCur) { cur = tabCur; break; } }
    }
    if (!cur) {
      for (i = 0; i < all.length; i++) { if (all[i].classList.contains("active")) cur = all[i]; }
    }

    var instant = reduced() || !!(opts && opts.instant);
    if (!cur || cur === next || instant) {
      for (i = 0; i < all.length; i++) all[i].classList.remove("active");
      next.classList.add("active");
      strip(next);
      tabCur = next;
      main.classList.remove("anim-host");
      dropVeil();
      if (cur !== next) main.scrollTop = targetScroll;
      return true;
    }

    /* 无壁纸模式没有 backdrop-filter 采样壁纸的亮度跳变问题：
       不用全屏纯色替身 tabVeil（浅色模式下会像整屏白闪），直接切入并给新页一个
       从 opacity 0.35 + 10px 轻柔上浮的 200ms 过渡，既无白闪又与全站上浮语言一致。 */
    var hasBg = !!(document.body && document.body.classList.contains("has-bg"));
    if (!hasBg) {
      for (i = 0; i < all.length; i++) all[i].classList.remove("active");
      dropVeil();
      main.classList.remove("anim-host");
      next.classList.add("active");
      strip(next);
      main.scrollTop = targetScroll;
      tabCur = next;
      var lift = 10;
      var ftok = (next.__floatTok = (next.__floatTok || 0) + 1);
      next.style.transition = "none";
      next.style.opacity = "0.35";
      next.style.transform = "translateY(" + lift + "px)";
      next.style.willChange = "opacity, transform";
      ANIM.tween(200, function (e) {
        if (tok !== tabTok || ftok !== next.__floatTok) return;
        next.style.opacity = String((0.35 + 0.65 * e).toFixed(3));
        next.style.transform = "translateY(" + (lift * (1 - e)).toFixed(2) + "px)";
      }, function () {
        if (tok !== tabTok || ftok !== next.__floatTok) return;
        next.style.transition = "";
        next.style.opacity = "";
        next.style.transform = "";
        next.style.willChange = "";
        try { window.dispatchEvent(new Event("anim:tab")); } catch (e) { }
      }, ANIM.easeOutCubic);
      return true;
    }

    for (i = 0; i < all.length; i++) {
      if (all[i] !== cur) all[i].classList.remove("active");
    }

    var mr = main.getBoundingClientRect();
    var cr = cur.getBoundingClientRect();
    var left = cr.left - mr.left;
    /* 旧页冻结在切换前的视口位置：main.scrollTop 恢复到 targetScroll 后，
       absolute 子元素以内容原点定位，因此需叠加 targetScroll 抵消滚动偏移。 */
    var top = cr.top - mr.top + targetScroll;
    var wid = cr.width;

    dropVeil();
    next.classList.add("active", "anim-in");

    tabVeil = makeVeil(main, mr);

    cur.classList.add("anim-out");
    cur.style.left = left + "px";
    cur.style.top = top + "px";
    cur.style.width = wid + "px";
    cur.style.right = "auto";
    cur.style.bottom = "auto";
    cur.style.opacity = "1";

    main.classList.add("anim-host");
    main.scrollTop = targetScroll;
    tabCur = next;

    var t0 = 0, done = false;
    function finish() {
      if (tok !== tabTok) return;
      if (done) return;
      done = true;
      strip(next); strip(cur);
      if (cur.parentNode) cur.classList.remove("active");
      dropVeil();
      main.classList.remove("anim-host");
      main.style.minHeight = "";
      tabCur = next;
      try { window.dispatchEvent(new Event("anim:tab")); } catch (e) { }
    }
    function tick(ts) {
      if (tok !== tabTok) return;
      if (done) return;
      if (!t0) t0 = ts;
      var t = ts - t0;
      cur.style.opacity =
        String(1 - smooth(Math.min(1, t / TAB_OUT)));
      if (tabVeil) {
        tabVeil.style.opacity =
          String(1 - smooth(Math.max(0, Math.min(1, (t - TAB_IN_DELAY) / TAB_IN))));
      }
      if (t < TAB_MS) requestAnimationFrame(tick); else finish();
    }
    requestAnimationFrame(tick);
    setTimeout(finish, TAB_MS + 600);
    return true;
  };
})();


