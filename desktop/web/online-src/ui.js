/** 在线源子模块：ui.js — 顶栏 / 搜索 / 分类元数据，并组合 fav.js 与 home.js。 */
window.MHONLINE_UI = function (O) {
  'use strict';
  var OU = window.ONLINE_UTILS;
  var isMapLike = OU.isMapLike, pairs = OU.pairs, leafTitle = OU.leafTitle;
  var isLeaf = OU.isLeaf, flatChapters = OU.flatChapters, esc0 = OU.esc0;

  var favMod = window.MHONLINE_FAV(O);
  var homeMod = window.MHONLINE_HOME(O);
  var FAV = favMod.FAV;
  var favCount = favMod.favCount;
  var favList = favMod.favList;
  var favFixAll = favMod.favFixAll;
  var renderHome = homeMod.renderHome;

  function curSource() {
    return O.S.sources.filter(function (s) { return s.key === O.S.cur; })[0] || null;
  }

  function curSourceOf(key) {
    return O.S.sources.filter(function (s) { return String(s.key) === String(key); })[0] || null;
  }

  function optionsFrom(list) {
    return (list || []).map(function (o) {
      if (o && 'default' in o) return o.default;
      var first = o && o.options && o.options[0];
      if (first && typeof first === 'object') return first.value;
      if (typeof first === 'string') return first.split('-')[0];
      return '';
    });
  }

  function runSearch(inst, kw, opts, page) {
    var chosen = Array.isArray(opts) ? opts : optionsFrom(inst.search && inst.search.optionList);
    if (!inst.search) throw new Error('这个源不支持搜索');
    if (typeof inst.search.load === 'function') return inst.search.load(kw, chosen, page || 1);
    if (typeof inst.search.loadNext === 'function') return inst.search.loadNext(kw, chosen, null);
    throw new Error('这个源不支持搜索');
  }

  function hasCategory() {
    var c = O.S.inst && O.S.inst.category;
    return !!(c && (c.parts || []).length);
  }

  function categoryGroups() {
    var out = [];
    var parts = (O.S.inst && O.S.inst.category && O.S.inst.category.parts) || [];
    parts.forEach(function (p) {
      var rows = p.categories || [];
      if ((!rows || !rows.length) && typeof p.loader === 'function') {
        try { rows = p.loader() || []; } catch (e) { rows = []; }
      }
      var params = p.categoryParams || [];
      (rows || []).forEach(function (c, i) {
        if (typeof c === 'string') {
          out.push({ group: p.name || '', label: c, category: c, param: params[i] || '' });
          return;
        }
        var a = (c && c.target && c.target.attributes) || {};
        out.push({
          group: p.name || '',
          label: c.label || c.name || '',
          category: a.category || c.label || c.name || '',
          param: a.param || params[i] || ''
        });
      });
    });
    return out;
  }

  function iconSvg(kind) {
    if (kind === 'globe') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/>'
        + '<path d="M2.6 8h10.8"/><path d="M8 2.4a8.2 8.2 0 0 1 0 11.2"/>'
        + '<path d="M8 2.4a8.2 8.2 0 0 0 0 11.2"/></svg>';
    }
    if (kind === 'chev') {
      return '<svg class="onsrc-chev" viewBox="0 0 16 16" aria-hidden="true">'
        + '<path d="M4.5 6.4 8 9.9l3.5-3.5"/></svg>';
    }
    if (kind === 'cat') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true">'
        + '<rect x="2.2" y="2.2" width="4.6" height="4.6" rx="1"/>'
        + '<rect x="9.2" y="2.2" width="4.6" height="4.6" rx="1"/>'
        + '<rect x="2.2" y="9.2" width="4.6" height="4.6" rx="1"/>'
        + '<rect x="9.2" y="9.2" width="4.6" height="4.6" rx="1"/></svg>';
    }
    if (kind === 'gear') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/>'
        + '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>';
    }
    if (kind === 'reload') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.6 8A4.6 4.6 0 1 1 11 4.5"/>'
        + '<path d="M12.9 1.7v3.2h-3.2"/></svg>';
    }
    if (kind === 'close') {
      return '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
    }
    return '';
  }

  /* 顶栏只建一次（#onHead 常驻），分段控件与 .seg-thumb 不随 renderHome 重建。 */
  function toolbarInnerHtml() {
    var cur = curSource();
    var fc = favCount(false);
    var browseOn = !O.S.favOpen && !O.S.histOpen;
    var catOn = !!(O.S.catOpen || (O.S.view && O.S.view.mode === 'cat' && browseOn));
    return O.storeBtnHtml()
      + '<button type="button" class="ghost small onsrc" id="onPickSrc" title="切换源 / 源库 / 管理">'
      + iconSvg('globe')
      + '<b>' + esc0(cur ? cur.name : '选择源') + '</b>'
      + iconSvg('chev') + '</button>'
      + '<div class="rtsearch onsearch">'
      + '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7.1" cy="7.1" r="4.5"/><path d="M10.5 10.5 14 14"/></svg>'
      + '<input id="onQ" type="search" placeholder="搜漫画名 / 作者" value="' + esc0(O.S.q) + '" autocomplete="off">'
      + '<button class="rtclear" type="button" id="onQClear" title="清空" aria-label="清空"' + (O.S.q ? '' : ' hidden') + '>×</button>'
      + '</div>'
      + '<span class="oncount" id="onCount"' + (O.S.countText ? '' : ' hidden') + '>'
      + esc0(O.S.countText || '') + '</span>'
      + '<div class="onbar-r">'
      + '<div class="seg onscope-seg" role="group" aria-label="收藏范围"' + (O.S.favOpen ? '' : ' hidden') + '>'
      + '<span class="seg-thumb" aria-hidden="true"></span>'
      + '<button type="button" data-fscope="cur" class="' + (!O.S.favAllSources ? 'on' : '') + '">当前源</button>'
      + '<button type="button" data-fscope="all" class="' + (O.S.favAllSources ? 'on' : '') + '">全部源</button>'
      + '</div>'
      + '<div class="seg onmode-seg" role="tablist" aria-label="在线源视图">'
      + '<span class="seg-thumb" aria-hidden="true"></span>'
      + '<button type="button" id="onBrowse" class="' + (browseOn ? 'on' : '') + '">浏览</button>'
      + '<button type="button" id="onFav" class="' + (O.S.favOpen ? 'on' : '') + '" title="在线收藏">收藏'
      + '<em' + (fc ? '' : ' hidden') + '>' + (fc || '') + '</em></button>'
      + '<button type="button" id="onHist" class="' + (O.S.histOpen ? 'on' : '') + '" title="在线阅读历史">历史</button>'
      + '</div>'
      + '<div class="libicons">'
      + '<button class="ghost iconbtn' + (catOn ? ' on' : '') + '" type="button" id="onCat" title="按分类浏览" aria-label="分类"'
      + (hasCategory() ? '' : ' hidden') + '>' + iconSvg('cat') + '</button>'
      + '<button class="ghost iconbtn" type="button" id="onReload" title="刷新当前页" aria-label="刷新">'
      + iconSvg('reload') + '</button>'
      + '<button class="ghost iconbtn" type="button" id="onSrcSet" title="当前源的账号与设置" aria-label="源设置"'
      + (cur ? '' : ' hidden') + '>' + iconSvg('gear') + '</button>'
      + '</div></div>';
  }

  function toolbarHtml() {
    return '<div class="onbar">' + toolbarInnerHtml() + '</div>';
  }

  function syncToolbar(h) {
    if (!h) return;
    var cur = curSource();
    var nameEl = h.querySelector('#onPickSrc b');
    if (nameEl) nameEl.textContent = cur ? cur.name : '选择源';
    var cnt = h.querySelector('#onCount');
    if (cnt) {
      var cntText = O.S.countText || '';
      if (O.S.favOpen) cntText = '共 ' + favList(!!O.S.favAllSources).length + ' 本';
      else if (O.S.histOpen) cntText = '';
      if (cntText) { cnt.textContent = cntText; cnt.hidden = false; }
      else { cnt.textContent = ''; cnt.hidden = true; }
    }
    var fc = favCount(false);
    var browseOn = !O.S.favOpen && !O.S.histOpen;
    var scope = h.querySelector('.onscope-seg');
    if (scope) {
      scope.hidden = !O.S.favOpen;
      scope.querySelectorAll('[data-fscope]').forEach(function (b) {
        b.classList.toggle('on', (b.getAttribute('data-fscope') === 'all') === !!O.S.favAllSources);
      });
      if (window.SEG) window.SEG.sync(scope);
    }
    var seg = h.querySelector('.onmode-seg');
    if (seg) {
      var bBtn = seg.querySelector('#onBrowse');
      var fBtn = seg.querySelector('#onFav');
      var hBtn = seg.querySelector('#onHist');
      if (bBtn) bBtn.classList.toggle('on', browseOn);
      if (fBtn) {
        fBtn.classList.toggle('on', !!O.S.favOpen);
        var em = fBtn.querySelector('em');
        if (!em) { em = document.createElement('em'); fBtn.appendChild(em); }
        em.textContent = fc ? String(fc) : '';
        em.hidden = !fc;
      }
      if (hBtn) hBtn.classList.toggle('on', !!O.S.histOpen);
      if (window.SEG) window.SEG.sync(seg);
    }
    var catBtn = h.querySelector('#onCat');
    if (catBtn) {
      catBtn.hidden = !hasCategory();
      catBtn.classList.toggle('on', !!(O.S.catOpen || (O.S.view && O.S.view.mode === 'cat' && browseOn)));
    }
    var setBtn = h.querySelector('#onSrcSet');
    if (setBtn) setBtn.hidden = !cur;
    var q = h.querySelector('#onQ');
    if (q && document.activeElement !== q && q.value !== (O.S.q || '')) q.value = O.S.q || '';
    var clr = h.querySelector('#onQClear');
    if (clr) clr.hidden = !(q && q.value);
  }

  function wireToolbar(h) {
    if (!h || h.__onWired) return;
    h.__onWired = 1;
    var p = h.querySelector('#onPickSrc');
    if (p) p.onclick = O.pickSourceModal;
    var ss = h.querySelector('#onSrcSet');
    if (ss) ss.onclick = function () { O.sourceMenu(); };
    var br = h.querySelector('#onBrowse');
    if (br) br.onclick = function () {
      if (!O.S.favOpen && !O.S.histOpen && !O.S.catOpen) return;
      O.S.favOpen = false; O.S.histOpen = false; O.S.catOpen = false;
      O.S.favSel = {};
      renderHome({ axis: 'x', dir: -1, dist: 10, ms: 180, from: .25 });
    };
    var c = h.querySelector('#onCat');
    if (c) c.onclick = function () {
      var next = !O.S.catOpen;
      O.S.catOpen = next; O.S.favOpen = false; O.S.histOpen = false;
      O.S.favSel = {};
      renderHome({ axis: 'x', dir: next ? 1 : -1, dist: 10, ms: 180, from: .25 });
    };
    var fv = h.querySelector('#onFav');
    if (fv) fv.onclick = function () {
      if (O.S.favOpen) return;
      O.S.favOpen = true; O.S.catOpen = false; O.S.histOpen = false;
      O.S.favSel = {};
      renderHome({ axis: 'x', dir: 1, dist: 10, ms: 180, from: .25 });
      favFixAll();
    };
    var hs = h.querySelector('#onHist');
    if (hs) hs.onclick = function () {
      if (O.S.histOpen) return;
      O.S.histOpen = true; O.S.catOpen = false; O.S.favOpen = false;
      O.S.favSel = {};
      renderHome({ axis: 'x', dir: 1, dist: 10, ms: 180, from: .25 });
      O.histLoad().then(function () { if (O.S.histOpen) renderHome(); });
    };
    h.querySelectorAll('[data-fscope]').forEach(function (btn) {
      btn.onclick = function () {
        var next = btn.getAttribute('data-fscope') === 'all';
        if (!!O.S.favAllSources === next) return;
        O.S.favAllSources = next;
        O.S.favSel = {};
        renderHome();
      };
    });
    var r = h.querySelector('#onReload');
    if (r) r.onclick = function () {
      r.classList.add('spin');
      setTimeout(function () { r.classList.remove('spin'); }, 760);
      if (O.S.favOpen) { FAV.reset(); FAV.pull(); renderHome(); return; }
      if (O.S.histOpen) { renderHome(); return; }
      O.S.cache = {};
      O.loadExplore(true);
    };
    var q = h.querySelector('#onQ');
    var clr = h.querySelector('#onQClear');
    if (q) {
      q.oninput = function () {
        O.S.q = q.value;
        if (clr) clr.hidden = !q.value;
      };
      q.onkeydown = function (e) {
        if (e.key === 'Enter' && !e.isComposing) { O.doSearch(q.value); return; }
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (q.value) { q.value = ''; O.S.q = ''; if (clr) clr.hidden = true; O.loadExplore(false); }
          else { try { q.blur(); } catch (err) {} }
        }
      };
    }
    if (clr) clr.onclick = function () {
      O.S.q = '';
      if (q) q.value = '';
      clr.hidden = true;
      O.loadExplore(false);
      if (q) { try { q.focus(); } catch (e) {} }
    };
  }

  /** 聚焦在线搜索框（/ 与 Ctrl+K 走 core/base.js 的全局快捷键入口）。 */
  function focusSearch() {
    var h = O.headEl ? O.headEl() : null;
    if (h && !h.querySelector('#onQ')) {
      h.innerHTML = toolbarInnerHtml();
      h.__onWired = 0;
      wireToolbar(h);
      syncToolbar(h);
    }
    var q = document.getElementById('onQ');
    if (q) { try { q.focus(); q.select(); } catch (e) {} }
  }

  return {
    FAV: favMod.FAV, OU: OU, bindFavDock: favMod.bindFavDock,
    cardHtml: homeMod.cardHtml, categoryGroups: categoryGroups,
    checkFavs: favMod.checkFavs, clearFavSel: favMod.clearFavSel,
    curSource: curSource, curSourceOf: curSourceOf, esc0: esc0,
    favAll: favMod.favAll, favCount: favMod.favCount, favFixAll: favMod.favFixAll,
    favHas: favMod.favHas, favHtml: favMod.favHtml, favInst: favMod.favInst,
    favKey: favMod.favKey, favList: favMod.favList, favPull: favMod.favPull,
    favRefreshCover: favMod.favRefreshCover, favSave: favMod.favSave,
    favSaveCover: favMod.favSaveCover, favToggle: favMod.favToggle,
    findComic: homeMod.findComic, flatChapters: flatChapters,
    focusSearch: focusSearch, gridHtml: homeMod.gridHtml,
    hasCategory: hasCategory, histHtml: homeMod.histHtml, iconSvg: iconSvg,
    isLeaf: isLeaf, isMapLike: isMapLike, leafTitle: leafTitle,
    mainHtml: homeMod.mainHtml, openFav: favMod.openFav,
    optionsBarHtml: homeMod.optionsBarHtml, optionsFrom: optionsFrom,
    pagerHtml: homeMod.pagerHtml, paintCovers: homeMod.paintCovers,
    pairs: pairs, renderHome: homeMod.renderHome, resetFavSel: favMod.resetFavSel,
    runSearch: runSearch, sectionsHtml: homeMod.sectionsHtml,
    syncFavSelUI: favMod.syncFavSelUI, syncSegs: homeMod.syncSegs,
    syncToolbar: syncToolbar, tabsHtml: homeMod.tabsHtml,
    toolbarHtml: toolbarHtml, toolbarInnerHtml: toolbarInnerHtml,
    wireFavCells: favMod.wireFavCells, wireHome: homeMod.wireHome,
    wireToolbar: wireToolbar
  };
};
