/**
 * MangaNest Web Mobile — Card decoration, contextual action bottom sheet (`#mhCardSheet`),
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

  /* 卡片底部动作面板与卡片菜单 已拆到 cards-sheet.js，经共享上下文 C 挂回。 */
  var C = { root: root, MHWEB: MHWEB, M: M, decorateCard: decorateCard, decorateContainer: decorateContainer,
      decorateAllCards: decorateAllCards, openCardSheet: openCardSheet,
      bindContainerInteractions: bindContainerInteractions,
      bindMobileResumeAndDetailErgonomics: bindMobileResumeAndDetailErgonomics };
  Object.assign(C, window.MHCARDS_SHEET(C));
  var ensureCardSheet = C.ensureCardSheet, closeCardSheet = C.closeCardSheet, showCardSheet = C.showCardSheet,
      iconForName = C.iconForName, makeQuickTile = C.makeQuickTile,
      openBookWithOnDemandAuth = C.openBookWithOnDemandAuth, openLibCardSheet = C.openLibCardSheet,
      triggerAnimeAction = C.triggerAnimeAction, openAnimeCardSheet = C.openAnimeCardSheet,
      openOnlineCardSheet = C.openOnlineCardSheet;

  function openCardSheet(cell, kind) {
    if (!cell) return;
    if (kind === 'lib') openLibCardSheet(cell);
    else if (kind === 'anime') openAnimeCardSheet(cell);
    else if (kind === 'online') openOnlineCardSheet(cell);
  }

  function bindContainerInteractions(containerId, kind) {
    var state = M.state;
    var box = document.getElementById(containerId);
    if (!box || box.__mhMobileBound) return;
    box.__mhMobileBound = true;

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
      if (!ev.touches || ev.touches.length !== 1) { cancelLP(); return; }
      var t = ev.target;
      if (t && t.closest && t.closest('button, input, a')) return;
      var cell = t && t.closest ? t.closest('.thumbcell, .librow') : null;
      if (!cell) return;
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
        M.vibrateLight();
        openCardSheet(targetCell, kind);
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
            openCardSheet(rCell, 'lib');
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

  function bindMobileResumeAndDetailErgonomics() {
    var state = M.state;
    if (typeof document === 'undefined' || document.__mhMobErgBound) return;
    document.__mhMobErgBound = true;

    // 1. Continue-watching long-press -> #rrCtx bottom sheet + synchronous local auth on tap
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
        var card = ev.target && ev.target.closest ? ev.target.closest('.anircard') : null;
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
          M.vibrateLight();
          try {
            target.dispatchEvent(new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              clientX: rrStartX,
              clientY: rrStartY,
            }));
          } catch (e) { }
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
        var card = ev.target && ev.target.closest ? ev.target.closest('.rrcard') : null;
        if (!card || !MHWEB.vfs) return;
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
    }

    // 2. Mobile single-tap on local anime episode rows plays immediately instead of requiring dblclick
    document.addEventListener('click', function (ev) {
      if (!M.isMobileNow()) return;
      var t = ev.target;
      if (!t || !t.closest) return;
      var row = t.closest('.modal.anidetail .eplist .eprow');
      if (!row) return;
      if (t.closest('button, input, a, .epplay')) {
        var playPath = row.getAttribute('data-path') || '';
        if (playPath && MHWEB.vfs && MHWEB.vfs.hasPendingPermissionFor(playPath)) {
          MHWEB.vfs.ensurePathPermission(playPath, true, false).catch(function () { });
        }
        return;
      }
      var list = row.closest('.eplist');
      if (list && list.querySelector('.eprow.sel')) return;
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
  M.ensureCardSheet = ensureCardSheet;
  M.closeCardSheet = closeCardSheet;
  M.showCardSheet = showCardSheet;
  M.iconForName = iconForName;
  M.makeQuickTile = makeQuickTile;
  M.openCardSheet = openCardSheet;
  M.bindContainerInteractions = bindContainerInteractions;
  M.bindMobileResumeAndDetailErgonomics = bindMobileResumeAndDetailErgonomics;
})(typeof globalThis !== 'undefined' ? globalThis : window);
