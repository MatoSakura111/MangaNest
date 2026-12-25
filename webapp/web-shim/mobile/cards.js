/**
 * MangaNest Web Mobile — Card decoration, native lightweight card menu (synthetic `contextmenu`),
 * touch/long-press interception, silent on-tap local authorization, and single-tap episode play.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  function decorateCard(cell) {
    if (!cell || cell.nodeType !== 1 || !cell.classList || !cell.classList.contains('thumbcell')) return;
    var oldMore = cell.querySelector(':scope > .mh-card-more');
    if (oldMore) oldMore.remove();
    if (cell.classList.contains('oncell')) {
      var favBtn = cell.querySelector('.tchover .onfav.on');
      var badge = cell.querySelector(':scope > .mh-card-fav');
      if (favBtn && !badge) {
        badge = document.createElement('span');
        badge.className = 'mh-card-fav';
        badge.setAttribute('aria-hidden', 'true');
        badge.appendChild(M.icon('starFilled'));
        cell.appendChild(badge);
      } else if (!favBtn && badge) {
        badge.remove();
      }
    }
  }

  function decorateContainer(rootEl) {
    if (!rootEl || !M.isMobileNow()) return;
    var cells = rootEl.querySelectorAll('.thumbcell');
    for (var i = 0; i < cells.length; i += 1) decorateCard(cells[i]);
  }

  function decorateAllCards() {
    decorateContainer(document.getElementById('libContent'));
    decorateContainer(document.getElementById('aniBody'));
    decorateContainer(document.getElementById('onlinePane'));
  }

  /* 卡片菜单/直达工具在 cards-sheet.js，经共享上下文 C 挂回。 */
  var C = { root: root, MHWEB: MHWEB, M: M, decorateCard: decorateCard, decorateContainer: decorateContainer,
      decorateAllCards: decorateAllCards, openCardSheet: openCardSheet,
      bindContainerInteractions: bindContainerInteractions,
      bindMobileResumeAndDetailErgonomics: bindMobileResumeAndDetailErgonomics };
  Object.assign(C, window.MHCARDS_SHEET(C));
  var openBookWithOnDemandAuth = C.openBookWithOnDemandAuth,
      triggerAnimeAction = C.triggerAnimeAction;

  var LEGACY_COMPACT_CLASS = 'mh-rr-' + 'compact';
  var onlineCardMenu = null;

  function withNativeNav(targetEl) {
    if (!targetEl) return;
    M.state.mhMenuNativeClick = true;
    try {
      targetEl.click();
    } finally {
      setTimeout(function () { M.state.mhMenuNativeClick = false; }, 0);
    }
  }

  function addOnlineMenuBtn(m, key, label) {
    var b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('data-mhon-act', key);
    b.textContent = label;
    m.appendChild(b);
    return b;
  }

  function runOnlineCardMenuAction(cell, act) {
    if (cell.classList && cell.classList.contains('stripcell')) {
      if (act === 'detail') {
        triggerAnimeAction(cell, 'detail');
        return;
      }
      if (act === 'copy') {
        var name = cell.getAttribute('data-sname') || '';
        var nav = root.navigator;
        if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
          nav.clipboard.writeText(name).then(function () {
            if (typeof root.toast === 'function') root.toast('已复制番名');
          }, function () {
            if (typeof root.toast === 'function') root.toast('复制失败');
          });
        } else if (typeof root.toast === 'function') {
          root.toast(name || '无法复制');
        }
      }
      return;
    }
    if (act === 'detail') { withNativeNav(cell); return; }
    if (act === 'read') {
      var readBtn = cell.querySelector ? cell.querySelector('[data-read]') : null;
      if (readBtn) withNativeNav(readBtn);
      return;
    }
    if (act === 'fav') {
      var favBtn = cell.querySelector ? cell.querySelector('[data-fav]') : null;
      if (favBtn) withNativeNav(favBtn);
      return;
    }
  }

  function closeOnlineCardMenu() {
    var m = document.getElementById('aniCtx') || onlineCardMenu;
    if (!m) return;
    if (root.MHMOTION && typeof root.MHMOTION.hideMenu === 'function') root.MHMOTION.hideMenu(m);
    m.classList.remove('show');
    m.__mhOnlineCell = null;
  }

  function ensureOnlineCardMenu() {
    var m = document.getElementById('aniCtx') || onlineCardMenu;
    if (!m) {
      m = document.createElement('div');
      m.className = 'ctxmenu';
      m.id = 'aniCtx';
      document.body.appendChild(m);
    }
    onlineCardMenu = m;
    if (!m.__mhOnlineMenuBound) {
      m.__mhOnlineMenuBound = true;
      m.addEventListener('click', function (ev) {
        var target = ev.target && ev.target.closest ? ev.target.closest('[data-mhon-act]') : null;
        if (!target) return;
        var act = target.getAttribute('data-mhon-act');
        var cell = m.__mhOnlineCell;
        if (ev.preventDefault) ev.preventDefault();
        if (ev.stopPropagation) ev.stopPropagation();
        if (M.state) M.state.suppressClickUntil = 0;
        closeOnlineCardMenu();
        if (!cell || !act) return;
        runOnlineCardMenuAction(cell, act);
      });
    }
    return m;
  }

  function openOnlineCardMenu(cell, clientX, clientY) {
    if (!cell || !document.body) return;
    var m = ensureOnlineCardMenu();
    var openMenus = document.querySelectorAll ? document.querySelectorAll('.ctxmenu.show') : [];
    for (var i = 0; i < openMenus.length; i += 1) {
      if (openMenus[i] !== m) openMenus[i].classList.remove('show');
    }
    m.__mhOnlineCell = cell;
    while (m.children && m.children.length) m.removeChild(m.children[0]);
    m.style.left = '';
    m.style.top = '';
    if (cell.classList && cell.classList.contains('stripcell')) {
      addOnlineMenuBtn(m, 'detail', '查看详情');
      addOnlineMenuBtn(m, 'copy', '复制番名');
    } else {
      addOnlineMenuBtn(m, 'detail', '打开详情');
      var readBtn = cell.querySelector ? cell.querySelector('[data-read]') : null;
      if (readBtn) addOnlineMenuBtn(m, 'read', '开始阅读');
      var favBtn = cell.querySelector ? cell.querySelector('[data-fav]') : null;
      if (favBtn) {
        var favLabel = favBtn.getAttribute('title') || String(favBtn.textContent || '').trim() || '收藏';
        addOnlineMenuBtn(m, 'fav', favLabel);
      }
    }
    if (root.MHMOTION && typeof root.MHMOTION.showMenu === 'function') root.MHMOTION.showMenu(m);
    m.classList.add('show');
  }

  /* 合成 contextmenu = 原生轻量管理菜单（桌面 chrome 已有 contextmenu 委托），不再弹底部下栏。
     .oncell / .stripcell 没有原生 contextmenu 监听，直接复用 #aniCtx 轻菜单壳展示可执行项。 */
  function dispatchCardMenu(cell, clientX, clientY) {
    if (!cell) return;
    if (cell.matches && (cell.matches('.oncell') || cell.matches('.stripcell'))) {
      openOnlineCardMenu(cell, clientX, clientY);
      return;
    }
    try {
      cell.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: clientX || 0,
        clientY: clientY || 0,
      }));
    } catch (e) { }
  }

  function openCardSheet(cell, kind) {
    if (!cell) return;
    var x = 0;
    var y = 0;
    if (typeof cell.getBoundingClientRect === 'function') {
      var r = cell.getBoundingClientRect();
      if (r) {
        x = Math.round((r.left || 0) + (r.width || 0) / 2);
        y = Math.round((r.top || 0) + (r.height || 0) / 2);
      }
    }
    if (cell.matches && cell.matches('.oncell')) {
      openOnlineCardMenu(cell, x, y);
      return;
    }
    dispatchCardMenu(cell, x, y);
  }

  function isInnerButton(target, cell) {
    return !!(target && target.closest && target.closest('button, input, a, [data-more]')
      && target.closest('button, input, a, [data-more]') !== cell);
  }

  /* 长按菜单已弹出后，手指抬起产生的那一次 click 必须无条件吞掉：
     窗口从长按触发起算会漏掉「按住超过 450ms 才松手」的情况。 */
  function bindLongPressClickGuard() {
    if (typeof document === 'undefined' || document.__mhLpClickGuardBound) return;
    document.__mhLpClickGuardBound = true;
    document.addEventListener('click', function (ev) {
      var st = M.state;
      if (!st || !st.longPressGuard) return;
      st.longPressGuard = false;
      if (ev.preventDefault) ev.preventDefault();
      if (ev.stopPropagation) ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    }, true);
  }

  function bindNativeContextMenuGuard() {
    if (typeof document === 'undefined' || document.__mhNativeCtxGuardBound) return;
    document.__mhNativeCtxGuardBound = true;
    document.addEventListener('contextmenu', function (ev) {
      if (!M.isMobileNow()) return;
      if (ev && ev.isTrusted === false) return;
      var t = ev && ev.target;
      if (!t || !t.closest) return;
      if (t.closest('a, input, textarea, select')) return;
      if (!t.closest('.thumbcell, .anicell, .oncell, .librow, .rrcard, .anircard, .stripcell')) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
    }, true);
  }

  function bindContainerInteractions(containerId, kind) {
    var state = M.state;
    var box = document.getElementById(containerId);
    if (!box || box.__mhMobileBound) return;
    box.__mhMobileBound = true;
    bindLongPressClickGuard();
    bindNativeContextMenuGuard();

    var lpTimer = 0;
    var lpStartX = 0;
    var lpStartY = 0;
    var lpCell = null;

    function cancelLP() {
      if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; }
      lpCell = null;
    }

    box.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow()) return;
      state.longPressGuard = false;
      if (!ev.touches || ev.touches.length !== 1) { cancelLP(); return; }
      var t = ev.target;
      var cell = t && t.closest ? t.closest('.thumbcell, .librow, .anicell, .oncell') : null;
      if (!cell) return;
      /* 只有 cell 内部的小按钮/输入框/链接才跳过长按；卡片本身是 <button> 不跳。 */
      if (isInnerButton(t, cell)) return;
      lpStartX = ev.touches[0].clientX;
      lpStartY = ev.touches[0].clientY;
      cancelLP();
      lpCell = cell;
      lpTimer = setTimeout(function () {
        lpTimer = 0;
        var targetCell = lpCell;
        lpCell = null;
        if (!targetCell || !targetCell.isConnected || !M.isMobileNow()) return;
        state.suppressClickUntil = Date.now() + 450;
        state.longPressGuard = true;
        M.vibrateLight();
        dispatchCardMenu(targetCell, lpStartX, lpStartY);
      }, 450);
    }, { passive: true });

    box.addEventListener('touchmove', function (ev) {
      if (!lpTimer || !ev.touches || !ev.touches[0]) return;
      if (Math.abs(ev.touches[0].clientX - lpStartX) > 10 || Math.abs(ev.touches[0].clientY - lpStartY) > 10) {
        cancelLP();
      }
    }, { passive: true });

    box.addEventListener('touchend', cancelLP, { passive: true });
    box.addEventListener('touchcancel', cancelLP, { passive: true });

    box.addEventListener('click', function (ev) {
      if (!M.isMobileNow()) return;
      if (state.mhMenuNativeClick) return;
      if (state.suppressClickUntil && Date.now() < state.suppressClickUntil) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }

      if (kind === 'lib') {
        var rowMore = ev.target.closest && ev.target.closest('button[data-more]');
        if (rowMore) {
          var rCell = rowMore.closest('.librow, .thumbcell');
          if (rCell) {
            ev.preventDefault();
            ev.stopPropagation();
            var rect = typeof rowMore.getBoundingClientRect === 'function' ? rowMore.getBoundingClientRect() : null;
            dispatchCardMenu(rCell,
              rect ? Math.round((rect.left || 0) + (rect.width || 0) / 2) : 0,
              rect ? Math.round((rect.top || 0) + (rect.height || 0) / 2) : 0);
            return;
          }
        }
        if (ev.target.closest && ev.target.closest('input, label.chk, a, button')) return;
        var cell = ev.target.closest && ev.target.closest('.thumbcell, .librow');
        if (!cell) return;
        var id = cell.getAttribute('data-id');
        var book = root.LIB && typeof root.LIB.byId === 'function' ? root.LIB.byId(id) : null;
        if (!book) return;
        var selCount = (root.SEL && typeof root.SEL.size === 'number') ? root.SEL.size : (root.SEL && typeof root.SEL.size === 'function' ? root.SEL.size() : 0);
        if (selCount > 0) {
          ev.preventDefault();
          ev.stopPropagation();
          if (root.SEL && root.SEL.toggle) root.SEL.toggle(book.id);
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        openBookWithOnDemandAuth(book);
        return;
      }

      if (kind === 'anime') {
        if (ev.target.closest && ev.target.closest('input, label.chk, a, button')) return;
        var acell = ev.target.closest && ev.target.closest('.anicell, .librow[data-dir]');
        if (!acell) return;
        if (document.body.classList.contains('has-anisel')) {
          var cb = acell.querySelector('input[data-asel]');
          if (cb) { ev.preventDefault(); ev.stopPropagation(); cb.click(); }
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        triggerAnimeAction(acell, 'detail');
        return;
      }

      if (kind === 'online') {
        if (ev.target.closest && ev.target.closest('input, label.chk, a, button, [data-more]')) return;
        var ocell = ev.target.closest && ev.target.closest('.thumbcell, .oncell');
        if (!ocell) return;
        if (ocell.__mhTapBypass) { ocell.__mhTapBypass = false; return; }
        ev.preventDefault();
        ev.stopPropagation();
        ocell.__mhTapBypass = true;
        try {
          triggerAnimeAction(ocell, 'detail');
        } finally {
          ocell.__mhTapBypass = false;
        }
      }
    }, true);

    if (typeof MutationObserver !== 'undefined') {
      var moBusy = false;
      var moRaf = 0;
      var mo = new MutationObserver(function () {
        if (moBusy || !M.isMobileNow() || moRaf) return;
        var run = function () {
          moRaf = 0;
          if (moBusy || !M.isMobileNow()) return;
          moBusy = true;
          try {
            decorateContainer(box);
            if (kind === 'lib' && M.polishMobileEmptyStates) M.polishMobileEmptyStates();
            if (M.enhanceSearchInputs) M.enhanceSearchInputs();
            if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
          } finally {
            if (typeof mo.takeRecords === 'function') mo.takeRecords();
            moBusy = false;
          }
        };
        if (typeof requestAnimationFrame === 'function') moRaf = requestAnimationFrame(run);
        else run();
      });
      mo.observe(box, { childList: true, subtree: true });
    }
    if (M.isMobileNow()) {
      decorateContainer(box);
      if (M.polishMobileEmptyStates) M.polishMobileEmptyStates();
    }
  }

  function shouldTapPlayEpisode(interactiveEl, row, listSelecting, hasSelectedRow) {
    if (interactiveEl && interactiveEl !== row) return false;
    if (listSelecting || hasSelectedRow) return false;
    return true;
  }

  function clearLegacyResumeFold(box) {
    var legacyAll = box.querySelector ? box.querySelector('.mh-rr-all') : null;
    if (legacyAll && legacyAll.parentNode) legacyAll.parentNode.removeChild(legacyAll);
    box.classList.remove('mh-rr-expanded');
  }

  function clearLegacyResumeNodes(box, keepScroll) {
    if (!box || !box.children) return;
    for (var i = box.children.length - 1; i >= 0; i -= 1) {
      var ch = box.children[i];
      if (!ch || ch === keepScroll) continue;
      if (ch.classList && ch.classList.contains('rrtitle')) continue;
      var tag = String(ch.tagName || ch.tag || '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE') continue;
      box.removeChild(ch);
    }
  }

  /* 移除历史遗留的底部弹层标记/引用（只清理，不新建）。 */
  function clearLegacyRrSheet(box) {
    if (!box) return;
    if (box.classList) box.classList.remove('mh-rr-in-sheet');
    try { delete box.__mhRrCloseSheet; } catch (e) { }
  }

  function syncResumeView() {
    var box = document.getElementById('railResume');
    if (!box) return;
    clearLegacyResumeFold(box);
    var scroll = box.querySelector ? box.querySelector('.rrscroll') : null;
    clearLegacyResumeNodes(box, scroll);
    clearLegacyRrSheet(box);
    if (box.classList.contains(LEGACY_COMPACT_CLASS)) box.classList.remove(LEGACY_COMPACT_CLASS);
    if (!M.isMobileNow()) {
      box.dataset.mhResumeSig = '';
      return;
    }
    var cards = (scroll && typeof scroll.querySelectorAll === 'function')
      ? Array.prototype.slice.call(scroll.querySelectorAll('.rrcard'))
      : [];
    if (!cards.length) {
      box.dataset.mhResumeSig = '';
      return;
    }
    var firstC = cards[0];
    var first = firstC.getAttribute('data-ridx') || firstC.getAttribute('data-id') || '';
    for (var ci = 0; ci < cards.length; ci += 1) {
      if (cards[ci].classList) cards[ci].classList.add('mh-rz-card');
    }
    var sig = cards.length + '|' + first;
    /* 手机模式有卡：原 .rrcard 横向紧凑续播条直接可见（样式由 CSS 负责），不再构建单行入口/克隆弹层。 */
    if (box.dataset.mhResumeSig !== sig) box.dataset.mhResumeSig = sig;
  }

  function bindMobileResumeAndDetailErgonomics() {
    var state = M.state;
    if (typeof document === 'undefined' || document.__mhMobErgBound) return;
    document.__mhMobErgBound = true;
    bindLongPressClickGuard();
    bindNativeContextMenuGuard();

    // 1. Continue-watching: long-press any card -> native contextmenu menu; single tap resumes via rail-resume.js.
    var resumeBox = document.getElementById('railResume');
    if (resumeBox) {
      var rrTimer = 0;
      var rrStartX = 0;
      var rrStartY = 0;
      var rrCard = null;
      function cancelRrLp() {
        if (rrTimer) { clearTimeout(rrTimer); rrTimer = 0; }
        rrCard = null;
      }
      resumeBox.addEventListener('touchstart', function (ev) {
        if (!M.isMobileNow() || !ev.touches || ev.touches.length !== 1) { cancelRrLp(); return; }
        state.longPressGuard = false;
        var card = ev.target && ev.target.closest ? ev.target.closest('.rrcard, .anircard') : null;
        if (!card) return;
        rrStartX = ev.touches[0].clientX;
        rrStartY = ev.touches[0].clientY;
        cancelRrLp();
        rrCard = card;
        rrTimer = setTimeout(function () {
          rrTimer = 0;
          var target = rrCard;
          rrCard = null;
          if (!target || !target.isConnected || !M.isMobileNow()) return;
          state.suppressClickUntil = Date.now() + 450;
          state.longPressGuard = true;
          M.vibrateLight();
          dispatchCardMenu(target, rrStartX, rrStartY);
        }, 450);
      }, { passive: true });
      resumeBox.addEventListener('touchmove', function (ev) {
        if (!rrTimer || !ev.touches || !ev.touches[0]) return;
        if (Math.abs(ev.touches[0].clientX - rrStartX) > 10 || Math.abs(ev.touches[0].clientY - rrStartY) > 10) {
          cancelRrLp();
        }
      }, { passive: true });
      resumeBox.addEventListener('touchend', cancelRrLp, { passive: true });
      resumeBox.addEventListener('touchcancel', cancelRrLp, { passive: true });

      resumeBox.addEventListener('click', function (ev) {
        if (!M.isMobileNow()) return;
        if (state.suppressClickUntil && Date.now() < state.suppressClickUntil) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
        if (!MHWEB.vfs) return;
        var card = ev.target && ev.target.closest ? ev.target.closest('.rrcard') : null;
        if (!card) return;
        var vpath = card.getAttribute('data-path') || '';
        if (!vpath) {
          var bid = card.getAttribute('data-id') || '';
          var book = bid && root.LIB && typeof root.LIB.byId === 'function' ? root.LIB.byId(bid) : null;
          if (book && book.path) vpath = book.path;
        }
        if (vpath && MHWEB.vfs.hasPendingPermissionFor(vpath) && typeof MHWEB.ensurePathReadyForTap === 'function') {
          ev.preventDefault();
          ev.stopPropagation();
          MHWEB.ensurePathReadyForTap(vpath).then(function (granted) {
            if (granted && card.isConnected) card.click();
            else if (!granted && typeof root.toast === 'function') root.toast('需要授权后才能读取本地文件', 2600);
          });
        }
      }, true);

      if (typeof MutationObserver !== 'undefined' && !resumeBox.__mhResumeObs) {
        var rrObsBusy = false;
        var rrObsRaf = 0;
        var rrObs = new MutationObserver(function () {
          if (rrObsBusy || rrObsRaf || state.syncBusy || !M.isMobileNow()) return;
          var run = function () {
            rrObsRaf = 0;
            if (rrObsBusy || !M.isMobileNow()) return;
            rrObsBusy = true;
            try {
              syncResumeView();
            } finally {
              if (typeof rrObs.takeRecords === 'function') rrObs.takeRecords();
              rrObsBusy = false;
            }
          };
          if (typeof requestAnimationFrame === 'function') rrObsRaf = requestAnimationFrame(run);
          else run();
        });
        rrObs.observe(resumeBox, { childList: true, subtree: true });
        resumeBox.__mhResumeObs = rrObs;
      }
      syncResumeView();
    }

    // 1b. Search-page recommendation strip cards (.stripcell) long-press -> online card menu
    var spTimer = 0;
    var spStartX = 0;
    var spStartY = 0;
    var spCell = null;
    function cancelStripLp() {
      if (spTimer) { clearTimeout(spTimer); spTimer = 0; }
      spCell = null;
    }
    document.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow() || !ev.touches || ev.touches.length !== 1) { cancelStripLp(); return; }
      state.longPressGuard = false;
      var t = ev.target;
      if (!t || !t.closest) return;
      if (t.closest('input, a')) { cancelStripLp(); return; }
      var cell = t.closest('.stripcell');
      if (!cell) { cancelStripLp(); return; }
      var modal = cell.closest ? cell.closest('.modal') : null;
      if (!modal || !modal.classList || !modal.classList.contains('anifinder')) { cancelStripLp(); return; }
      spStartX = ev.touches[0].clientX;
      spStartY = ev.touches[0].clientY;
      cancelStripLp();
      spCell = cell;
      spTimer = setTimeout(function () {
        spTimer = 0;
        var targetCell = spCell;
        spCell = null;
        if (!targetCell || !targetCell.isConnected || !M.isMobileNow()) return;
        state.suppressClickUntil = Date.now() + 450;
        state.longPressGuard = true;
        if (typeof M.vibrateLight === 'function') M.vibrateLight();
        dispatchCardMenu(targetCell, spStartX, spStartY);
      }, 450);
    }, { passive: true });
    document.addEventListener('touchmove', function (ev) {
      if (!spTimer || !ev.touches || !ev.touches[0]) return;
      if (Math.abs(ev.touches[0].clientX - spStartX) > 10 || Math.abs(ev.touches[0].clientY - spStartY) > 10) cancelStripLp();
    }, { passive: true });
    document.addEventListener('touchend', cancelStripLp, { passive: true });
    document.addEventListener('touchcancel', cancelStripLp, { passive: true });
    if (root.addEventListener && !root.__mhStripClickGuard) {
      root.__mhStripClickGuard = true;
      root.addEventListener('click', function (ev) {
        if (!M.isMobileNow() || !state.suppressClickUntil || Date.now() >= state.suppressClickUntil) return;
        var t = ev.target;
        if (!t || !t.closest || !t.closest('.stripcell')) return;
        if (ev.preventDefault) ev.preventDefault();
        if (ev.stopPropagation) ev.stopPropagation();
      }, true);
    }

    // 2. Mobile single-tap on local anime episode rows plays immediately instead of requiring dblclick
    document.addEventListener('click', function (ev) {
      if (!M.isMobileNow()) return;
      var t = ev.target;
      if (!t || !t.closest) return;
      var row = t.closest('.modal.anidetail .eplist .eprow');
      if (!row) return;
      var interactive = t.closest('button, input, a, .epplay');
      if (interactive && interactive !== row) {
        var playPath = row.getAttribute('data-path') || '';
        if (playPath && MHWEB.vfs && MHWEB.vfs.hasPendingPermissionFor(playPath)) {
          MHWEB.vfs.ensurePathPermission(playPath, true, false).catch(function () { });
        }
        return;
      }
      var list = row.closest('.eplist');
      var selecting = !!(list && list.classList.contains('selecting'));
      var hasSel = !!(list && list.querySelector('.eprow.sel'));
      if (!shouldTapPlayEpisode(interactive, row, selecting, hasSel)) return;
      var path = row.getAttribute('data-path') || '';
      var epPlay = row.querySelector('.epplay');
      ev.preventDefault();
      ev.stopPropagation();
      var launch = function () {
        if (epPlay) epPlay.click();
        else row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      };
      if (path && MHWEB.vfs && MHWEB.vfs.hasPendingPermissionFor(path)) {
        MHWEB.vfs.ensurePathPermission(path, true, false).then(function (ok) {
          if (ok) launch();
          else if (typeof root.toast === 'function') root.toast('需要授权后才能播放本地剧集', 2600);
        });
        return;
      }
      launch();
    }, true);

    // 3. Re-authorize pending local directories synchronously when tapping #reloadLib on mobile
    var reloadBtn = document.getElementById('reloadLib');
    if (reloadBtn && !reloadBtn.__mhReauthHook) {
      reloadBtn.__mhReauthHook = true;
      reloadBtn.addEventListener('click', function () {
        if (!M.isMobileNow() || !MHWEB.vfs || !MHWEB.vfs.needsPermRoots || MHWEB.vfs.needsPermRoots.size === 0) return;
        MHWEB.vfs.reauthorizeAll().catch(function () { });
      }, true);
    }
  }

  M.decorateAllCards = decorateAllCards;
  M.ensureCardSheet = C.ensureCardSheet;
  M.closeCardSheet = C.closeCardSheet;
  M.showCardSheet = C.showCardSheet;
  M.iconForName = C.iconForName;
  M.makeQuickTile = C.makeQuickTile;
  M.openCardSheet = openCardSheet;
  M.bindContainerInteractions = bindContainerInteractions;
  M.bindMobileResumeAndDetailErgonomics = bindMobileResumeAndDetailErgonomics;
  M.syncResumeView = syncResumeView;
  M.shouldTapPlayEpisode = shouldTapPlayEpisode;
})(typeof globalThis !== 'undefined' ? globalThis : window);
