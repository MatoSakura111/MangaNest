/** 子模块：cards-sheet.js（从 cards.js 拆分）：卡片底部动作面板与卡片菜单。 */
window.MHCARDS_SHEET = function (C) {
  'use strict';
  var M = C.M, MHWEB = C.MHWEB, decorateContainer = C.decorateContainer, root = C.root;
  function ensureCardSheet() {
    var state = M.state;
    if (state.sheetEl) return state.sheetEl;
    var wrap = document.createElement('div');
    wrap.id = 'mhCardSheet';
    wrap.className = 'mh-csheet';
    wrap.hidden = true;
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');

    var scrim = document.createElement('div');
    scrim.className = 'mh-csheet-scrim';
    scrim.addEventListener('click', closeCardSheet);

    var panel = document.createElement('div');
    panel.className = 'mh-csheet-panel';

    var handleWrap = document.createElement('div');
    handleWrap.className = 'mh-csheet-grab';
    var handle = document.createElement('span');
    handle.className = 'mh-csheet-pill';
    handleWrap.appendChild(handle);
    panel.appendChild(handleWrap);

    var head = document.createElement('div');
    head.className = 'mh-csheet-head';
    panel.appendChild(head);

    var body = document.createElement('div');
    body.className = 'mh-csheet-body';
    panel.appendChild(body);

    wrap.appendChild(scrim);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);

    if (M.attachSwipeDismiss) {
      M.attachSwipeDismiss(panel, {
        isOpen: function () { return state.sheetOpen; },
        onDismiss: closeCardSheet,
      });
    }

    state.sheetEl = wrap;
    state.sheetCardEl = panel;
    return wrap;
  }

  function closeCardSheet() {
    var state = M.state;
    if (!state.sheetEl || !state.sheetOpen) return;
    state.sheetOpen = false;
    if (state.sheetCardEl) state.sheetCardEl.style.pointerEvents = 'none';
    state.sheetEl.classList.remove('open');
    if (state.sheetCardEl) state.sheetCardEl.style.transform = '';
    if (M.syncBodySheetLock) M.syncBodySheetLock();
    setTimeout(function () {
      if (!state.sheetOpen && state.sheetEl) state.sheetEl.hidden = true;
    }, 240);
  }

  function showCardSheet() {
    var state = M.state;
    var sheet = ensureCardSheet();
    if (state.sheetCardEl) state.sheetCardEl.style.pointerEvents = '';
    sheet.hidden = false;
    state.sheetOpen = true;
    if (M.syncBodySheetLock) M.syncBodySheetLock();
    if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
    requestAnimationFrame(function () {
      if (state.sheetOpen && sheet) sheet.classList.add('open');
    });
  }

  function iconForName(name, fallbackSvg) {
    var wrap = document.createElement('span');
    wrap.className = 'mh-csheet-ico';
    if (root.ICON && typeof root.ICON.svg === 'function' && name && typeof DOMParser !== 'undefined') {
      try {
        var doc = new DOMParser().parseFromString(String(root.ICON.svg(name, 18) || ''), 'image/svg+xml');
        var svg = doc && doc.documentElement;
        if (svg && svg.nodeName.toLowerCase() === 'svg') {
          wrap.appendChild(document.importNode(svg, true));
          return wrap;
        }
      } catch (e) { }
    }
    wrap.appendChild(fallbackSvg || M.icon('book'));
    return wrap;
  }

  function makeQuickTile(label, iconNode, cls, onClick, disabled) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mh-csheet-tile' + (cls ? (' ' + cls) : '');
    if (disabled) btn.disabled = true;
    if (iconNode) btn.appendChild(iconNode);
    var sp = document.createElement('span');
    sp.textContent = label;
    btn.appendChild(sp);
    btn.addEventListener('click', function () {
      if (!M.state.sheetOpen) return;
      closeCardSheet();
      if (typeof onClick === 'function') onClick();
    });
    return btn;
  }

  function isStripCell(cell) {
    if (!cell) return false;
    if (cell.classList && cell.classList.contains('stripcell')) return true;
    return !!(cell.hasAttribute && cell.hasAttribute('data-sname'));
  }

  function isOnlineComicCell(cell) {
    if (!cell) return false;
    if (cell.classList && cell.classList.contains('oncell')) return true;
    return !!(cell.hasAttribute && (cell.hasAttribute('data-c') || cell.hasAttribute('data-fs')));
  }

  function isLocalAnimeCell(cell) {
    if (!cell || isStripCell(cell) || isOnlineComicCell(cell)) return false;
    if (cell.classList && (cell.classList.contains('anicell') || cell.classList.contains('librow'))) return true;
    return !!(cell.hasAttribute && cell.hasAttribute('data-dir'));
  }

  function hasPlayCapability(cell) {
    return !!(cell && cell.querySelector && cell.querySelector('[data-aniact="play"]'));
  }

  function probeEpisodeCount(cell) {
    if (!cell) return 0;
    var ds = cell.dataset || {};
    var keys = ['eps', 'epCount', 'epcount', 'epTotal', 'eptotal', 'totalEps', 'totaleps', 'count', 'total'];
    for (var i = 0; i < keys.length; i += 1) {
      var v = ds[keys[i]];
      if (v != null && /^\d+$/.test(String(v).trim())) {
        var n0 = parseInt(String(v).trim(), 10);
        if (n0 > 0) return Math.min(500, n0);
      }
    }
    var attrKeys = ['data-eps', 'data-ep-count', 'data-count', 'data-total-eps', 'data-total'];
    for (var ai = 0; ai < attrKeys.length; ai += 1) {
      var av = cell.getAttribute ? cell.getAttribute(attrKeys[ai]) : '';
      if (av != null && /^\d+$/.test(String(av).trim())) {
        var an = parseInt(String(av).trim(), 10);
        if (an > 0) return Math.min(500, an);
      }
    }
    var metaEl = cell.querySelector ? cell.querySelector('.tcmeta, .librmeta') : null;
    var metaTxt = metaEl ? String(metaEl.textContent || '') : '';
    if (!metaTxt && cell.querySelector) {
      var cntEl = cell.querySelector('.cnttail, .fmt');
      if (cntEl) metaTxt = String(cntEl.textContent || '');
    }
    var mm = /(\d+)\s*[集话話]/.exec(metaTxt);
    if (mm) {
      var mn = parseInt(mm[1], 10);
      if (mn > 0) return Math.min(500, mn);
    }
    if (cell.querySelectorAll) {
      var eps = cell.querySelectorAll('[data-ep]');
      if (eps && eps.length) {
        var max = 0;
        for (var ei = 0; ei < eps.length; ei += 1) {
          var en = parseInt(eps[ei].getAttribute('data-ep'), 10);
          if (en > max) max = en;
        }
        if (max > 0) return Math.min(500, max);
      }
    }
    return 0;
  }

  function isVisibleNode(el) {
    if (!el) return false;
    var p = el;
    while (p && p.nodeType === 1) {
      if (p.hidden) return false;
      p = p.parentNode;
    }
    if (typeof el.getClientRects === 'function') {
      var rects = el.getClientRects();
      if (rects && rects.length) return true;
      if (typeof document !== 'undefined' && document.body
          && typeof document.body.getBoundingClientRect === 'function'
          && typeof el.getBoundingClientRect === 'function') {
        var br = document.body.getBoundingClientRect();
        if (br && (br.width > 0 || br.height > 0)) return false;
      }
    }
    return true;
  }

  function visibleRows(list) {
    var out = [];
    if (!list) return out;
    for (var i = 0; i < list.length; i += 1) {
      if (isVisibleNode(list[i])) out.push(list[i]);
    }
    return out;
  }

  function findEpisodeRowInModal(modal, n) {
    if (!modal || !modal.querySelector) return null;
    var exact = modal.querySelector('.eprow[data-ep="' + n + '"]');
    if (exact && isVisibleNode(exact)) return exact;
    if (modal.querySelectorAll) {
      var chs = visibleRows(modal.querySelectorAll('.ondet-chs .onch'));
      if (chs.length) {
        for (var ci = 0; ci < chs.length; ci += 1) {
          var numEl = chs[ci].querySelector ? chs[ci].querySelector('i') : null;
          var num = numEl ? parseInt(String(numEl.textContent || '').trim(), 10) : NaN;
          if (num === n) return chs[ci];
        }
        if (chs[n - 1]) return chs[n - 1];
      }
      var groups = ['.eplist .eprow', '.oslist .eprow', '.eprow'];
      for (var gi = 0; gi < groups.length; gi += 1) {
        var rows = visibleRows(modal.querySelectorAll(groups[gi]));
        if (!rows.length) continue;
        for (var li = 0; li < rows.length; li += 1) {
          var lab = rows[li].querySelector ? rows[li].querySelector('.eplab') : null;
          var labTxt = lab ? String(lab.textContent || '').trim() : '';
          if (labTxt === ('第 ' + n + ' 集') || (n === 1 && labTxt === '正片')) return rows[li];
        }
        var hasDataEp = false;
        for (var di = 0; di < rows.length; di += 1) {
          if (rows[di].getAttribute && rows[di].getAttribute('data-ep') != null) { hasDataEp = true; break; }
        }
        if (!hasDataEp && rows[n - 1]) return rows[n - 1];
        if (hasDataEp) continue;
      }
    }
    return null;
  }

  function findEpisodeRowAnywhere(selectorList, n) {
    if (typeof document === 'undefined' || !document.querySelectorAll) return null;
    var modals = document.querySelectorAll(selectorList);
    for (var i = 0; i < modals.length; i += 1) {
      if (!isVisibleNode(modals[i])) continue;
      var row = findEpisodeRowInModal(modals[i], n);
      if (row) return row;
    }
    return null;
  }

  var epPollTimer = 0;
  function clearEpPoll() {
    if (epPollTimer) {
      clearTimeout(epPollTimer);
      epPollTimer = 0;
    }
  }

  function pollEpisodeClick(findFn) {
    clearEpPoll();
    var tries = 0;
    function tick() {
      epPollTimer = 0;
      tries += 1;
      var row = null;
      try { row = findFn(); } catch (e) { row = null; }
      if (row) {
        clearEpPoll();
        clickElement(row);
        return;
      }
      if (tries >= 80) return;
      epPollTimer = setTimeout(tick, 250);
    }
    epPollTimer = setTimeout(tick, 250);
  }

  function clickElement(el) {
    if (!el) return;
    if (typeof el.click === 'function') { el.click(); return; }
    if (typeof el.dispatchEvent === 'function' && typeof MouseEvent !== 'undefined') {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
  }

  function findDirectEpisodeInCell(cell, n) {
    if (!cell || !cell.querySelector) return null;
    var byAttr = cell.querySelector('[data-ep="' + n + '"]');
    if (byAttr) return byAttr;
    if (cell.querySelectorAll) {
      var rows = cell.querySelectorAll('.eprow');
      if (rows && rows.length >= n) return rows[n - 1];
    }
    return null;
  }

  function clickStripCell(cell) {
    if (!cell) return;
    var target = cell;
    if (target.isConnected === false && target.getAttribute && typeof document !== 'undefined' && document.querySelectorAll) {
      var nm = target.getAttribute('data-sname') || '';
      if (nm) {
        var cells = document.querySelectorAll('.modal.anifinder .stripcell[data-sname]');
        for (var i = 0; i < cells.length; i += 1) {
          if (cells[i].getAttribute('data-sname') === nm) { target = cells[i]; break; }
        }
      }
    }
    target.__mhCsBypass = true;
    try {
      clickElement(target);
    } finally {
      target.__mhCsBypass = false;
    }
  }

  function handleEpisodePick(cell, n) {
    if (!cell) return;
    var local = hasPlayCapability(cell) || isLocalAnimeCell(cell);
    if (local) {
      var direct = findDirectEpisodeInCell(cell, n);
      if (direct) { clickElement(direct); return; }
      triggerAnimeAction(cell, 'detail');
      pollEpisodeClick(function () {
        return findEpisodeRowAnywhere('.modal.anidetail', n);
      });
      return;
    }
    triggerAnimeAction(cell, 'online');
    pollEpisodeClick(function () {
      return findEpisodeRowAnywhere('.modal.anifinder, .modal.anidetail', n);
    });
  }

  function buildEpisodeSection(cell) {
    var eps = document.createElement('div');
    eps.className = 'mh-cs-eps';
    var head = document.createElement('div');
    head.className = 'mh-cs-ephead';
    var title = document.createElement('span');
    title.className = 'mh-cs-eptitle';
    title.textContent = '选集';
    var note = document.createElement('span');
    note.className = 'mh-cs-epnote';
    note.textContent = '点一集直接播';
    head.appendChild(title);
    head.appendChild(note);
    eps.appendChild(head);
    var grid = document.createElement('div');
    grid.className = 'mh-cs-epgrid';
    var count = probeEpisodeCount(cell);
    /* 集数未知（0）时不臆造 1~N 集按钮：整段隐藏，真实剧集以详情页为准。 */
    if (count > 0) {
      for (var n = 1; n <= count; n += 1) {
        (function (num) {
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'mh-cs-epcell';
          b.setAttribute('data-cs-ep', String(num));
          b.textContent = String(num);
          b.addEventListener('click', function () {
            if (!M.state.sheetOpen) return;
            clearEpPoll();
            closeCardSheet();
            handleEpisodePick(cell, num);
          });
          grid.appendChild(b);
        })(n);
      }
    } else {
      eps.hidden = true;
      grid.hidden = true;
    }
    eps.appendChild(grid);
    return eps;
  }

  function openBookWithOnDemandAuth(book) {
    if (!book || !root.CARD_ACT || !root.CARD_ACT.reader || typeof root.runAction !== 'function') return;
    if (MHWEB.vfs && book.path && MHWEB.vfs.hasPendingPermissionFor(book.path)
        && typeof MHWEB.ensurePathReadyForTap === 'function') {
      MHWEB.ensurePathReadyForTap(book.path).then(function (granted) {
        if (granted) root.runAction(root.CARD_ACT.reader, book);
        else if (typeof root.toast === 'function') root.toast('需要授权后才能读取本地漫画', 2600);
      });
      return;
    }
    root.runAction(root.CARD_ACT.reader, book);
  }

  function triggerAnimeAction(cell, actName) {
    if (!cell) return;
    if (actName === 'detail') {
      if (isStripCell(cell)) { clickStripCell(cell); return; }
      if (isOnlineComicCell(cell)) { clickElement(cell); return; }
      cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      return;
    }
    if (actName === 'online') {
      if (isStripCell(cell)) { clickStripCell(cell); return; }
      if (isOnlineComicCell(cell)) { clickElement(cell); return; }
      var onlineBtn = cell.querySelector ? cell.querySelector('.tchover button[data-aniact="play"]') : null;
      if (onlineBtn) { onlineBtn.click(); return; }
      clickElement(cell);
      return;
    }
    var targetBtn = cell.querySelector('.tchover button[data-aniact="' + actName + '"]');
    if (targetBtn) { targetBtn.click(); return; }
    if (actName === 'more') {
      var rowMore = cell.querySelector('button[data-animore]');
      if (rowMore) rowMore.click();
      else cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    }
  }

  /* 推荐横滑卡（.stripcell）单击：不弹底部卡片面板，直达该作品的详情/选源入口
     （桌面 anime-finder.js:195 的原生单击 → startSearch('os')）。
     clickStripCell 带 __mhCsBypass 重放一次原生 click，本捕获器随即放行。 */
  function bindStripCardSheet() {
    if (typeof document === 'undefined' || !document) return;
    if (document.__mhCsStripBound) return;
    if (typeof document.addEventListener !== 'function') return;
    document.__mhCsStripBound = true;
    document.addEventListener('click', function (ev) {
      if (!M.state || typeof M.isMobileNow !== 'function' || !M.isMobileNow()) return;
      var t = ev.target;
      if (!t || !t.closest) return;
      if (t.closest('button')) return;
      var stripCell = t.closest('.modal.anifinder .stripcell');
      if (!stripCell) return;
      if (stripCell.__mhCsBypass) return;
      if (!(stripCell.getAttribute && stripCell.getAttribute('data-sname'))
          && !(stripCell.querySelector && stripCell.querySelector('.stripcap'))) return;
      ev.preventDefault();
      ev.stopPropagation();
      triggerAnimeAction(stripCell, 'detail');
    }, true);
  }
  bindStripCardSheet();

  return { ensureCardSheet: ensureCardSheet, closeCardSheet: closeCardSheet, showCardSheet: showCardSheet, iconForName: iconForName, makeQuickTile: makeQuickTile, probeEpisodeCount: probeEpisodeCount, handleEpisodePick: handleEpisodePick, openBookWithOnDemandAuth: openBookWithOnDemandAuth, triggerAnimeAction: triggerAnimeAction, buildEpisodeSection: buildEpisodeSection };
};
