/* ============================================================================
   R11 · 自绘下拉框（ui-select.js）
   ----------------------------------------------------------------------------
   问题：设置页「打开软件时先看」这类 <select> 展开的是
   WebView2 的**系统原生弹出列表** —— 白底、浅灰字、和深色玻璃界面完全不搭，字还看不清。

   做法：**不删原生 <select>**（core.js 的 FIELDS 回填、ui-settings 的脏检查、
   lib-download 的 dlFormat 全都靠 .value 和 change 事件），只在它上面盖一层自绘的「脸」：
     · 原生 select 留在流里当**尺寸基准**（opacity:0），所以父级布局一处都不用改；
     · 弹出层挂在 body 上（position:fixed），不会被 .dock / .setsec 的 overflow 裁掉；
     · 程序里 $(id).value = x 这种写法，通过**逐实例劫持 value** 让脸自动刷新；
     · 动态生成的 select（分类规则那两处）由 MutationObserver 自动补挂。

   ⚠ 顺序注意：只要有一处抛错，宁可整块不挂 —— 所以只有脸建好了才给原生 select
     打上 .csel-native（opacity:0）。否则会出现「下拉框看不见也点不动」。
   ============================================================================ */
(function () {
  'use strict';
  if (window.CSELECT) return;
  window.CSELECT = {};

  var VD = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  var pop = null;          // 当前展开的浮层
  var openSel = null;      // 当前展开的原生 select
  var actIdx = -1;         // 键盘高亮的选项下标
  var closing = 0;
  var anonSeq = 0;         // 无 id 的 select 生成稳定唯一的选项 id 前缀

  /* ---------------- 脸 ---------------- */
  function labelOf(sel) {
    var o = sel.options[sel.selectedIndex];
    if (!o) return '';
    /* 选项可以带一个 `data-short`：脸只显示短标签，下拉里仍是完整文本。
       季度胶囊（第三季 / 剧场版）就靠它把 24px 的宽度收住。 */
    var short = o.getAttribute && o.getAttribute('data-short');
    if (short) return String(short).replace(/\s+/g, ' ').trim();
    return String(o.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function syncFace(sel) {
    var r = sel.__csel;
    if (!r) return;
    var lab = r.face.querySelector('.lab');
    if (lab) lab.textContent = labelOf(sel);
    r.face.classList.toggle('is-disabled', !!sel.disabled);
    r.wrap.classList.toggle('is-empty', sel.selectedIndex < 0);
    var o = sel.options[sel.selectedIndex];
    if (o && o.title) r.face.title = o.title; else r.face.removeAttribute('title');
    r.face.setAttribute('tabindex', sel.disabled ? '-1' : '0');
    if (pop && openSel === sel) updatePopSelection(sel);
  }

  function enhance(sel) {
    if (!sel || sel.dataset.csel || !sel.parentNode) return;
    if (sel.closest && sel.closest('.csel')) return;

    var wrap = document.createElement('span');
    wrap.className = 'csel';
    if (sel.id) wrap.classList.add('csel-of-' + sel.id);
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);

    var face = document.createElement('span');
    face.className = 'csel-face';
    face.setAttribute('role', 'combobox');
    face.setAttribute('aria-haspopup', 'listbox');
    face.setAttribute('aria-expanded', 'false');
    var faceLabel = sel.getAttribute && sel.getAttribute('aria-label');
    if (faceLabel) face.setAttribute('aria-label', faceLabel);
    face.innerHTML = '<span class="lab"></span>'
      + '<svg class="cv" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4"'
      + ' fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"'
      + ' stroke-linejoin="round"/></svg>';
    wrap.appendChild(face);

    sel.dataset.csel = '1';
    sel.classList.add('csel-native');
    sel.setAttribute('tabindex', '-1');
    if (sel.id) face.id = sel.id + '-face';

    var optPrefix = sel.id ? sel.id + '-opt-' : 'csel-' + (++anonSeq) + '-opt-';
    sel.__csel = { wrap: wrap, face: face, optPrefix: optPrefix };

    /* 程序写 value → 脸跟着变（loadConfig 就是这么回填的） */
    try {
      if (VD && VD.set && VD.get) {
        Object.defineProperty(sel, 'value', {
          configurable: true,
          get: function () { return VD.get.call(sel); },
          set: function (v) { VD.set.call(sel, v); syncFace(sel); }
        });
      }
    } catch (e) { /* 劫持失败不影响功能，只是脸可能刷不及时 */ }

    function toggleFace() {
      if (sel.disabled) return;
      try { face.focus({ preventScroll: true }); } catch (err) { face.focus(); }
      if (openSel === sel) closePop(); else openPop(sel);
    }
    face.addEventListener('mousedown', function (e) {
      e.preventDefault();          // 保住焦点，键盘才能接着用
      toggleFace();
    });
    /* 自绘脸点击的默认行为必须吃掉：在线源设置/首页筛选等 <select> 包在 <label> 里，
       click 冒泡到 label 会触发 label 的默认激活，把原生 select 的系统下拉也弹出来，
       于是自绘浮层和系统弹层叠在一起。 */
    face.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
    });
    face.addEventListener('keydown', onFaceKey);
    /* 点 label 标题文字时同理：别让 label 去激活原生 select，改为打开自绘下拉。 */
    function bindLabels() {
      var lbs = [];
      try { if (sel.labels) lbs = Array.prototype.slice.call(sel.labels); } catch (e) { }
      if (sel.closest) {
        var cl = sel.closest('label');
        if (cl && lbs.indexOf(cl) < 0) lbs.push(cl);
      }
      lbs.forEach(function (lb) {
        if (lb.__cselGuard) return;
        lb.__cselGuard = true;
        lb.addEventListener('click', function (e) {
          if (e.target && e.target.closest && e.target.closest('.csel-face')) return;
          e.preventDefault();
          toggleFace();
        });
      });
    }
    bindLabels();
    /* 原生 select 自己收起时（点系统弹层外部等）同步关掉自绘层 */
    sel.addEventListener('blur', function () { if (openSel === sel) closePop(); });

    syncFace(sel);
  }

  /* ---------------- 浮层 ---------------- */
  /* 转义直接用 core.js 的全局 esc()（core.js 先加载，且它连 ' 一起转）——
     这里原来自己又写了一份，规则还不一致，属于重复实现。 */

  function itemHtml(o, i, selIdx, idPrefix) {
    var t = String(o.textContent || '').replace(/\s+/g, ' ').trim();
    var hint = o.getAttribute && o.getAttribute('data-hint');
    var on = i === selIdx;
    return '<button type="button" id="' + esc(idPrefix + i) + '" class="csel-opt' + (on ? ' sel' : '')
      + '" role="option" aria-selected="' + (on ? 'true' : 'false')
      + '" data-i="' + i + '"' + (o.disabled ? ' aria-disabled="true"' : '') + '>'
      + '<span class="t">' + esc(t) + '</span>'
      + (hint ? '<span class="csel-hint">' + esc(String(hint)) + '</span>' : '')
      + '<span class="tick" aria-hidden="true"></span></button>';
  }

  function buildOptionsHtml(sel, selIdx) {
    var html = '';
    var idx = 0;
    var idPrefix = (sel.__csel && sel.__csel.optPrefix) || 'csel-opt-';
    var ch = sel.children || [];
    for (var i = 0; i < ch.length; i++) {
      var node = ch[i];
      if (node.tagName === 'OPTGROUP') {
        html += '<div class="csel-grp">' + esc(node.label || '') + '</div>';
        var opts = node.children || [];
        for (var j = 0; j < opts.length; j++) {
          if (opts[j].tagName === 'OPTION') {
            html += itemHtml(opts[j], idx++, selIdx, idPrefix);
          }
        }
      } else if (node.tagName === 'OPTION') {
        html += itemHtml(node, idx++, selIdx, idPrefix);
      }
    }
    if (!html) {
      html = Array.prototype.map.call(sel.options, function (o, k) {
        return itemHtml(o, k, selIdx, idPrefix);
      }).join('');
    }
    return html;
  }

  var _hostTimer = 0;
  function stopHostWatch() {
    if (_hostTimer) { clearInterval(_hostTimer); _hostTimer = 0; }
  }
  function startHostWatch() {
    if (_hostTimer) return;
    _hostTimer = setInterval(function () {
      if (!pop || !openSel) { stopHostWatch(); return; }
      var host = openSel.parentNode ? openSel : null;
      if (!host || !document.documentElement.contains(host)) closePop(true);
    }, 400);
  }
  function openPop(sel) {
    if (closing) { clearTimeout(closing); closing = 0; }
    closePop(true);
    startHostWatch();
    var face = sel.__csel.face;
    actIdx = sel.selectedIndex;

    var html = buildOptionsHtml(sel, actIdx);
    pop = document.createElement('div');
    pop.className = 'csel-pop' + (sel.classList.contains('csel-sm') ? ' sm' : '');
    pop.setAttribute('role', 'listbox');
    pop.innerHTML = html;
    document.body.appendChild(pop);

    openSel = sel;
    sel.__csel.wrap.classList.add('open');
    face.setAttribute('aria-expanded', 'true');
    syncActiveDesc();

    placePop(face);
    /* 选中项滚进视野（⚠ 绝不能用 scrollIntoView：浮层挂在 body 上、是 fixed，
       它会把**整页**也一起滚一下 —— 实测设置页一点开，下面的内容就整体跳了） */
    var cur = pop.querySelector('.csel-opt.sel');
    if (cur) popScrollTo(cur);
    requestAnimationFrame(function () { if (pop) pop.classList.add('on'); });

    pop.addEventListener('mousedown', function (e) { e.preventDefault(); });
    pop.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.csel-opt') : null;
      if (!b) return;
      pick(sel, Number(b.dataset.i));
    });
    pop.addEventListener('mousemove', function (e) {
      var b = e.target.closest ? e.target.closest('.csel-opt') : null;
      if (!b) return;
      var idx = Number(b.dataset.i);
      var o = sel.options[idx];
      if (o && o.disabled) return;
      markAct(idx);
    });
  }

  function placePop(face) {
    var r = face.getBoundingClientRect();
    var vw = window.innerWidth || 360;
    var vh = window.innerHeight || 640;
    pop.style.minWidth = Math.round(r.width) + 'px';
    pop.style.left = Math.max(8, Math.round(r.left)) + 'px';
    pop.style.top = Math.round(r.bottom + 6) + 'px';
    var pr = pop.getBoundingClientRect();
    /* 下面放不下 + 上面放得下 → 翻到上方 */
    if (r.bottom + 6 + pr.height > vh - 8 && r.top - 6 - pr.height > 8) {
      pop.style.top = Math.max(8, Math.round(r.top - 6 - pr.height)) + 'px';
      pop.classList.add('up');
    } else if (r.bottom + 6 + pr.height > vh - 8) {
      pop.style.top = Math.max(8, Math.round(vh - 8 - pr.height)) + 'px';
    }
    pr = pop.getBoundingClientRect();
    /* 右边溢出 → 往左推（贴边 8px） */
    if (pr.left < 8) {
      pop.style.left = '8px';
    } else if (pr.right > vw - 8) {
      pop.style.left = Math.max(8, Math.round(vw - 8 - pr.width)) + 'px';
    }
    /* 学菜单原点绽放：原点对准触发面靠下（向上翻则靠上）且略偏左的触发位置，clamp 进浮层矩形 */
    pr = pop.getBoundingClientRect();
    var isUp = pop.classList.contains('up');
    var ax = r.left + Math.min(24, r.width * 0.5);
    var ay = isUp ? r.top : r.bottom;
    /* 基础态带 scale(.97)，transform-origin 取布局本地坐标（L = offsetLeft/offsetTop，不动点即 L+u） */
    var lw = pop.offsetWidth || pr.width, lh = pop.offsetHeight || pr.height;
    var bx = (pop.offsetParent === null) ? pop.offsetLeft : pr.left;
    var by = (pop.offsetParent === null) ? pop.offsetTop : pr.top;
    var ox = Math.max(0, Math.min(lw, ax - bx));
    var oy = Math.max(0, Math.min(lh, ay - by));
    pop.style.transformOrigin = Math.round(ox) + 'px ' + Math.round(oy) + 'px';
  }

  function syncActiveDesc() {
    if (!pop || !openSel) return;
    var face = openSel.__csel.face;
    var ok = actIdx >= 0 && actIdx < openSel.options.length;
    if (ok) face.setAttribute('aria-activedescendant', openSel.__csel.optPrefix + actIdx);
    else face.removeAttribute('aria-activedescendant');
  }

  function updatePopSelection(sel) {
    if (!pop || !sel) return;
    var items = pop.querySelectorAll('.csel-opt');
    for (var k = 0; k < items.length; k++) {
      var on = k === sel.selectedIndex;
      items[k].classList.toggle('sel', on);
      items[k].setAttribute('aria-selected', on ? 'true' : 'false');
    }
  }

  function markAct(i) {
    if (!pop) return;
    var items = pop.querySelectorAll('.csel-opt');
    if (i < 0 || i >= items.length) return;
    actIdx = i;
    for (var k = 0; k < items.length; k++) items[k].classList.toggle('active', k === i);
    syncActiveDesc();
  }

  /** 只动浮层自己的 scrollTop，不碰页面滚动。 */
  function popScrollTo(el) {
    if (!pop || !el) return;
    var h = pop.clientHeight, top = el.offsetTop, eh = el.offsetHeight;
    if (top < pop.scrollTop) pop.scrollTop = top - 4;
    else if (top + eh > pop.scrollTop + h) pop.scrollTop = top + eh - h + 4;
  }

  function scrollAct() {
    var items = pop.querySelectorAll('.csel-opt');
    popScrollTo(items[actIdx]);
    markAct(actIdx);
  }

  function closePop(instant) {
    stopHostWatch();
    if (!pop) return;
    var p = pop, s = openSel;
    pop = null; openSel = null;
    if (s && s.__csel) {
      s.__csel.wrap.classList.remove('open');
      s.__csel.face.setAttribute('aria-expanded', 'false');
      s.__csel.face.removeAttribute('aria-activedescendant');
      s.__csel.face.classList.remove('is-focus');
    }
    p.classList.remove('on');
    var rm = false;
    try { rm = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { }
    if (instant || rm) { p.remove(); return; }
    /* 130ms 略长于 07-flows.css 中 .csel-pop 的 --t-fast（120ms）退场过渡 */
    closing = setTimeout(function () { p.remove(); closing = 0; }, 130);
  }

  function pick(sel, i) {
    if (!isFinite(i) || i < 0 || i >= sel.options.length) return;
    var opt = sel.options[i];
    if (!opt || opt.disabled) return;
    var changed = sel.selectedIndex !== i;
    sel.selectedIndex = i;
    syncFace(sel);
    if (changed) {
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    closePop();
    if (sel.__csel) sel.__csel.face.focus();
  }

  /* ---------------- 键盘 ---------------- */
  function findEnabled(sel, start, dir) {
    var n = sel.options.length;
    for (var i = start; i >= 0 && i < n; i += dir) {
      if (sel.options[i] && !sel.options[i].disabled) return i;
    }
    return -1;
  }

  function typeAhead(sel, ch) {
    var n = sel.options.length;
    if (!n) return -1;
    var c = String(ch).toLowerCase();
    var start = actIdx >= 0 ? (actIdx + 1) % n : 0;
    for (var step = 0; step < n; step++) {
      var i = (start + step) % n;
      var o = sel.options[i];
      if (!o || o.disabled) continue;
      var t = String(o.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (t.charAt(0) === c) return i;
    }
    return -1;
  }

  function onFaceKey(e) {
    var sel = this.parentNode.querySelector('select');
    if (!sel) return;
    var n = sel.options.length;
    var k = e.key;
    if (!openSel) {
      if (k === 'Enter' || k === ' ' || k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        openPop(sel);
        if (k === 'ArrowUp') {
          var up = findEnabled(sel, Math.min(n - 1, sel.selectedIndex - 1), -1);
          if (up >= 0) markAct(up);
          if (pop) scrollAct();
        } else if (k === 'ArrowDown') {
          var dn = findEnabled(sel, Math.max(0, sel.selectedIndex), 1);
          if (dn >= 0) markAct(dn);
          scrollAct();
        } else scrollAct();
      }
      return;
    }
    if (k === 'Escape') { e.preventDefault(); closePop(); return; }
    if (k === 'Tab') { closePop(); return; }
    if (k === 'Enter' || k === ' ') { e.preventDefault(); pick(sel, actIdx); return; }
    if (k === 'Home') {
      e.preventDefault();
      var h = findEnabled(sel, 0, 1);
      if (h >= 0) { markAct(h); scrollAct(); }
      return;
    }
    if (k === 'End') {
      e.preventDefault();
      var en = findEnabled(sel, n - 1, -1);
      if (en >= 0) { markAct(en); scrollAct(); }
      return;
    }
    if (k === 'ArrowDown') {
      e.preventDefault();
      var nd = findEnabled(sel, actIdx + 1 < 0 ? 0 : actIdx + 1, 1);
      if (nd >= 0) { markAct(nd); scrollAct(); }
      return;
    }
    if (k === 'ArrowUp') {
      e.preventDefault();
      var pu = findEnabled(sel, actIdx < 0 ? n - 1 : actIdx - 1, -1);
      if (pu >= 0) { markAct(pu); scrollAct(); }
      return;
    }
    if (k && k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      var hit = typeAhead(sel, k);
      if (hit >= 0) { e.preventDefault(); markAct(hit); scrollAct(); }
      return;
    }
  }

  /* 点空白 / 滚轮 / 改窗口大小 → 收起（浮层是 fixed，不收起会飘走） */
 /* ★ 点浮层外面**只关下拉，不许穿透**。
     以前只 closePop()，mousedown 继续往下走、紧跟着的 click 也照发 ——
     下拉开着时点「保存」会同时关掉下拉 + 按下按钮，人根本来不及看选的是什么。
     这里 mousedown 先吃掉，并给紧跟的那记 click 打一个 400ms 的窗口期一起吃掉。 */
  var eatClickUntil = 0;
  function dismissOutside(e) {
    if (!pop) return;
    if (pop.contains(e.target)) return;
    if (openSel && openSel.__csel && openSel.__csel.face.contains(e.target)) return;
    closePop();
    eatClickUntil = Date.now() + 400;
    e.stopPropagation();
    if (e.cancelable) e.preventDefault();
  }
  document.addEventListener('mousedown', dismissOutside, true);
  document.addEventListener('touchstart', dismissOutside, { capture: true, passive: false });
  window.addEventListener('click', function (e) {
    if (!eatClickUntil) return;
    var live = Date.now() < eatClickUntil;
    eatClickUntil = 0;
    if (!live) return;
    e.stopPropagation();
    e.preventDefault();
  }, true);
  window.addEventListener('resize', function () { closePop(); });
  window.addEventListener('blur', function () { closePop(); });
 /* ★ 浮层开着、焦点却不在那颗「按钮」上时，
     按 Esc 没人管 —— 外面那层面板关了，下拉还挂在页面上。
     这里在捕获阶段兜一层：只要浮层开着，Esc 一定先把它收掉。 */
  document.addEventListener('keydown', function (e) {
    if (!pop) return;
    if (e.key === 'Escape' || e.keyCode === 27) closePop();
  }, true);
  /* 同理：宿主面板被整块换掉（innerHTML / 移除）时，浮层是挂在 body 上的，
     不跟着走就变成"关不掉的幽灵"。宿主没了就直接收。 */
  window.CSELECT = window.CSELECT || {};
  window.CSELECT.closeAll = function () { closePop(true); };
  document.addEventListener('scroll', function (e) {
    if (pop && pop.contains(e.target)) return;   // 浮层自己滚不算
    closePop();
  }, { capture: true, passive: true });

  /* ---------------- 自动挂载 ---------------- */
  function scanAll(root) {
    var list = (root || document).querySelectorAll('select');
    for (var i = 0; i < list.length; i++) {
      if (list[i].closest && list[i].closest('[data-csel-off]')) continue;
      enhance(list[i]);
    }
  }

  function watchDynamicSelects() {
    if (!window.MutationObserver || !document.body) return;
    var pending = false;
    var syncQueue = [];
    var obs = new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var tgt = recs[i].target;
        if (tgt && tgt.tagName === 'SELECT' && tgt.__csel && syncQueue.indexOf(tgt) < 0) {
          syncQueue.push(tgt);
        }
        var added = recs[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (!n || n.nodeType !== 1) continue;
          if ((n.tagName === 'SELECT' && !n.dataset.csel) || (n.querySelector && n.querySelector('select:not([data-csel])'))) {
            pending = true;
          }
        }
      }
      if (pending || syncQueue.length) {
        queueMicrotask(function () {
          if (pending) {
            pending = false;
            scanAll(document);
          }
          if (syncQueue.length) {
            var list = syncQueue.splice(0);
            for (var k = 0; k < list.length; k++) syncFace(list[k]);
          }
        });
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  function boot() {
    scanAll(document);
    watchDynamicSelects();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else boot();

  /* 给别的脚本留个手动刷新与按容器挂载入口（替代全文档 MutationObserver） */
  window.CSELECT.enhance = scanAll;
  window.MHSELECT = window.CSELECT;
  window.CSELECT.sync = function (id) {
    var s = id ? document.getElementById(id) : null;
    if (s) syncFace(s);
    else scanAll(document);
  };
})();
