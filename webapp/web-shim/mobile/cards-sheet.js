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
    sheet.hidden = false;
    state.sheetOpen = true;
    if (M.syncBodySheetLock) M.syncBodySheetLock();
    if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
    requestAnimationFrame(function () {
      if (state.sheetOpen && sheet) sheet.classList.add('open');
    });
  }

  function extractCardCover(cell) {
    var img = cell.querySelector('.tcslide > img.on')
      || cell.querySelector('.anicov > img')
      || cell.querySelector('.librthumb img')
      || cell.querySelector('img');
    return img ? (img.currentSrc || img.src || '') : '';
  }

  function extractCardTitle(cell) {
    var t = cell.querySelector('.tcname, .librtitle');
    return t ? t.textContent.trim() : (cell.getAttribute('aria-label') || '');
  }

  function extractCardMeta(cell) {
    var m = cell.querySelector('.tcmeta, .librmeta');
    return m ? m.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  function makeSheetHeader(head, coverSrc, title, meta) {
    head.textContent = '';
    var thumbWrap = document.createElement('div');
    thumbWrap.className = 'mh-csheet-thumb';
    if (coverSrc) {
      var img = document.createElement('img');
      img.src = coverSrc;
      img.alt = '';
      thumbWrap.appendChild(img);
    } else {
      thumbWrap.appendChild(M.icon('book'));
    }
    head.appendChild(thumbWrap);

    var info = document.createElement('div');
    info.className = 'mh-csheet-info';
    var b = document.createElement('b');
    b.textContent = title || '未命名';
    info.appendChild(b);
    if (meta) {
      var s = document.createElement('span');
      s.textContent = meta;
      info.appendChild(s);
    }
    head.appendChild(info);

    var xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.className = 'ghost iconbtn mh-csheet-x';
    xBtn.setAttribute('aria-label', '关闭');
    xBtn.appendChild(M.icon('close'));
    xBtn.addEventListener('click', closeCardSheet);
    head.appendChild(xBtn);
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
      closeCardSheet();
      if (typeof onClick === 'function') onClick();
    });
    return btn;
  }

  function makeListAction(label, iconNode, danger, onClick, disabled) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mh-csheet-row' + (danger ? ' danger' : '');
    if (disabled) btn.disabled = true;
    if (iconNode) btn.appendChild(iconNode);
    var sp = document.createElement('span');
    sp.textContent = label;
    btn.appendChild(sp);
    btn.addEventListener('click', function () {
      closeCardSheet();
      if (typeof onClick === 'function') onClick();
    });
    return btn;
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

  function openLibCardSheet(cell) {
    var id = cell.getAttribute('data-id');
    var book = root.LIB && typeof root.LIB.byId === 'function' ? root.LIB.byId(id) : null;
    if (!book) return;

    var sheet = ensureCardSheet();
    var head = sheet.querySelector('.mh-csheet-head');
    var body = sheet.querySelector('.mh-csheet-body');
    makeSheetHeader(head, extractCardCover(cell), extractCardTitle(cell), extractCardMeta(cell));
    body.textContent = '';

    var cardAct = root.CARD_ACT || {};
    var exec = function (act) {
      if (act && typeof root.runAction === 'function') root.runAction(act, book);
    };

    var primary = document.createElement('button');
    primary.type = 'button';
    primary.className = 'primary mh-csheet-cta';
    primary.appendChild(iconForName('read', M.icon('book')));
    var pLbl = document.createElement('span');
    pLbl.textContent = '开始阅读';
    primary.appendChild(pLbl);
    primary.addEventListener('click', function () {
      closeCardSheet();
      openBookWithOnDemandAuth(book);
    });
    body.appendChild(primary);

    var tiles = document.createElement('div');
    tiles.className = 'mh-csheet-grid';
    var quickIds = { reader: true };

    var hasHover = !!cell.querySelector('.tchover');
    var hasOpen = hasHover ? !!cell.querySelector('.tchover button[data-act="open"]') : !book.diskOnly;
    var hasCopy = hasHover ? !!cell.querySelector('.tchover button[data-act="copy"]') : !book.diskOnly;
    var hasDl = hasHover ? !!cell.querySelector('.tchover button[data-act="download"]') : !book.diskOnly;

    if (hasOpen && cardAct.open) {
      quickIds.open = true;
      tiles.appendChild(makeQuickTile('阅读页', iconForName('link'), '', function () { exec(cardAct.open); }));
    }
    if (hasCopy && cardAct.copy) {
      quickIds.copy = true;
      tiles.appendChild(makeQuickTile('复制链接', iconForName('copy'), '', function () { exec(cardAct.copy); }));
    }
    if (hasDl && cardAct.download) {
      quickIds.download = true;
      tiles.appendChild(makeQuickTile('下载', iconForName('download'), '', function () { exec(cardAct.download); }));
    }
    var isSel = !!(root.SEL && typeof root.SEL.has === 'function' && root.SEL.has(book.id));
    tiles.appendChild(makeQuickTile(
      isSel ? '取消选中' : '多选',
      iconForName('', M.icon('checkSquare')),
      isSel ? 'on' : '',
      function () { if (root.SEL && root.SEL.toggle) root.SEL.toggle(book.id); }
    ));
    body.appendChild(tiles);

    if (typeof root.actionsFor === 'function') {
      var items = root.actionsFor(book, { context: true }) || [];
      var filtered = items.filter(function (it) {
        if (!it || !it.id || quickIds[it.id]) return false;
        return it.id !== 'local' && it.id !== 'queue' && it.id !== 'openLocal';
      });
      if (filtered.length) {
        var list = document.createElement('div');
        list.className = 'mh-csheet-list';
        filtered.forEach(function (it) {
          var isDanger = it.id === 'del' || it.id === 'delete' || it.id === 'purge' || !!it.danger;
          list.appendChild(makeListAction(
            it.label || it.id,
            iconForName(it.icon),
            isDanger,
            function () { exec(it); },
            !!it.disabled
          ));
        });
        body.appendChild(list);
      }
    }
    showCardSheet();
  }

  function triggerAnimeAction(cell, actName) {
    if (!cell) return;
    if (actName === 'detail') {
      cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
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

  function openAnimeCardSheet(cell) {
    var sheet = ensureCardSheet();
    var head = sheet.querySelector('.mh-csheet-head');
    var body = sheet.querySelector('.mh-csheet-body');
    makeSheetHeader(head, extractCardCover(cell), extractCardTitle(cell), extractCardMeta(cell));
    body.textContent = '';

    var primary = document.createElement('button');
    primary.type = 'button';
    primary.className = 'primary mh-csheet-cta';
    primary.appendChild(iconForName('eye', M.icon('eye')));
    var pLbl = document.createElement('span');
    pLbl.textContent = '查看详情与选集';
    primary.appendChild(pLbl);
    primary.addEventListener('click', function () {
      closeCardSheet();
      triggerAnimeAction(cell, 'detail');
    });
    body.appendChild(primary);

    var tiles = document.createElement('div');
    tiles.className = 'mh-csheet-grid';
    if (cell.querySelector('.tchover button[data-aniact="play"]')) {
      tiles.appendChild(makeQuickTile('立即播放', iconForName('play', M.icon('play')), '', function () {
        triggerAnimeAction(cell, 'play');
      }));
    }
    var cb = cell.querySelector('input[data-asel]');
    var isSel = !!(cb && cb.checked);
    tiles.appendChild(makeQuickTile(
      isSel ? '取消选中' : '多选',
      iconForName('', M.icon('checkSquare')),
      isSel ? 'on' : '',
      function () { if (cb) cb.click(); }
    ));
    tiles.appendChild(makeQuickTile('更多管理', iconForName('more', M.icon('moreVert', 18)), '', function () {
      setTimeout(function () { triggerAnimeAction(cell, 'more'); }, 30);
    }));
    body.appendChild(tiles);
    showCardSheet();
  }

  function openOnlineCardSheet(cell) {
    var sheet = ensureCardSheet();
    var head = sheet.querySelector('.mh-csheet-head');
    var body = sheet.querySelector('.mh-csheet-body');
    makeSheetHeader(head, extractCardCover(cell), extractCardTitle(cell), extractCardMeta(cell));
    body.textContent = '';

    var readBtn = cell.querySelector('.tchover [data-read], .tchover [data-fopen]');
    var favBtn = cell.querySelector('.tchover [data-fav], .tchover [data-fdel]');
    var isFav = !!(favBtn && (favBtn.classList.contains('on') || favBtn.hasAttribute('data-fdel')));

    var primary = document.createElement('button');
    primary.type = 'button';
    primary.className = 'primary mh-csheet-cta';
    primary.appendChild(iconForName('read', M.icon('book')));
    var pLbl = document.createElement('span');
    pLbl.textContent = readBtn ? '直接阅读' : '查看详情';
    primary.appendChild(pLbl);
    primary.addEventListener('click', function () {
      closeCardSheet();
      if (readBtn) readBtn.click();
      else cell.click();
    });
    body.appendChild(primary);

    var tiles = document.createElement('div');
    tiles.className = 'mh-csheet-grid';
    if (readBtn && !cell.classList.contains('onfavcell')) {
      tiles.appendChild(makeQuickTile('查看详情', iconForName('eye', M.icon('eye')), '', function () { cell.click(); }));
    }
    if (favBtn) {
      tiles.appendChild(makeQuickTile(
        isFav ? '取消收藏' : '加入收藏',
        iconForName('', M.icon(isFav ? 'starFilled' : 'star')),
        isFav ? 'on' : '',
        function () {
          favBtn.click();
          setTimeout(function () { decorateContainer(document.getElementById('onlinePane')); }, 60);
        }
      ));
    }
    if (tiles.children.length) body.appendChild(tiles);
    showCardSheet();
  }

  return { ensureCardSheet: ensureCardSheet, closeCardSheet: closeCardSheet, showCardSheet: showCardSheet, extractCardCover: extractCardCover, extractCardTitle: extractCardTitle, extractCardMeta: extractCardMeta, makeSheetHeader: makeSheetHeader, iconForName: iconForName, makeQuickTile: makeQuickTile, makeListAction: makeListAction, openBookWithOnDemandAuth: openBookWithOnDemandAuth, openLibCardSheet: openLibCardSheet, triggerAnimeAction: triggerAnimeAction, openAnimeCardSheet: openAnimeCardSheet, openOnlineCardSheet: openOnlineCardSheet };
};
