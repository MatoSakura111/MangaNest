/**
 * Unified Settings Interaction (shared by Desktop & Web).
 *
 * `#tab-set` layout is statically baked into `index.html`; this script only
 * binds sub-tab switching, fold state, and desktop/web reset actions.
 * `<select>` dropdowns are handled solely by `ui-select.js` (`window.CSELECT`).
 */
(function (root) {
  'use strict';

  function byId(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  /* 开关旁重复的「开启 / 启用」文字节点：删掉。
     只删纯文本节点或纯文字 <span>（不含任何子元素），且 trim 后严格等于「开启」或「启用」；
     不碰 checkbox，也不碰业务说明文字。 */
  var SWITCH_TEXT_RE = /^(开启|启用)$/;
  function cleanSwitchTextNodes(rootEl) {
    var scope = rootEl || (typeof document !== 'undefined' ? document : null);
    if (!scope || !scope.querySelectorAll) return;
    var labels = scope.querySelectorAll('#tab-set label.check');
    for (var i = 0; i < labels.length; i++) {
      var kids = labels[i].childNodes;
      for (var j = kids.length - 1; j >= 0; j--) {
        var node = kids[j];
        if (node.nodeType === 3) {
          if (SWITCH_TEXT_RE.test(String(node.textContent || '').trim())) {
            node.parentNode.removeChild(node);
          }
        } else if (node.nodeType === 1 && node.tagName !== 'INPUT' && node.tagName !== 'SL-SWITCH' && !node.children.length) {
          if (SWITCH_TEXT_RE.test(String(node.textContent || '').trim())) {
            node.parentNode.removeChild(node);
          }
        }
      }
    }
  }

  /* 设置页折叠控件：不用 ::details-content（重复开合会退化成瞬移），直接对内容元素做
     height + 内边距过渡；展开时把面板顶部平滑送进视野，收起时平滑回原滚动位置。 */
  var FOLD_ZERO = { height: 0, pt: '0px', pb: '0px', bt: '0px', bb: '0px' };
  function foldScroller(det) {
    var sc = det && det.closest ? det.closest('main') : null;
    if (!sc && document.querySelector) sc = document.querySelector('.stage > main') || document.querySelector('main');
    return sc || null;
  }
  var FOLD_MS = 200;
  function foldBezier(x1, y1, x2, y2) {
    function axis(a1, a2, t) {
      return 3 * (1 - t) * (1 - t) * t * a1 + 3 * (1 - t) * t * t * a2 + t * t * t;
    }
    return function (x) {
      var lo = 0, hi = 1, t = x;
      for (var i = 0; i < 10; i++) {
        var xt = axis(x1, x2, t);
        if (Math.abs(xt - x) < 1e-4) break;
        if (xt < x) lo = t; else hi = t;
        t = (lo + hi) / 2;
      }
      return axis(y1, y2, t);
    };
  }
  var foldEase = foldBezier(.25, .1, .25, 1);
  function foldCancelScroll(det) {
    if (det._foldScrollRaf && root.cancelAnimationFrame) {
      try { root.cancelAnimationFrame(det._foldScrollRaf); } catch (e) { }
    }
    det._foldScrollRaf = 0;
  }
  function foldScrollTween(det, sc, top, reduced) {
    if (!sc || top == null) return;
    var target = Math.max(0, Math.round(top));
    var from = sc.scrollTop || 0;
    foldCancelScroll(det);
    if (reduced || Math.abs(target - from) < 1 || typeof root.requestAnimationFrame !== 'function') {
      try { sc.scrollTop = target; } catch (e) { }
      return;
    }
    var start = -1;
    var step = function (ts) {
      if (!det._foldScrollRaf) return;
      if (start < 0) start = ts;
      var p = Math.min(1, (ts - start) / FOLD_MS);
      sc.scrollTop = from + (target - from) * foldEase(p);
      if (p < 1) det._foldScrollRaf = root.requestAnimationFrame(step);
      else { det._foldScrollRaf = 0; sc.scrollTop = target; }
    };
    det._foldScrollRaf = root.requestAnimationFrame(step);
  }
  function foldComfortTop(det, sc) {
    if (!sc || !det.getBoundingClientRect || !sc.getBoundingClientRect) return null;
    var dr = det.getBoundingClientRect(), sr = sc.getBoundingClientRect();
    return sc.scrollTop + dr.top - sr.top - 12;
  }
  function foldContent(det) {
    if (!det || !det.querySelector) return null;
    var body = det.querySelector(':scope > .ws-fold-body');
    if (body) return body;
    var kids = det.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].tagName && kids[i].tagName.toUpperCase() !== 'SUMMARY') return kids[i];
    }
    return null;
  }
  function foldBox(el) {
    var cs = null;
    try { cs = root.getComputedStyle ? root.getComputedStyle(el) : null; } catch (e) { }
    var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return {
      height: Math.max(0, Math.round((r && r.height) || 0)),
      pt: cs && cs.paddingTop || '0px',
      pb: cs && cs.paddingBottom || '0px',
      bt: cs && cs.borderTopWidth || '0px',
      bb: cs && cs.borderBottomWidth || '0px'
    };
  }
  function foldApply(el, box) {
    el.style.height = box.height + 'px';
    el.style.paddingTop = box.pt;
    el.style.paddingBottom = box.pb;
    el.style.borderTopWidth = box.bt;
    el.style.borderBottomWidth = box.bb;
  }
  function foldClear(el) {
    el.style.height = '';
    el.style.paddingTop = '';
    el.style.paddingBottom = '';
    el.style.borderTopWidth = '';
    el.style.borderBottomWidth = '';
  }
  function foldCancel(det) {
    var a = det._foldAnim;
    if (!a) return;
    det._foldAnim = null;
    if (a.timer) clearTimeout(a.timer);
    if (a.end) a.el.removeEventListener('transitionend', a.end);
  }
  function foldSettle(det) {
    if (!det) return;
    var closing = det.classList.contains('ws-fold-closing');
    foldCancel(det);
    foldCancelScroll(det);
    var content = foldContent(det);
    if (content) { content.classList.remove('mh-fold-anim'); foldClear(content); }
    if (closing) {
      det.classList.remove('ws-fold-closing');
      det.removeAttribute('open');
      det._foldReturnScroll = null;
    }
  }
  function foldSweep(tabSet) {
    if (!tabSet || !tabSet.querySelectorAll) return;
    var list = tabSet.querySelectorAll('details.ws-fold, details.exp');
    for (var i = 0; i < list.length; i++) foldSettle(list[i]);
  }
  function foldAnimate(det, content, fromBox, toBox, onDone) {
    foldCancel(det);
    content.classList.remove('mh-fold-anim');
    foldApply(content, fromBox);
    void content.offsetHeight;
    content.classList.add('mh-fold-anim');
    foldApply(content, toBox);
    var finish = function (e) {
      if (e && (e.target !== content || e.propertyName !== 'height')) return;
      foldCancel(det);
      content.classList.remove('mh-fold-anim');
      foldClear(content);
      if (onDone) onDone();
    };
    var a = { el: content, end: finish, timer: 0 };
    a.timer = setTimeout(finish, 320);
    det._foldAnim = a;
    content.addEventListener('transitionend', finish);
  }
  /* 展开一个折叠块（含「收起动画进行中反向展开」）：复用同一套 height 过渡与滚动同步。 */
  function revealFold(det) {
    var sc = foldScroller(det);
    var reduced = !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
    var content = foldContent(det);
    if (det.classList.contains('ws-fold-closing')) {
      det.classList.remove('ws-fold-closing');
      if (!content) return;
      foldScrollTween(det, sc, foldComfortTop(det, sc), reduced);
      if (reduced) {
        foldCancel(det);
        content.classList.remove('mh-fold-anim');
        foldClear(content);
        return;
      }
      var fromClose = foldBox(content);
      var fullBox = det._foldFull || fromClose;
      foldAnimate(det, content, fromClose, fullBox, null);
      return;
    }
    if (sc) det._foldReturnScroll = sc.scrollTop || 0;
    det.setAttribute('open', '');
    if (reduced || !content) {
      if (content) { foldCancel(det); content.classList.remove('mh-fold-anim'); foldClear(content); }
      foldScrollTween(det, sc, foldComfortTop(det, sc), reduced);
      return;
    }
    var openFull = foldBox(content);
    det._foldFull = openFull;
    foldScrollTween(det, sc, foldComfortTop(det, sc), false);
    foldAnimate(det, content, FOLD_ZERO, openFull, null);
  }

  /* 折叠摘要里的 checkbox 归一：input 本身，或 label.cacheall 包住的 input；其余控件返回 null。 */
  function controlCheckbox(ctrl) {
    if (!ctrl) return null;
    var tag = ctrl.tagName ? String(ctrl.tagName).toUpperCase() : '';
    if (tag === 'INPUT') return ctrl;
    var allLabel = ctrl.closest ? ctrl.closest('label.cacheall') : null;
    if (allLabel && allLabel.querySelector) return allLabel.querySelector('input');
    return null;
  }

  function bindFoldAnimation(tabSet) {
    if (tabSet.__mhFoldBound) return;
    tabSet.__mhFoldBound = true;
    tabSet.addEventListener('click', function (ev) {
      var sum = ev.target && ev.target.closest ? ev.target.closest('summary') : null;
      if (!sum || !tabSet.contains(sum)) return;
      var det = sum.parentElement;
      if (!det || !det.matches || !(det.matches('details.ws-fold') || det.matches('details.exp'))) return;
      var ctrl = ev.target && ev.target.closest ? ev.target.closest('button,input,label,select,textarea,a') : null;
      if (ctrl && sum.contains(ctrl)) {
        /* summary 内交互控件：浏览器不会自动 toggle details（这里 preventDefault 只为挡住
           原生 toggle 免双重触发，不影响控件自身的 click 监听）。控件本就是给下方内容服务的，
           所以未展开时先复用同一套折叠展开逻辑把它展开，再让控件自身行为正常执行。 */
        ev.preventDefault();
        if (!det.hasAttribute('open') || det.classList.contains('ws-fold-closing')) revealFold(det);
        /* 复选框/全选标签：原生 label→input 已被 preventDefault 取消，这里补一次切换，
           点标签与直接点框都只切换一次（不重复触发），并派发 change 走既有同步逻辑。 */
        var cb = controlCheckbox(ctrl);
        if (cb && !cb.disabled) {
          cb.checked = !cb.checked;
          if (typeof root.Event === 'function' && cb.dispatchEvent) {
            cb.dispatchEvent(new root.Event('change', { bubbles: true }));
          } else if (typeof cb.onchange === 'function') {
            cb.onchange();
          }
        }
        return;
      }
      ev.preventDefault();
      if (det.classList.contains('ws-fold-closing')) {
        revealFold(det);
        return;
      }
      var sc = foldScroller(det);
      var reduced = !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
      var content = foldContent(det);
      if (det.hasAttribute('open')) {
        if (det._foldReturnScroll != null) foldScrollTween(det, sc, det._foldReturnScroll, reduced);
        if (reduced || !content) {
          foldCancel(det);
          det.removeAttribute('open');
          if (content) { content.classList.remove('mh-fold-anim'); foldClear(content); }
          det._foldReturnScroll = null;
          return;
        }
        det.classList.add('ws-fold-closing');
        var closingFrom = foldBox(content);
        foldAnimate(det, content, closingFrom, FOLD_ZERO, function () {
          det.classList.remove('ws-fold-closing');
          det.removeAttribute('open');
          det._foldReturnScroll = null;
        });
      } else {
        revealFold(det);
      }
    });
  }

  function buildSettingsRedesign() {
    var tabSet = byId('tab-set');
    if (!tabSet || tabSet.dataset.wsBound === '1') return;
    tabSet.dataset.wsBound = '1';
    bindFoldAnimation(tabSet);
    /* 离开设置页时把进行中的折叠动画收口，回到设置页时重新确认绑定并清掉残留过渡态，
       保证切页往返后开合/滚动效果仍然有效。 */
    try {
      root.addEventListener('mh:tableave', function (ev) {
        if (ev && ev.detail && ev.detail.from === 'set') foldSweep(tabSet);
      });
      root.addEventListener('mh:tabchange', function (ev) {
        if (!ev || ev.detail !== 'set') return;
        bindFoldAnimation(tabSet);
        foldSweep(tabSet);
      });
    } catch (e) { }

    var nav = tabSet.querySelector('.ws-nav');
    var tabBtns = Array.prototype.slice.call(tabSet.querySelectorAll('.ws-tab[data-ws-tab]'));
    var panes = Array.prototype.slice.call(tabSet.querySelectorAll('.ws-pane[data-ws-pane]'));

    var aniScanNow = byId('wsAniScanNow');
    if (aniScanNow) {
      aniScanNow.onclick = async function () {
        aniScanNow.disabled = true;
        try {
          await root.post('/api/anime/scan', { why: '设置页重扫' });
          if (typeof root.ANI_RELOAD === 'function') await root.ANI_RELOAD();
          if (typeof root.toast === 'function') root.toast('动画库已重新扫描');
        } catch (e) {
          if (typeof root.toast === 'function') root.toast('扫描失败：' + ((e && e.message) || e), 4500);
        } finally {
          aniScanNow.disabled = false;
        }
      };
    }

    var githubBtn = byId('openGithubRepo');
    if (githubBtn && !githubBtn.__mhGithubBound) {
      githubBtn.__mhGithubBound = true;
      githubBtn.onclick = function () {
        if (typeof root.openExternal === 'function') {
          root.openExternal('https://github.com/MatoSakura111/MangaNest');
        }
      };
    }

    var reauthBtn = byId('mhReauthBtn');
    if (reauthBtn) {
      reauthBtn.onclick = async function () {
        if (!root.MHWEB || !root.MHWEB.vfs) return;
        reauthBtn.disabled = true;
        try {
          var n = await root.MHWEB.vfs.reauthorizeAll();
          if (typeof root.toast === 'function') {
            root.toast(n > 0 ? ('已恢复 ' + n + ' 个本地目录授权') : '当前没有待恢复授权的目录');
          }
          if (n > 0 && typeof root.loadLibrary === 'function') root.loadLibrary(true);
        } finally {
          reauthBtn.disabled = false;
        }
      };
    }

    var isWeb = !!(document.body && document.body.classList.contains('mh-web')) || typeof window.MHWEB === 'object';
    var webResetBtn = byId('webResetBtn');
    var resetTitle = byId('wsResetTitle');
    var resetDesc = byId('wsResetDesc');
    if (isWeb) {
      if (resetTitle) resetTitle.textContent = '初始化网页数据';
      if (resetDesc) resetDesc.textContent = '彻底清空本机浏览器配置、目录授权、进度与离线缓存，恢复首次访问状态';
    } else if (webResetBtn && !webResetBtn.__mhDesktopResetBound) {
      webResetBtn.textContent = '初始化';
      webResetBtn.__mhDesktopResetBound = true;
      webResetBtn.onclick = async function () {
        var msg = '确定初始化？\n\n将清空前端本地缓存与界面状态并重新加载。';
        var ok = typeof window.appConfirm === 'function' ? await window.appConfirm(msg, { danger: true }) : true;
        if (!ok) return;
        webResetBtn.disabled = true;
        webResetBtn.textContent = '正在初始化…';
        try { localStorage.clear(); } catch (e) { }
        try { sessionStorage.clear(); } catch (e) { }
        try {
          if (typeof caches !== 'undefined' && caches.keys) {
            var ks = await caches.keys();
            await Promise.all(ks.map(function (k) { return caches.delete(k).catch(function () { }); }));
          }
        } catch (e) { }
        location.reload();
      };
    }

    var loadedWs = {};
    var dataHealthRefresh = byId('dataHealthRefresh');
    var lastWsTab = '';
    var wsOrder = tabBtns.map(function (b) { return b.getAttribute('data-ws-tab'); });
    /* 页内标签切换：纯 translateX 滑入（不写 opacity，避免透明底透出白光/残影）；
       时长与曲线对齐 --t-mid / --ease-out (cubic-bezier(.16,1,.3,1))，reduced-motion 直接落位。 */
    function slidePaneX(el, dir) {
      if (!el || typeof el.animate !== 'function') return;
      var reduce = false;
      try { reduce = !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { }
      if (reduce) return;
      try {
        if (el.__wsSlideAnim && el.__wsSlideAnim.cancel) el.__wsSlideAnim.cancel();
        el.__wsSlideAnim = el.animate([
          { transform: 'translateX(' + (dir < 0 ? -24 : 24) + 'px)' },
          { transform: 'translateX(0px)' }
        ], { duration: 240, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'none' });
      } catch (e) { }
    }
    function loadOnce(key, fn) {
      if (loadedWs[key]) return;
      loadedWs[key] = true;
      try { fn(); } catch (e) { }
    }
    function activateTab(key) {
      var prevTab = lastWsTab;
      lastWsTab = key;
      tabBtns.forEach(function (b) {
        var on = b.getAttribute('data-ws-tab') === key;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      var shownPane = null;
      panes.forEach(function (p) {
        var on = p.getAttribute('data-ws-pane') === key;
        p.classList.toggle('on', on);
        p.hidden = !on;
        if (on) shownPane = p;
      });
      try { if (nav && root.SEG && root.SEG.sync) root.SEG.sync(nav); } catch (e) { }
      /* 面板与滑块同向：向右切页签内容从右侧轻入，向左反之；首次激活不播。 */
      if (shownPane && prevTab && prevTab !== key) {
        var a = wsOrder.indexOf(prevTab), b2 = wsOrder.indexOf(key);
        slidePaneX(shownPane, b2 >= a ? 1 : -1);
      }
      if (key === 'anime') loadOnce('anime', function () { if (root.MHANIME_SETTINGS && root.MHANIME_SETTINGS.load) root.MHANIME_SETTINGS.load(); });
      if (key === 'remote') loadOnce('remote', function () { if (typeof root.MH_PAINT_WEBDAV === 'function') root.MH_PAINT_WEBDAV(); });
      if (key === 'maint') loadOnce('maint', function () { if (root.MHCACHE && root.MHCACHE.reload) root.MHCACHE.reload(); });
      if (key === 'backup') loadOnce('backup', function () { if (dataHealthRefresh && typeof dataHealthRefresh.onclick === 'function') dataHealthRefresh.onclick(); });
    }

    tabBtns.forEach(function (b) {
      b.onclick = function () { activateTab(b.getAttribute('data-ws-tab')); };
    });

    try {
      var obs = new MutationObserver(function () {
        if (tabSet.classList.contains('active') && nav && root.SEG && root.SEG.sync) {
          root.SEG.sync(nav);
        }
      });
      obs.observe(tabSet, { attributes: true, attributeFilter: ['class'] });
    } catch (e) { }

    /* 设置页静态/动态开关旁冗余文字清理 + 子页重渲染兜底（rAF 合并节流，只删文本不改属性） */
    cleanSwitchTextNodes(tabSet);
    try {
      var cleanRaf = 0;
      var textObs = new MutationObserver(function (muts) {
        var hasAdded = false;
        for (var m = 0; m < muts.length; m++) {
          if (muts[m].addedNodes && muts[m].addedNodes.length) { hasAdded = true; break; }
        }
        if (!hasAdded || cleanRaf) return;
        cleanRaf = requestAnimationFrame(function () {
          cleanRaf = 0;
          cleanSwitchTextNodes(tabSet);
        });
      });
      textObs.observe(tabSet, { childList: true, subtree: true });
    } catch (e) { }
  }

  root.MHSET_REDESIGN = buildSettingsRedesign;
  if (root.MHWEB) root.MHWEB.buildSettingsRedesign = buildSettingsRedesign;
})(typeof globalThis !== 'undefined' ? globalThis : window);
