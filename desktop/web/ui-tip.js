/* ============================================================================
 全站统一的深色浮签（标题 + 副标题） —— #3「浮签滑行跟随」
   ----------------------------------------------------------------------------
   · 外观**就是**左栏那枚 `#railTip`（css/07c-anime-panels.css 里共用一段规则）。
   · 位置改为**锚定目标元素矩形**：默认目标下方 8px，下方放不下且上方放得下就翻到上方；
     水平以目标中心居中并 clamp 到视口内。**不再跟鼠标指针跑**。
   · 相邻滑行（核心）：浮签已亮时指针直接移到另一个提示目标，取消收起计时、绝不闪隐、
     不等首延迟，立即加 `.mhtip-glide` 把 left/top 改到新锚点，由 CSS transition 平滑滑过去。

  取文案口径（三种都认，优先级从高到低）：
     1. `data-tip="标题"` + `data-tipsub="描述"`；
     2. `data-tipsub`（空值）+ 子节点：标题 = 第一个 `<b>`，描述 = 直接子节点里第一个 `<span>`；
     3. **原生 `title`**（收编：转存 `data-tiptitle` + 补 `aria-label` 后摘掉 title）。

   对外契约保持不变：`data-tip` / `data-tipsub` / `data-notip`（自身或祖先）抑制；
   浮签内部 `<b>`（主文案）+ `<i>`（副文案，空则不建节点）；`MHTIP` 导出 `show` / `hide` 不变。
   ============================================================================ */
'use strict';

var MHTIP = (function () {
  var el = null;
  var cur = null;        // 当前（待显示或已显示）目标元素
  var tShow = 0;         // 首延迟 / 显示计时器
  var tHide = 0;         // 90ms 收起计时器
  var hiddenAt = 0;      // 上次真正隐藏的时间戳（预热窗口用）

  var DELAY = 250;       // 首次显示延迟
  var HIDE_DELAY = 90;   // 离开提示区后的收起宽容期
  var WARM_MS = 500;     // 隐藏后 <500ms 内落到新目标：0 延迟立即显示

  function node() {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'mhtip';
    document.body.appendChild(el);
    return el;
  }

  function isOn() {
    return !!(el && el.classList && el.classList.contains('on'));
  }

  /** 真正隐藏：移除 .on 与 .mhtip-glide，记录隐藏时间戳。 */
  function hide() {
    if (tShow) { clearTimeout(tShow); tShow = 0; }
    if (tHide) { clearTimeout(tHide); tHide = 0; }
    cur = null;
    if (el) {
      el.classList.remove('on');
      el.classList.remove('mhtip-glide');
    }
    hiddenAt = Date.now();
  }

  /** 90ms 收起计时器：离开提示目标后不立刻收，穿过间隙/子元素时留有余量。 */
  function scheduleHide() {
    if (tShow) { clearTimeout(tShow); tShow = 0; }
    if (!isOn()) { cur = null; return; }          // 还没真正显示，直接放弃等待
    if (tHide) return;
    tHide = setTimeout(function () {
      tHide = 0;
      hide();
    }, HIDE_DELAY);
  }

  /** 只改变化的文案，保持 <b>/<i> 结构。 */
  function applyText(n, title, sub) {
    var b = n.querySelector('b');
    var i = n.querySelector('i');
    if (title || b) {
      if (!b) { b = document.createElement('b'); n.insertBefore(b, n.firstChild); }
      if (b.textContent !== title) b.textContent = title;
    }
    if (sub) {
      if (!i) { i = document.createElement('i'); n.appendChild(i); }
      if (i.textContent !== sub) i.textContent = sub;
    } else if (i) {
      i.parentNode && i.parentNode.removeChild(i);
    }
  }

  /** 锚定目标矩形定位：读目标 rect 一次、量自身尺寸最多一次。 */
  function place(n, targetEl) {
    var r = targetEl.getBoundingClientRect();
    var tw = n.offsetWidth || (n.getBoundingClientRect().width || 0);
    var th = n.offsetHeight || (n.getBoundingClientRect().height || 0);
    var vw = window.innerWidth;
    var vh = window.innerHeight;

    var top = r.bottom + 8;
    if (top + th > vh - 8 && (r.top - th - 8) >= 8) top = r.top - th - 8;

    var left = r.left + r.width / 2 - tw / 2;
    var maxLeft = vw - tw - 8;
    left = Math.max(8, Math.min(left, maxLeft));

    n.style.left = Math.round(left) + 'px';
    n.style.top = Math.round(top) + 'px';
  }

  /** 立即落到某个目标上。
   *  glide=true：相邻滑行（保留 .on，加 .mhtip-glide，left/top 平滑过渡）。
   *  glide=false：冷启动（先清 .mhtip-glide、落位、再 .on，避免从旧位置滑入）。 */
  function present(targetEl, info, glide) {
    var n = node();
    applyText(n, info.title, info.sub);
    if (glide) {
      n.classList.add('mhtip-glide');
      place(n, targetEl);
      n.classList.add('on');
    } else {
      n.classList.remove('mhtip-glide');
      place(n, targetEl);
      n.classList.add('on');
    }
  }

  function textsOf(box) {
    var at = String(box.getAttribute('data-tip') || '').trim();
    if (at) return { title: at, sub: String(box.getAttribute('data-tipsub') || '').trim() };
    var b = box.querySelector('b');
    var title = b ? String(b.textContent || '').trim() : '';
    var sub = '';
    for (var i = 0; i < box.children.length; i++) {
      var c = box.children[i];
      if (c.tagName === 'SPAN') { sub = String(c.textContent || '').trim(); break; }
    }
    return { title: title, sub: sub };
  }

  var SEL = '[data-tipsub],[data-tip]';

  /** 把原生 title 摘下来换成我们的浮签（当场摘，避免和系统 tooltip 并存）。
   *  摘之前把文案存进 data-tiptitle 并补 aria-label —— 无障碍不能因为换皮就丢。 */
  function adoptTitle(node) {
    if (!node || !node.getAttribute) return '';
    var t = node.getAttribute('title');
    if (t == null || t === '') return '';
    node.setAttribute('data-tiptitle', t);
    if (!node.getAttribute('aria-label')) node.setAttribute('aria-label', t);
    node.removeAttribute('title');
    return t;
  }

  /** 这个元素该弹什么？返回 null 表示不弹。 */
  function infoOf(target) {
    if (!target) return null;
    if (target.tagName === 'OPTION' || target.tagName === 'SELECT') return null;
    /* `data-notip` = 这一块不要浮签（内容卡封面/书名/缩略图），自身或祖先命中都抑制。 */
    if (target.closest && target.closest('[data-notip]')) return null;
    var subBox = target.closest ? target.closest(SEL) : null;
    if (subBox) {
      adoptTitle(subBox);
      return { el: subBox, info: textsOf(subBox) };
    }
    var plain = target.closest ? target.closest('[title], [data-tiptitle]') : null;
    if (!plain) return null;
    var txt = adoptTitle(plain) || String(plain.getAttribute('data-tiptitle') || '');
    if (!txt) return null;
    return { el: plain, info: { title: txt, sub: '' } };
  }

  /** 进入某目标：统一处理「首延迟 / 相邻滑行 / 预热立即」。 */
  function enter(got) {
    var targetEl = got.el;
    if (tHide) { clearTimeout(tHide); tHide = 0; }   // 越过间隙进入新目标：取消收起
    if (tShow) { clearTimeout(tShow); tShow = 0; }
    if (cur === targetEl) return;
    cur = targetEl;

    if (isOn()) {                                    // 相邻滑行：绝不闪隐、不等延迟
      present(targetEl, got.info, true);
      return;
    }
    if (hiddenAt && (Date.now() - hiddenAt) < WARM_MS) {  // 预热窗口：0 延迟立即显示
      present(targetEl, got.info, true);
      return;
    }
    tShow = setTimeout(function () {                 // 冷启动：停住 250ms 才亮
      tShow = 0;
      if (cur !== targetEl) return;
      present(targetEl, got.info, false);
    }, DELAY);
  }

  document.addEventListener('mouseover', function (ev) {
    var got = infoOf(ev.target);
    if (!got) {
      /* 移到"不该弹"的区域：已有浮签就起收起计时（data-notip 除外立即由 scheduleHide 处理）。 */
      if (cur) scheduleHide();
      return;
    }
    enter(got);
  });

  document.addEventListener('mouseout', function (ev) {
    if (!cur) return;
    /* 元素内部从 <b> 移到 <span> 也会发 mouseout，那不是"离开" */
    if (ev.relatedTarget && cur.contains && cur.contains(ev.relatedTarget)) return;
    var from = ev.target;
    if (from === cur || (cur.contains && cur.contains(from))) scheduleHide();
  });

  /* 键盘可访问性：不新增 keydown，用 focusin/focusout 走同样的锚定与相邻切换。 */
  document.addEventListener('focusin', function (ev) {
    var got = infoOf(ev.target);
    if (!got) return;
    if (tHide) { clearTimeout(tHide); tHide = 0; }
    if (tShow) { clearTimeout(tShow); tShow = 0; }
    if (cur === got.el) return;
    cur = got.el;
    present(got.el, got.info, isOn());         // 已亮则滑行，否则冷启动立即落位
  });

  document.addEventListener('focusout', function (ev) {
    if (!cur) return;
    if (ev.relatedTarget && cur.contains && cur.contains(ev.relatedTarget)) return;
    var from = ev.target;
    if (from === cur || (cur.contains && cur.contains(from))) scheduleHide();
  });

  /* 滚动 / 按下 / Esc 一律立即收起：浮签锚在旧位置，页面一动就过期了。 */
  document.addEventListener('scroll', hide, { passive: true, capture: true });
  window.addEventListener('mh:tabchange', hide);
  document.addEventListener('mousedown', hide, true);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' || ev.key === 'Esc') hide();
  }, true);

  /** 对外：手动在某个锚点元素上显示/隐藏（保持旧导出名不变）。 */
  function show(anchorEl, title, sub) {
    if (!anchorEl) return;
    if (tShow) { clearTimeout(tShow); tShow = 0; }
    if (tHide) { clearTimeout(tHide); tHide = 0; }
    cur = anchorEl;
    present(anchorEl, { title: title || '', sub: sub || '' }, isOn());
  }

  return { show: show, hide: hide };
})();
