/* ============================================================================
 左栏缩小模式 · icon rail + 分类抽屉
   ----------------------------------------------------------------------------
   
     「左栏缩成只剩下图标，哪怕是文字也是不突兀的那种… 分类那块在缩小模式
      变成点开类似抽屉的模样，这个前端设计就完成了」

   这一层只干四件事，别往里塞别的：
     ① 收起/展开（按钮 + Ctrl+B），状态写 config.railCompact；
     ② 把 `#railTags` **整个节点**搬进/搬出抽屉 —— 不复制 DOM，rail-tags.js
        一行都不用改（它的 setInterval 会把 box.style.display 写成 ''，搬走
        之后那句正好等于"在抽屉里可见"）；
     ③ 抽屉的开合（点按钮 / Esc / 点外面 / 换页）；
     ④ 收起态的 hover 浮签（标题 + 副标题 + 快捷键）。

   为什么抽屉挂 body、position:fixed：`.rail{overflow-y:auto}` 会把绝对定位的
 浮层裁掉 —— 那块"盖住回收站还拖不出来"的板子就是这么来的。
   ============================================================================ */
'use strict';

(function () {
  var $ = function (id) { return document.getElementById(id); };

  var rail = document.querySelector('.rail');
  var tags = $('railTags');
  var foldBtn = $('railFold');
  /* 2026-11-25：「分类」入口从左侧栏搬到漫画库头部（#libCatBtn）。
     左栏那颗 #railCatBtn 连 .railcats 整块一起删了 —— 它和上下两项导航尺寸/语汇
     都不一致，「长的不一样，有似乎莫名奇妙的阴影」。
     ⚠ 这里**不能**再拿 catBtn 当守卫：按钮没了就 return，整个紧凑模式会直接
       失效（收不起来、抽屉全废）。按钮是"可选的外部触发源"，不是本模块的前提。 */
  var catBtn = $('libCatBtn');
  if (!rail || !tags || !foldBtn) return;

  var compact = false;
  var RAIL_MIN = 168;
  var RAIL_MAX_HARD = 360;
  var RAIL_LS_KEY = 'mh_rail_w';
  var customW = 0;       // 0 = 跟随响应式默认宽度
  var saveWT = 0;
  var resizer = null;
  var fly = null;        // 抽屉容器（懒建）
  var tip = null;        // 浮签（懒建）
  var animT = 0;
  var tipT = 0;
  var tipFor = null;     // 浮签当前挂在哪颗按钮上
  var openAt = 0;        // 打开时刻：吃掉紧跟其后的那次"点外面"
  var closedAt = 0;      // 关掉的时刻 + 位置：用来吃掉"手快连点"的第二下
  var closedX = 0;
  var closedY = 0;

  /* ---------------------------------------------------------------- 抽屉 */
  function ensureFly() {
    if (fly) return fly;
    fly = document.createElement('div');
    fly.className = 'rtfly';
    fly.id = 'rtFly';
    fly.setAttribute('role', 'dialog');
    fly.setAttribute('aria-label', '分类');
    document.body.appendChild(fly);
    return fly;
  }

  function isOpen() {
    return !!(fly && fly.classList.contains('open'));
  }

  /** 对齐触发按钮：浮层贴在「分类」图标正下方并约束在视口内。 */
  function placeFly() {
    if (!fly) return;
    if (document.body && document.body.classList.contains('mh-mobile')) {
      fly.style.left = '';
      fly.style.top = '';
      fly.style.maxHeight = '';
      return;
    }
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var sb = parseFloat(getComputedStyle(document.body).getPropertyValue('--sb-h')) || 44;
    var top = 8;
    var fw = fly.offsetWidth || 296;
    if (catBtn) {
      var r = catBtn.getBoundingClientRect();
      top = r.bottom + 8;
      var left = Math.max(12, Math.min(r.left, vw - fw - 12));
      fly.style.left = Math.round(left) + 'px';
    }
    top = Math.max(8, Math.min(top, vh - 220));
    fly.style.top = Math.round(top) + 'px';
    fly.style.maxHeight = Math.max(180, Math.round(vh - top - sb - 14)) + 'px';
  }

  function openFly() {
 /* ★ 「要是点击分类就自动跳去漫画库吧」。
       有了这条，这颗入口就能**常驻**在所有页签 —— 常驻就不会出现/消失，
       也就永远不会把「偏好」那组推上推下。 */
    var tab = (document.body.dataset && document.body.dataset.tab) || '';
    if (tab !== 'lib' && tab !== 'run') {
      try { if (window.gotoTab) gotoTab('lib', { animate: true }); } catch (e) { }
      setTimeout(openFly, 90);      // 等切页把 section 摆好再量位置
      return;
    }
    var f = ensureFly();
    if (tags.parentNode !== f) f.appendChild(tags);
    placeFly();
    f.classList.add('open');
    /* 面板刚变可见：滑块按"打开后的宽度"重算一次。关着的时候它可能量在
       过渡半路上（肉眼看就是「最新」的高亮只盖住半边）。 */
    try {
      var sb = document.getElementById('rtSort');
      if (window.SEG && sb) SEG.sync(sb);
    } catch (e) { }
    catBtn && catBtn.setAttribute('aria-expanded', 'true');
    openAt = Date.now();
  }

  function closeFly() {
    if (!fly || !fly.classList.contains('open')) return;
    fly.classList.remove('open');
    catBtn && catBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleFly() {
    if (isOpen()) closeFly(); else openFly();
  }

  /* ---------------------------------------------------------------- 状态 */
 /* ★ 「和左侧栏缩小模式那样，把分类那一批漫画库
     功能匹配一模一样的」—— 抽屉不再只属于收起模式。
     面板**始终**住在抽屉里，不再插回左栏；收起/展开只改变抽屉的 left
     （`.rtfly{left:calc(var(--rail-w) + 8px)}`，--rail-w 自己会从 212 变 56）。
     这样展开态左栏就只剩导航，位置让给别的页签。 */
  function syncDom() {
    var f = ensureFly();
    if (tags.parentNode !== f) f.appendChild(tags);
    /* 换了容器就是换了宽度（左栏可用 ~190，抽屉 272-24）。分段滑块的 thumb
       是拿"上一任容器的 offsetWidth"写死的 —— 不重算就压在分界线上
       （uicheck 的 SEGOFF 变红，肉眼是「最新」那颗的高亮只盖住半边）。 */
    try {
      var sb = document.getElementById('rtSort');
      if (window.SEG && sb) {
        SEG.sync(sb);
        /* 再补一次：搬家的这一刻抽屉刚拿到新宽度，第一次 sync 可能量在
           `transform` 过渡的半路上（滑块宽度差 1~2px，肉眼是"高亮压着分界线"）。 */
        setTimeout(function () { try { SEG.sync(sb); } catch (e2) { } }, 80);
      }
    } catch (e) { /* SEG 不在（单页调试）就算了，布局下轮 resize 会补 */ }
    closeFly();
  }

  /** 收起/展开。animate=false 用于启动时按配置恢复（那时人还没看见界面）；
      persist=false 用于"恢复配置"——别把刚读到的值再写回去一遍。 */
  function apply(on, animate, persist) {
    on = !!on;
    if (on === compact) { syncDom(); return; }
    compact = on;
    if (animate) {
      document.body.classList.add('rail-anim');
      clearTimeout(animT);
      animT = setTimeout(function () {
        document.body.classList.remove('rail-anim');
      }, 260);
    }
    document.body.classList.toggle('rail-compact', on);
    foldBtn.setAttribute('aria-expanded', on ? 'false' : 'true');
    foldBtn.title = on ? '展开侧栏（Ctrl+B）' : '收起侧栏（Ctrl+B）';
    foldBtn.setAttribute('aria-label', on ? '展开侧栏' : '收起侧栏');
    syncDom();
    if (persist !== false) save();
  }

  function toggle() {
    apply(!compact, true);
  }

  function save() {
    try { post('/api/config', { railCompact: compact }).catch(function () { }); }
    catch (e) { /* 后端不在（浏览器预览）就只在本次会话生效 */ }
  }

  /* ---------------------------------------------------------------- 浮签 */
  function ensureTip() {
    if (tip) return tip;
    tip = document.createElement('div');
    tip.id = 'railTip';
    document.body.appendChild(tip);
    return tip;
  }

  function hideTip() {
    clearTimeout(tipT);
    tipT = 0;
    tipFor = null;
    if (tip) tip.classList.remove('on');
  }

  /** 400ms 后才出：鼠标扫过整列图标时不会一路闪字（VS Code 的手感）。
      「凡是黑色背景的提示，触发时间延长 100ms」—— 原 300，
      和 ui-tip.js 的 360 一起改，两条浮签只差 40ms，肉眼是同一档。 */
  function showTip(btn, title, sub) {
    if (!compact || !title) return;
    if (tipFor === btn) return;
    tipFor = btn;
    clearTimeout(tipT);
    tipT = setTimeout(function () {
      var t = ensureTip();
      t.textContent = '';
      var b = document.createElement('b');
      b.textContent = title;
      t.appendChild(b);
      if (sub) {
        var i = document.createElement('i');
        i.textContent = sub;
        t.appendChild(i);
      }
      /* 先定位再亮：opacity:0 时量得到高度，反过来会先在左上角闪一帧 */
      var r = btn.getBoundingClientRect();
      var right = rail.getBoundingClientRect().right;
      var th = t.offsetHeight;
      var vh = window.innerHeight;
      var top = Math.max(6, Math.min(r.top + r.height / 2 - th / 2, vh - th - 8));
      t.style.left = Math.round(right + 8) + 'px';
      t.style.top = Math.round(top) + 'px';
      t.classList.add('on');
    }, 400);
  }

  /** 图标上只有 <b>标题</b> 和 <i>副标题</i>，副标题平时被 CSS 藏起来 ——
      textContent 照样读得到，不用另存一份文案表。 */
  function tipOf(btn) {
    var rl = btn.querySelector('.rl');
    if (!rl) return null;
    var b = rl.querySelector('b');
    var i = rl.querySelector('i');
    var title = b ? b.textContent.trim() : '';
    var sub = (i && !i.hidden) ? i.textContent.trim() : '';
    return title ? { title: title, sub: sub } : null;
  }

  rail.addEventListener('mouseover', function (ev) {
    if (!compact) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    var btn = t.closest('button');
    if (!btn || !rail.contains(btn)) return;
    if (btn === foldBtn) { showTip(btn, '展开侧栏', ''); return; }
    var it = tipOf(btn);
    if (it) showTip(btn, it.title, it.sub);
  });
  rail.addEventListener('mouseout', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var btn = t.closest('button');
    if (!btn) return;
    /* 按钮内部从 svg 移到 span 也会发 mouseout，那不是"离开" */
    if (ev.relatedTarget && btn.contains(ev.relatedTarget)) return;
    hideTip();
  });
  rail.addEventListener('scroll', hideTip, { passive: true });

  /* ---------------------------------------------------------------- 事件 */
  foldBtn.addEventListener('click', function (ev) {
    ev.stopPropagation();
    hideTip();
    toggle();
  });

  /* 触发按钮在漫画库头部（#libCatBtn），可缺（单页调试 / 老 HTML）。
     `aria-expanded` 同时当"抽屉开着"的视觉钩子用，见下面 .libhead 的 CSS。 */
  if (catBtn) {
    catBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      hideTip();
      toggleFly();
    });
  }

  /* Esc：关抽屉。上面压着模态（选目录 / 确认框 / 取色器）时归那一层管，
 这里抢着关 = "按一下关的是下面那层"（定过的规矩）。 */
  document.addEventListener('keydown', function (ev) {
    if (!isOpen()) {
      /* 抽屉没开时只认 Ctrl+B */
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey
          && (ev.key === 'b' || ev.key === 'B')) {
        if (readerShown()) return;   // 阅读器盖着全屏，那时 Ctrl+B 不该动侧栏
        ev.preventDefault();
        toggle();
      }
      return;
    }
    var k = ev.key || ev.keyCode;
    if (k === 'Escape' || k === 'Esc' || k === 27) {
      if (modalOpen()) return;
      closeFly();
    }
  }, true);

  function modalOpen() {
    var list = document.querySelectorAll('.modal');
    for (var i = 0; i < list.length; i++) {
      if (!list[i].hidden) return true;
    }
    return false;
  }

  /** 阅读器是懒建的（readerOpen 时才插 #readerLayer），所以不能靠 class 判。 */
  function readerShown() {
    var l = document.getElementById('readerLayer');
    return !!l && getComputedStyle(l).display !== 'none';
  }

 /* ★ 抽屉开着时点外面，**只关抽屉，不许穿透**。
     以前这条挂在冒泡阶段 —— 等它跑到，书卡已经 readerOpen（人直接进了阅读器）、
     nav 已经切了页、勾选框也已经打上勾，一次点击干了三件事。
     现在挪到 window 的**捕获阶段**：事件还没往下走就截住，stopPropagation 一按，
     目标自己那条 click 根本收不到；preventDefault 再挡住 label / checkbox 的原生默认。

 ★ 「若分类页面点其它任意位置退出，则左侧栏等类似
     功能例外…左侧栏等位置直接就可以点」。原来是一律吞掉 —— 结果点左栏、顶栏、
     页签全都没反应，想关掉抽屉再点别处得点两次。
     **只吞书卡网格里那一击**：会误触的全在那儿（阅读 / 打开本地 / 复制链接 / 下载
     那排浮层按钮、勾选圈、双击进阅读器）。其它任何地方都放行 —— 关抽屉 + 该按钮
     照常执行，一次点击到位。

     ⚠ 例外：点在**比抽屉更高**的层里（右键菜单 9998 / 自定义下拉 9000 /
       更多名单 110 / modal 90 / 阅读器 10000）时既不吞也不关 —— 那一击属于上面那层。
       不这么判的话，右键菜单里的菜单项会被这里当成"点外面"。 */
  var ABOVE_FLY = '.modal, .catpanel.open, .ctxmenu.show, .csel-pop, #readerLayer';
  /* 书库内容容器：卡片、行、浮层按钮都在这儿。别用 `.thumbcell` 之类单点选择器 ——
     列表视图是 `.librow`，以后再加视图又得改一遍。 */
  var BOOKS_SEL = '#libContent';

  window.addEventListener('click', function (ev) {
    if (!isOpen()) return;
    if (Date.now() - openAt < 80) return;       // 打开它的那一击
    var t = ev.target;
    if (!t) return;
    if (fly.contains(t) || (catBtn && catBtn.contains(t))) return;
    if (modalOpen()) return;
    if (t.closest && t.closest(ABOVE_FLY)) return;
    closeFly();
    closedAt = Date.now();
    closedX = ev.clientX || 0;
    closedY = ev.clientY || 0;
    if (t.closest && t.closest(BOOKS_SEL)) {
      ev.stopPropagation();
      ev.preventDefault();
    }
  }, true);

  /* 手快连点两下：第一下关抽屉，第二下不该把书**选中**、更不该把书**打开**
     （漫画里单击=勾选、双击=进阅读器）。判据带坐标：只吃掉落在关掉它的
     那个点 ±6px 内的后续 click / dblclick —— "关完随手点别处"一律不误伤。
     ⚠ 同样只管书卡区域：左栏连点两下是正常操作，不能吞。 */
  function isDoubleTap(ev) {
    if (!closedAt || Date.now() - closedAt > 320) return false;
    if (Math.abs((ev.clientX || 0) - closedX) > 6) return false;
    if (Math.abs((ev.clientY || 0) - closedY) > 6) return false;
    var t = ev.target;
    if (t && fly && fly.contains(t)) return false;
    if (t && catBtn && catBtn.contains(t)) return false;
    if (!t || !t.closest || !t.closest(BOOKS_SEL)) return false;
    return true;
  }
  ['click', 'dblclick'].forEach(function (name) {
    window.addEventListener(name, function (ev) {
      if (!isDoubleTap(ev)) return;
      ev.stopPropagation();
      ev.preventDefault();
    }, true);
  });

  /* 点一个分类就收起：收起态本来就是"省地方"，选完还挡着三列书没道理。
     图钉（常驻/取消常驻）不算"选"—— 那颗要点好几下，别中途把板子抽走。 */
  document.addEventListener('click', function (ev) {
    if (!isOpen()) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    var chip = t.closest('.rtchip');
    if (!chip || !fly.contains(chip)) return;
    if (t.closest('.rtpin')) return;
    closeFly();
  });

  /* ------------------------------------------------------------ 拖拉调宽 */
  function railMax() {
    var vw = window.innerWidth || 1280;
    return Math.min(RAIL_MAX_HARD, Math.max(220, Math.round(vw * 0.36)));
  }

  function clampRailW(px) {
    var n = Math.round(Number(px) || 0);
    if (!isFinite(n) || n <= 0) return 0;
    return Math.max(RAIL_MIN, Math.min(railMax(), n));
  }

  function currentRailW() {
    if (compact) return 56;
    if (customW > 0) return clampRailW(customW);
    var v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--rail-w'));
    return isFinite(v) && v > 0 ? Math.round(v) : 212;
  }

  function syncResizerAria() {
    if (!resizer) return;
    resizer.setAttribute('aria-valuemin', String(RAIL_MIN));
    resizer.setAttribute('aria-valuemax', String(railMax()));
    resizer.setAttribute('aria-valuenow', String(currentRailW()));
  }

  function persistRailW(w) {
    try {
      if (w > 0) localStorage.setItem(RAIL_LS_KEY, String(w));
      else localStorage.removeItem(RAIL_LS_KEY);
    } catch (e) { }
    clearTimeout(saveWT);
    saveWT = setTimeout(function () {
      saveWT = 0;
      try { post('/api/config', { railWidth: w > 0 ? w : 0 }).catch(function () { }); }
      catch (e) { }
    }, 220);
  }

  /** 应用自定义宽度（0 = 还原响应式默认）。 */
  function applyWidth(px, opts) {
    opts = opts || {};
    var next = px > 0 ? clampRailW(px) : 0;
    customW = next;
    if (opts.animate) {
      document.body.classList.add('rail-anim');
      clearTimeout(animT);
      animT = setTimeout(function () {
        document.body.classList.remove('rail-anim');
      }, 260);
    }
    if (next > 0) {
      document.documentElement.style.setProperty('--rail-w', next + 'px');
    } else {
      document.documentElement.style.removeProperty('--rail-w');
    }
    syncResizerAria();
    if (opts.persist !== false) persistRailW(next);
    try {
      window.dispatchEvent(new CustomEvent('mh:rail-resize', { detail: { width: currentRailW() } }));
    } catch (e) { }
  }

  function mountResizer() {
    var stage = rail.parentNode;
    if (!stage || $('railResize')) return;
    var el = document.createElement('div');
    el.className = 'railresize';
    el.id = 'railResize';
    el.setAttribute('role', 'separator');
    el.setAttribute('aria-orientation', 'vertical');
    el.setAttribute('aria-label', '拖动调整侧边栏宽度');
    el.setAttribute('tabindex', '0');
    el.title = '拖动调整宽度 · 双击还原默认';
    stage.appendChild(el);
    resizer = el;
    syncResizerAria();

    var drag = null;
    el.addEventListener('pointerdown', function (ev) {
      if (compact || ev.button !== 0) return;
      if (document.body && document.body.classList.contains('mh-mobile')) return;
      if (window.innerWidth <= 880) return;
      ev.preventDefault();
      var rect = rail.getBoundingClientRect();
      drag = { pid: ev.pointerId, startX: ev.clientX, startW: rect.width, moved: false };
      el.classList.add('dragging');
      document.body.classList.add('rail-resizing');
      try { el.setPointerCapture(ev.pointerId); } catch (e) { }
    });

    el.addEventListener('pointermove', function (ev) {
      if (!drag || ev.pointerId !== drag.pid) return;
      var dx = ev.clientX - drag.startX;
      if (!drag.moved && Math.abs(dx) < 2) return;
      drag.moved = true;
      applyWidth(drag.startW + dx, { persist: false });
    });

    function endDrag(ev) {
      if (!drag || (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pid)) return;
      var moved = drag.moved;
      var pid = drag.pid;
      drag = null;
      el.classList.remove('dragging');
      document.body.classList.remove('rail-resizing');
      try { el.releasePointerCapture(pid); } catch (e) { }
      if (moved && customW > 0) persistRailW(customW);
    }
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);
    el.addEventListener('lostpointercapture', endDrag);

    el.addEventListener('dblclick', function (ev) {
      if (compact) return;
      ev.preventDefault();
      applyWidth(0, { animate: true, persist: true });
      if (window.toast) toast('侧边栏宽度已还原默认', 1800);
    });

    el.addEventListener('keydown', function (ev) {
      if (compact) return;
      var step = ev.shiftKey ? 28 : 12;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        applyWidth(currentRailW() - step, { persist: true });
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        applyWidth(currentRailW() + step, { persist: true });
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        applyWidth(RAIL_MIN, { persist: true });
      } else if (ev.key === 'End') {
        ev.preventDefault();
        applyWidth(railMax(), { persist: true });
      } else if (ev.key === 'Enter' || ev.key === '0') {
        ev.preventDefault();
        applyWidth(0, { animate: true, persist: true });
      }
    });
  }

  try {
    var savedLs = Number(localStorage.getItem(RAIL_LS_KEY) || 0);
    if (savedLs >= RAIL_MIN) applyWidth(savedLs, { persist: false });
  } catch (e) { }
  mountResizer();

  window.addEventListener('resize', function () {
    hideTip();
    if (customW > 0) applyWidth(customW, { persist: false });
    else syncResizerAria();
    /* 移动端抽屉以底部浮层呈现，软键盘弹出会触发 resize，不能误关。 */
    if (document.body && document.body.classList.contains('mh-mobile')) return;
    /* 窄到 880 以下左栏会变成顶部横排（05-workspace.css 那条媒体查询），
       抽屉挂在固定的 56px 位置就失去意义了 —— 直接收掉。 */
    if (window.innerWidth < 900) closeFly();
    else if (isOpen()) placeFly();
  });

  /* 换到外观/设置页：分类不存在了，抽屉必须跟着走（否则会浮在无关页面上）。
     只在真的很窄的窗口里折叠才有意义这件事也在这里兜住。
     顺带同步头部那颗按钮的"当前有筛选"状态（body[data-rtfilter] 由 rail-tags.js
     的 layout() 每 800ms 写一次，用属性观察比轮询省事）。 */
  function syncCatState() {
    if (!catBtn) return;
    var on = !!(document.body.dataset && document.body.dataset.rtfilter === '1');
    catBtn.classList.toggle('on', on);
  }
  syncCatState();

  function onTabOrFilter() {
    var t = (document.body.dataset && document.body.dataset.tab) || '';
    if (t !== 'lib' && t !== 'run') closeFly();
    syncCatState();
  }
  window.addEventListener('mh:tabchange', onTabOrFilter);
  if (document.body) {
    new MutationObserver(syncCatState).observe(document.body, { attributes: true, attributeFilter: ['data-rtfilter'] });
  }

  /* ---------------------------------------------------------------- 启动 */
  try {
    (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (d) {
      var cfg = (d && d.config) || {};
      if (typeof cfg.railWidth === 'number') {
        applyWidth(cfg.railWidth >= RAIL_MIN ? cfg.railWidth : 0, { persist: false });
        try {
          if (cfg.railWidth >= RAIL_MIN) localStorage.setItem(RAIL_LS_KEY, String(clampRailW(cfg.railWidth)));
          else localStorage.removeItem(RAIL_LS_KEY);
        } catch (e2) { }
      }
      apply(cfg.railCompact === true, false, false);
    }).catch(function () { /* 读不到就保持展开，别猜 */ });
  } catch (e) { /* core.js 不在（单页调试）时保持展开 */ }

  /* 给别的模块一个只读探针（文档自检 / 排查用） */
  window.MHRAIL = {
    isCompact: function () { return compact; },
    isOpen: isOpen,
    toggle: toggle,
    width: currentRailW,
    setWidth: function (px) { applyWidth(px, { persist: true }); }
  };

  /* 分类抽屉的门：入口搬到漫画库头部之后，按钮在 index.html 里，
     但开合逻辑仍归本模块（面板搬家 / 宽度重算 / 点外面这几件事只有这里知道）。
     2026-11-25 起 `#libCatBtn` 走的就是这三个函数。 */
  window.MHRT = {
    open: openFly,
    close: closeFly,
    toggle: toggleFly,
    isOpen: isOpen
  };
})();
